"""Offene Zahlungen: Liste, Anlegen, Aendern, Haken, bezahlt und erledigt.

Laeuft im Request unter RLS (lesen alle Mitglieder, schreiben alle mit
Schreibrecht). Der Abgleich mit Buchungen und das Zurueckschreiben der
Paperless-Tags laufen im Worker; die Routen reihen sie nach dem Commit ein.

Statusregeln:
* bezahlt (paid) heisst immer: eine bestaetigte Buchung ('transaction'), von
  Hand ('manual') oder laut Dokument ('document').
* erledigt (dismissed) heisst: muss nicht bezahlt werden (storniert,
  Gutschrift, doppelt, falsch erkannt).
* Jeder Statuswechsel einer Zahlung aus Paperless setzt tags_sync_pending -
  der Worker schreibt den Tag nach.
"""

from __future__ import annotations

from datetime import date
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.paperless.client import document_url
from app.schemas.open_payments import (
    DUE_SOON_DAYS,
    OpenPayment,
    OpenPaymentCandidate,
    OpenPaymentCreate,
    OpenPaymentDueState,
    OpenPaymentList,
    OpenPaymentMatch,
    OpenPaymentSummary,
    OpenPaymentUpdate,
    PaperlessRef,
    PaperlessSyncState,
)
from app.services import open_payment_matching

# Erledigte Zahlungen bleiben so lange in der Liste (danach nur noch in der
# Datenbank) - genug, um "habe ich das bezahlt?" zu beantworten.
DONE_VISIBLE_DAYS = 180


class OpenPaymentError(Exception):
    def __init__(self, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


def due_state(
    status: str, kind: str, due_date: date | None, today: date
) -> tuple[OpenPaymentDueState, int | None]:
    days = (due_date - today).days if due_date is not None else None
    if status != "open":
        return "done", days
    if kind == "direct_debit":
        return "expected", days
    if days is None:
        return "no_due_date", None
    if days < 0:
        return "overdue", days
    if days <= DUE_SOON_DAYS:
        return "due_soon", days
    return "later", days


_SELECT = """
select p.*, (now() at time zone h.timezone)::date as today,
  d.paperless_id, d.title as d_title, d.correspondent as d_correspondent,
  d.document_type as d_document_type, d.created_date as d_created_date,
  d.added_at as d_added_at, coalesce(c.public_url, c.base_url) as paperless_base_url,
  m.id as m_id, m.transaction_id as m_transaction_id, m.status as m_status,
  m.source as m_source, m.score as m_score, m.evidence as m_evidence,
  t.booked_date as t_booked_date, t.amount_minor as t_amount_minor,
  t.currency as t_currency, coalesce(t.payee_label, t.payee_raw) as t_payee,
  coalesce(t.purpose_raw, t.note) as t_purpose, a.name as t_account
from open_payments p
join households h on h.id = p.household_id
left join paperless_documents d on d.id = p.paperless_document_id
left join paperless_connections c on c.household_id = p.household_id
left join lateral (
  select mm.* from open_payment_matches mm
  where mm.open_payment_id = p.id and mm.status in ('confirmed', 'suggested')
  order by (mm.status = 'confirmed') desc, mm.created_at desc
  limit 1
) m on true
left join transactions t on t.id = m.transaction_id
left join accounts a on a.id = t.account_id
where p.household_id = :household_id
"""


def _to_model(row: Any) -> OpenPayment:
    state, days = due_state(str(row.status), str(row.kind), row.due_date, row.today)
    paperless = None
    if row.paperless_document_id is not None and row.paperless_id is not None:
        paperless = PaperlessRef(
            id=row.paperless_document_id,
            paperless_id=int(row.paperless_id),
            title=row.d_title or "",
            correspondent=row.d_correspondent,
            document_type=row.d_document_type,
            created_date=row.d_created_date,
            added_at=row.d_added_at,
            url=document_url(row.paperless_base_url, int(row.paperless_id))
            if row.paperless_base_url
            else None,
        )
    match = None
    if row.m_id is not None and row.t_booked_date is not None:
        match = OpenPaymentMatch(
            id=row.m_id,
            transaction_id=row.m_transaction_id,
            status=row.m_status,
            source=row.m_source,
            score=float(row.m_score) if row.m_score is not None else None,
            evidence=row.m_evidence,
            booked_date=row.t_booked_date,
            amount_minor=int(row.t_amount_minor),
            currency=str(row.t_currency),
            payee=row.t_payee,
            purpose=row.t_purpose,
            account_name=row.t_account,
        )
    evidence = row.evidence if isinstance(row.evidence, dict) else {}
    return OpenPayment(
        id=row.id,
        source=row.source,
        kind=row.kind,
        status=row.status,
        due_state=state,
        days_until_due=days,
        is_reminder=bool(row.is_reminder),
        reminder_of_id=row.reminder_of_id,
        title=row.title,
        creditor_name=row.creditor_name,
        creditor_iban=row.creditor_iban,
        creditor_bic=row.creditor_bic,
        amount_minor=int(row.amount_minor) if row.amount_minor is not None else None,
        fee_minor=int(row.fee_minor) if row.fee_minor is not None else None,
        currency=row.currency,
        invoice_number=row.invoice_number,
        invoice_date=row.invoice_date,
        due_date=row.due_date,
        payment_reference=row.payment_reference,
        evidence={str(k): str(v) for k, v in evidence.items() if v},
        warnings=list(row.warnings or []),
        reviewed_at=row.reviewed_at,
        review_note=row.review_note,
        paid_on=row.paid_on,
        paid_via=row.paid_via,
        dismissed_reason=row.dismissed_reason,
        created_at=row.created_at,
        updated_at=row.updated_at,
        paperless=paperless,
        match=match,
    )


_ORDER = {"overdue": 0, "due_soon": 1, "no_due_date": 2, "later": 3, "expected": 4, "done": 5}


def _sort_key(item: OpenPayment) -> tuple[Any, ...]:
    if item.due_state == "done":
        done_on = item.paid_on or item.updated_at.date()
        return (_ORDER["done"], -done_on.toordinal(), item.title.lower())
    due = item.due_date.toordinal() if item.due_date else 10**7
    return (_ORDER[item.due_state], due, item.title.lower())


def summarize(items: list[OpenPayment]) -> OpenPaymentSummary:
    def total(selected: list[OpenPayment]) -> int:
        return sum(item.amount_minor or 0 for item in selected)

    open_items = [item for item in items if item.status == "open"]
    overdue = [item for item in open_items if item.due_state == "overdue"]
    due_soon = [item for item in open_items if item.due_state == "due_soon"]
    expected = [item for item in open_items if item.due_state == "expected"]
    return OpenPaymentSummary(
        open_count=len(open_items),
        open_total_minor=total(open_items),
        overdue_count=len(overdue),
        overdue_total_minor=total(overdue),
        due_soon_count=len(due_soon),
        due_soon_total_minor=total(due_soon),
        expected_count=len(expected),
        expected_total_minor=total(expected),
        unreviewed_count=sum(1 for item in open_items if item.reviewed_at is None),
        suggested_count=sum(
            1 for item in open_items if item.match is not None and item.match.status == "suggested"
        ),
        without_amount_count=sum(1 for item in open_items if item.amount_minor is None),
    )


async def sync_state(session: AsyncSession, household_id: UUID) -> PaperlessSyncState:
    row = (
        await session.execute(
            text(
                "select c.status, c.status_message, c.sync_enabled, c.last_success_at, "
                "  (select count(*) from paperless_documents d "
                "    where d.household_id = c.household_id and d.check_status = 'pending') "
                "    as pending_count, "
                "  (select count(*) from paperless_documents d "
                "    where d.household_id = c.household_id and d.check_status = 'failed') "
                "    as failed_count, "
                "  (select d.check_message from paperless_documents d "
                "    where d.household_id = c.household_id and d.check_status = 'pending' "
                "      and d.check_message is not null order by d.updated_at desc limit 1) "
                "    as ai_note "
                "from paperless_connections c where c.household_id = :household_id"
            ),
            {"household_id": str(household_id)},
        )
    ).one_or_none()
    if row is None:
        return PaperlessSyncState(
            connected=False, status=None, status_message=None, sync_enabled=False,
            last_success_at=None, pending_count=0, failed_count=0, ai_note=None,
        )
    return PaperlessSyncState(
        connected=True,
        status=row.status,
        status_message=row.status_message,
        sync_enabled=bool(row.sync_enabled),
        last_success_at=row.last_success_at,
        pending_count=int(row.pending_count),
        failed_count=int(row.failed_count),
        ai_note=row.ai_note,
    )


async def list_payments(
    session: AsyncSession, household_id: UUID, *, can_edit: bool
) -> OpenPaymentList:
    rows = (
        await session.execute(
            text(
                _SELECT
                + " and (p.status = 'open' or p.updated_at >= now() - make_interval(days => :days))"
            ),
            {"household_id": str(household_id), "days": DONE_VISIBLE_DAYS},
        )
    ).all()
    items = sorted((_to_model(row) for row in rows), key=_sort_key)
    return OpenPaymentList(
        items=items,
        summary=summarize(items),
        paperless=await sync_state(session, household_id),
        can_edit=can_edit,
    )


async def get_payment(session: AsyncSession, household_id: UUID, payment_id: UUID) -> OpenPayment:
    row = (
        await session.execute(
            text(_SELECT + " and p.id = :id"),
            {"household_id": str(household_id), "id": str(payment_id)},
        )
    ).one_or_none()
    if row is None:
        raise OpenPaymentError("Diese Zahlung gibt es nicht (mehr).", 404)
    return _to_model(row)


async def _payment_row(session: AsyncSession, household_id: UUID, payment_id: UUID) -> Any:
    row = (
        await session.execute(
            text(
                "select id, source, status, kind, amount_minor from open_payments "
                "where household_id = :household_id and id = :id for update"
            ),
            {"household_id": str(household_id), "id": str(payment_id)},
        )
    ).one_or_none()
    if row is None:
        raise OpenPaymentError("Diese Zahlung gibt es nicht (mehr).", 404)
    return row


async def create_payment(
    session: AsyncSession, household_id: UUID, payload: OpenPaymentCreate
) -> UUID:
    if payload.due_date and payload.invoice_date and payload.due_date < payload.invoice_date:
        raise OpenPaymentError("Die Frist liegt vor dem Rechnungsdatum.", 422)
    new_id = (
        await session.execute(
            text(
                "insert into open_payments (household_id, source, kind, status, title, "
                "  creditor_name, creditor_iban, creditor_bic, amount_minor, currency, "
                "  invoice_number, invoice_date, due_date, payment_reference, review_note, "
                "  paid_on, paid_via) "
                "values (:household_id, 'manual', :kind, :status, :title, :creditor_name, "
                "  :creditor_iban, :creditor_bic, :amount_minor, :currency, :invoice_number, "
                "  :invoice_date, :due_date, :payment_reference, :review_note, "
                "  case when :status = 'paid' then (now() at time zone "
                "    (select timezone from households where id = :household_id))::date end, "
                "  case when :status = 'paid' then 'manual' end) "
                "returning id"
            ),
            {
                "household_id": str(household_id),
                "kind": payload.kind,
                "status": "paid" if payload.kind == "already_paid" else "open",
                "title": payload.title.strip(),
                "creditor_name": payload.creditor_name,
                "creditor_iban": payload.creditor_iban,
                "creditor_bic": payload.creditor_bic,
                "amount_minor": payload.amount_minor,
                "currency": payload.currency,
                "invoice_number": payload.invoice_number,
                "invoice_date": payload.invoice_date,
                "due_date": payload.due_date,
                "payment_reference": payload.payment_reference,
                "review_note": payload.review_note,
            },
        )
    ).scalar_one()
    return UUID(str(new_id))


_MATCH_RELEVANT = {"amount_minor", "fee_minor", "currency", "invoice_number", "invoice_date",
                   "payment_reference", "creditor_name"}


async def update_payment(
    session: AsyncSession, household_id: UUID, payment_id: UUID, payload: OpenPaymentUpdate
) -> None:
    changes = payload.model_dump(exclude_unset=True)
    if "title" in changes and not (changes["title"] or "").strip():
        raise OpenPaymentError("Der Titel darf nicht leer sein.", 422)
    if "currency" in changes and changes["currency"] is None:
        raise OpenPaymentError("Die Währung darf nicht leer sein.", 422)
    if "kind" in changes and changes["kind"] is None:
        raise OpenPaymentError("Die Zahlungsart darf nicht leer sein.", 422)
    await _payment_row(session, household_id, payment_id)
    if not changes:
        return
    relevant = sorted(_MATCH_RELEVANT & changes.keys())
    before = (
        (
            await session.execute(
                text(f"select {', '.join(relevant)} from open_payments where id = :id"),
                {"id": str(payment_id)},
            )
        ).one()._asdict()
        if relevant
        else {}
    )
    assignments = ", ".join(f"{column} = :{column}" for column in changes)
    if "due_date" in changes:
        # Neue Frist, neue Erinnerung (worker/notifications/open_payment_alerts.py).
        assignments += ", notified_stage = null, notified_at = null"
    params: dict[str, Any] = {
        **changes,
        "household_id": str(household_id),
        "id": str(payment_id),
    }
    if "title" in params and params["title"]:
        params["title"] = params["title"].strip()
    await session.execute(
        text(
            f"update open_payments set {assignments}, updated_at = now() "
            "where household_id = :household_id and id = :id"
        ),
        params,
    )
    check = (
        await session.execute(
            text(
                "select due_date, invoice_date from open_payments where id = :id"
            ),
            {"id": str(payment_id)},
        )
    ).one()
    if check.due_date and check.invoice_date and check.due_date < check.invoice_date:
        raise OpenPaymentError("Die Frist liegt vor dem Rechnungsdatum.", 422)
    if any(before[key] != changes[key] for key in relevant):
        # Ein Vorschlag zum alten Betrag oder zur alten Nummer stimmt nicht mehr.
        # Unveraendert mitgeschickte Werte lassen ihn stehen.
        await session.execute(
            text(
                "delete from open_payment_matches where household_id = :household_id "
                "and open_payment_id = :id and status = 'suggested'"
            ),
            {"household_id": str(household_id), "id": str(payment_id)},
        )


async def set_review(
    session: AsyncSession,
    household_id: UUID,
    payment_id: UUID,
    *,
    reviewed: bool,
    note: str | None,
) -> None:
    await _payment_row(session, household_id, payment_id)
    await session.execute(
        text(
            "update open_payments set "
            "  reviewed_at = case when :reviewed then coalesce(reviewed_at, now()) end, "
            "  reviewed_by = case when :reviewed then auth.uid() end, "
            "  review_note = :note, updated_at = now() "
            "where household_id = :household_id and id = :id"
        ),
        {
            "household_id": str(household_id),
            "id": str(payment_id),
            "reviewed": reviewed,
            "note": (note or "").strip() or None,
        },
    )


async def _set_status(
    session: AsyncSession,
    household_id: UUID,
    payment_id: UUID,
    *,
    status: str,
    paid_on: date | None = None,
    paid_via: str | None = None,
    dismissed_reason: str | None = None,
) -> None:
    await session.execute(
        text(
            "update open_payments set status = :status, paid_on = :paid_on, "
            "  paid_via = :paid_via, dismissed_reason = :dismissed_reason, "
            "  tags_sync_pending = (source = 'paperless'), updated_at = now() "
            "where household_id = :household_id and id = :id"
        ),
        {
            "household_id": str(household_id),
            "id": str(payment_id),
            "status": status,
            "paid_on": paid_on,
            "paid_via": paid_via,
            "dismissed_reason": dismissed_reason,
        },
    )


async def _today(session: AsyncSession, household_id: UUID) -> date:
    today: date = (
        await session.execute(
            text("select (now() at time zone timezone)::date from households where id = :id"),
            {"id": str(household_id)},
        )
    ).scalar_one()
    return today


async def confirm_match(session: AsyncSession, household_id: UUID, match_id: UUID) -> UUID:
    row = (
        await session.execute(
            text(
                "select m.id, m.open_payment_id, m.status, t.booked_date, p.status as p_status "
                "from open_payment_matches m "
                "join open_payments p on p.id = m.open_payment_id "
                "join transactions t on t.id = m.transaction_id "
                "where m.household_id = :household_id and m.id = :id for update of m, p"
            ),
            {"household_id": str(household_id), "id": str(match_id)},
        )
    ).one_or_none()
    if row is None:
        raise OpenPaymentError("Diesen Vorschlag gibt es nicht (mehr).", 404)
    if row.status != "suggested" or row.p_status != "open":
        raise OpenPaymentError("Der Vorschlag ist nicht mehr offen.", 409)
    try:
        async with session.begin_nested():
            await session.execute(
                text(
                    "update open_payment_matches set status = 'confirmed', "
                    "  decided_by = auth.uid(), decided_at = now() "
                    "where id = :id"
                ),
                {"id": str(match_id)},
            )
    except IntegrityError as exc:
        raise OpenPaymentError(
            "Diese Buchung ist schon einer anderen Zahlung zugeordnet.", 409
        ) from exc
    payment_id = UUID(str(row.open_payment_id))
    await _set_status(
        session, household_id, payment_id,
        status="paid", paid_on=row.booked_date, paid_via="transaction",
    )
    return payment_id


async def reject_match(session: AsyncSession, household_id: UUID, match_id: UUID) -> UUID:
    row = (
        await session.execute(
            text(
                "select id, open_payment_id, status from open_payment_matches "
                "where household_id = :household_id and id = :id for update"
            ),
            {"household_id": str(household_id), "id": str(match_id)},
        )
    ).one_or_none()
    if row is None:
        raise OpenPaymentError("Diesen Vorschlag gibt es nicht (mehr).", 404)
    if row.status != "suggested":
        raise OpenPaymentError("Nur ein offener Vorschlag lässt sich ablehnen.", 409)
    await session.execute(
        text(
            "update open_payment_matches set status = 'rejected', "
            "  decided_by = auth.uid(), decided_at = now() where id = :id"
        ),
        {"id": str(match_id)},
    )
    return UUID(str(row.open_payment_id))


async def mark_paid(
    session: AsyncSession,
    household_id: UUID,
    payment_id: UUID,
    *,
    transaction_id: UUID | None,
    paid_on: date | None,
) -> None:
    payment = await _payment_row(session, household_id, payment_id)
    if payment.status == "paid":
        raise OpenPaymentError("Diese Zahlung ist schon als bezahlt markiert.", 409)
    params = {"household_id": str(household_id), "id": str(payment_id)}
    await session.execute(
        text(
            "delete from open_payment_matches where household_id = :household_id "
            "and open_payment_id = :id and status in ('suggested', 'confirmed')"
        ),
        params,
    )
    if transaction_id is None:
        await _set_status(
            session, household_id, payment_id,
            status="paid", paid_on=paid_on or await _today(session, household_id),
            paid_via="manual",
        )
        return
    tx = (
        await session.execute(
            text(
                "select id, booked_date, amount_minor, is_archived from transactions "
                "where household_id = :household_id and id = :tx_id"
            ),
            {**params, "tx_id": str(transaction_id)},
        )
    ).one_or_none()
    if tx is None or tx.is_archived:
        raise OpenPaymentError("Diese Buchung gibt es nicht (mehr).", 404)
    if int(tx.amount_minor) >= 0:
        raise OpenPaymentError("Eine Zahlung ist eine Ausgabe – bitte eine Abbuchung wählen.", 422)
    try:
        async with session.begin_nested():
            await session.execute(
                text(
                    "insert into open_payment_matches (household_id, open_payment_id, "
                    "  transaction_id, status, source, decided_by, decided_at) "
                    "values (:household_id, :id, :tx_id, 'confirmed', 'manual', auth.uid(), now()) "
                    "on conflict (open_payment_id, transaction_id) do update set "
                    "  status = 'confirmed', source = 'manual', decided_by = auth.uid(), "
                    "  decided_at = now()"
                ),
                {**params, "tx_id": str(transaction_id)},
            )
    except IntegrityError as exc:
        raise OpenPaymentError(
            "Diese Buchung ist schon einer anderen Zahlung zugeordnet.", 409
        ) from exc
    await _set_status(
        session, household_id, payment_id,
        status="paid", paid_on=tx.booked_date, paid_via="transaction",
    )


async def reopen(session: AsyncSession, household_id: UUID, payment_id: UUID) -> None:
    payment = await _payment_row(session, household_id, payment_id)
    if payment.status == "open":
        return
    await session.execute(
        text(
            "delete from open_payment_matches where household_id = :household_id "
            "and open_payment_id = :id and status = 'confirmed'"
        ),
        {"household_id": str(household_id), "id": str(payment_id)},
    )
    if payment.kind == "already_paid":
        # Wer "laut Dokument bezahlt" wieder oeffnet, muss offenbar zahlen.
        await session.execute(
            text("update open_payments set kind = 'transfer' where id = :id"),
            {"id": str(payment_id)},
        )
    await session.execute(
        text("update open_payments set notified_stage = null, notified_at = null where id = :id"),
        {"id": str(payment_id)},
    )
    await _set_status(session, household_id, payment_id, status="open")


async def dismiss(
    session: AsyncSession, household_id: UUID, payment_id: UUID, reason: str | None
) -> None:
    await _payment_row(session, household_id, payment_id)
    await session.execute(
        text(
            "delete from open_payment_matches where household_id = :household_id "
            "and open_payment_id = :id and status in ('suggested', 'confirmed')"
        ),
        {"household_id": str(household_id), "id": str(payment_id)},
    )
    await _set_status(
        session, household_id, payment_id,
        status="dismissed", dismissed_reason=(reason or "").strip() or None,
    )


async def delete_payment(session: AsyncSession, household_id: UUID, payment_id: UUID) -> None:
    payment = await _payment_row(session, household_id, payment_id)
    if payment.source != "manual":
        raise OpenPaymentError(
            "Zahlungen aus Paperless werden als erledigt markiert, nicht gelöscht – sonst "
            "wüsste niemand mehr, dass das Dokument geprüft wurde.",
            409,
        )
    await session.execute(
        text("delete from open_payments where household_id = :household_id and id = :id"),
        {"household_id": str(household_id), "id": str(payment_id)},
    )


async def candidates(
    session: AsyncSession, household_id: UUID, payment_id: UUID
) -> list[OpenPaymentCandidate]:
    await _payment_row(session, household_id, payment_id)
    found = await open_payment_matching.candidates(session, household_id, payment_id)
    return [
        OpenPaymentCandidate(
            transaction_id=item.transaction_id,
            booked_date=item.booked_date,
            amount_minor=item.amount_minor,
            currency=item.currency,
            payee=item.payee,
            purpose=item.purpose,
            account_name=item.account_name,
            score=item.score,
            evidence=item.evidence,
        )
        for item in found
    ]

