"""Ein Paperless-Lauf je Haushalt: holen, pruefen, Tags schreiben.

1. Neue Dokumente seit dem letzten Lauf (bzw. seit import_since) holen und je
   Dokument eine Zeile in paperless_documents anlegen - ausserhalb des
   Umfangs (check_scope) als 'skipped'.
2. Offene ('pending') Dokumente der KI vorlegen (worker/ai/payment_check.py),
   die Antwort pruefen und daraus eine offene Zahlung machen, wenn Geld
   faellig ist. Ist die KI aus oder nicht erreichbar, bleiben die Dokumente
   'pending' und tragen den Grund - der naechste Lauf versucht es wieder.
3. Zahlstatus-Tags fuer Zahlungen schreiben, deren Status sich geaendert hat.

Fehler bei Paperless beenden den Lauf und stehen an der Verbindung:
auth_failed (Schluessel abgelehnt - bis zu einem neuen fragt nichts mehr an),
unreachable (naechster Lauf versucht es wieder), error.

Der Worker arbeitet mit erweiterten Rechten und filtert jede Abfrage selbst
nach household_id (siehe worker/db.py). Je Haushalt laeuft hoechstens ein
Lauf gleichzeitig (Advisory-Lock auf eigener Verbindung - eine Sitzung
wechselt nach jedem Commit die Verbindung).
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from uuid import UUID

from app import llm
from app.bank.sealing import Pin
from app.llm import reasons
from app.paperless.client import (
    PaperlessAuthError,
    PaperlessClient,
    PaperlessDocument,
    PaperlessError,
    PaperlessNotFound,
    PaperlessProtocolError,
    PaperlessUnreachable,
)
from app.paperless.secrets import PaperlessSecretError, unseal_token
from app.services.open_payment_fields import (
    coerce_amount_minor,
    comparable,
    normalize_bic,
    normalize_iban,
    parse_date,
)
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from worker.ai import payment_check
from worker.db import get_engine, get_session_factory

logger = logging.getLogger(__name__)

# So oft wird ein Dokument der KI vorgelegt, bevor es als 'failed' stehen
# bleibt (dann hilft nur "Neu pruefen" oder ein Blick in Paperless).
MAX_ATTEMPTS = 3
# Laengstes gespeichertes Zitat je Feld (Anzeige, kein Promptmaterial).
QUOTE_MAX = 300
# Zahlungsziel in Tagen: was darueber liegt, ist kein Zahlungsziel.
MAX_TERM_DAYS = 365
TAG_COLORS = {"open": "#e65100", "paid": "#2e7d32"}

ClientFactory = Callable[[str, Pin], PaperlessClient]


def _default_factory(base_url: str, token: Pin) -> PaperlessClient:
    return PaperlessClient(base_url, token)


@dataclass
class SyncResult:
    fetched: int = 0
    checked: int = 0
    payments: int = 0
    tags_written: int = 0
    status: str = "skipped"
    message: str | None = None


@dataclass
class CheckedFields:
    values: dict[str, Any] = field(default_factory=dict)
    evidence: dict[str, str] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)


# ---------------------------------------------------------------- Felder pruefen


def _text(value: Any, limit: int) -> str | None:
    if value is None:
        return None
    cleaned = " ".join(str(value).split())
    return cleaned[:limit] if cleaned else None


def _plausible_date(value: date, today: date) -> bool:
    return date(2000, 1, 1) <= value <= today + timedelta(days=3 * 366)


def check_fields(
    raw: dict[str, Any],
    *,
    verdict: str,
    correspondent: str | None,
    document_created: date | None,
    own_iban_tails: set[str],
    today: date,
) -> CheckedFields:
    """Die Antwort des Modells Feld fuer Feld pruefen. Was nicht passt, faellt
    weg und hinterlaesst einen Hinweis - nichts wird geraten."""
    result = CheckedFields()

    def value_of(key: str) -> tuple[Any, str | None]:
        entry = raw.get(key)
        if not isinstance(entry, dict):
            return None, None
        quote = entry.get("quote")
        return entry.get("value"), _text(quote, QUOTE_MAX) if isinstance(quote, str) else None

    def keep(key: str, value: Any, quote: str | None) -> None:
        result.values[key] = value
        if quote:
            result.evidence[key] = quote

    value, quote = value_of("creditor_name")
    name = _text(value, 200)
    if name:
        keep("creditor_name", name, quote)
    elif correspondent:
        result.values["creditor_name"] = correspondent

    value, quote = value_of("creditor_iban")
    if value:
        iban = normalize_iban(str(value))
        if iban is None:
            result.warnings.append("iban_invalid")
        elif iban[-4:] in own_iban_tails:
            # Die eigene IBAN (Lastschrift vom Kundenkonto) ist kein Empfaenger.
            result.warnings.append("own_iban")
        else:
            keep("creditor_iban", iban, quote)

    value, quote = value_of("creditor_bic")
    if value and "creditor_iban" in result.values:
        bic = normalize_bic(str(value))
        if bic:
            keep("creditor_bic", bic, quote)

    for key in ("amount_minor", "fee_minor"):
        value, quote = value_of(key)
        if value is None:
            continue
        try:
            amount, assumed = coerce_amount_minor(value)
        except ValueError:
            result.warnings.append(f"{key}_invalid")
            continue
        if amount <= 0:
            if key == "amount_minor" and amount < 0:
                result.warnings.append("amount_negative")
            continue
        if assumed:
            result.warnings.append(f"{key}_unit_assumed")
        keep(key, amount, quote)
    fee = result.values.get("fee_minor")
    amount_value = result.values.get("amount_minor")
    if fee is not None and (amount_value is None or fee >= amount_value):
        result.values.pop("fee_minor")
        result.evidence.pop("fee_minor", None)

    value, _quote = value_of("currency")
    currency = str(value or "").strip().upper()
    result.values["currency"] = currency if re.fullmatch(r"[A-Z]{3}", currency) else "EUR"

    for key, limit in (("invoice_number", 100), ("payment_reference", 300)):
        value, quote = value_of(key)
        cleaned = _text(value, limit)
        if cleaned:
            keep(key, cleaned, quote)

    for key in ("invoice_date", "due_date"):
        value, quote = value_of(key)
        if not value:
            continue
        try:
            parsed = parse_date(value)
        except ValueError:
            result.warnings.append(f"{key}_invalid")
            continue
        if not _plausible_date(parsed, today):
            result.warnings.append(f"{key}_implausible")
            continue
        keep(key, parsed, quote)

    invoice_date = result.values.get("invoice_date")
    due = result.values.get("due_date")
    if due is not None and invoice_date is not None and due < invoice_date:
        result.warnings.append("due_before_invoice")
        result.values.pop("due_date")
        result.evidence.pop("due_date", None)
        due = None
    if due is None:
        value, quote = value_of("payment_term_days")
        base = invoice_date or document_created
        if value is not None and base is not None:
            try:
                days = int(value)
            except (TypeError, ValueError):
                days = -1
            if 0 <= days <= MAX_TERM_DAYS:
                # Das Modell nennt nur die Frist in Tagen; das Datum rechnet der Code.
                keep("due_date", base + timedelta(days=days), quote)
                result.warnings.append("due_date_computed")
    if verdict == "no_payment":
        # Ohne Zahlung zaehlen nur Hinweise, keine Werte.
        result.values = {"currency": result.values.get("currency", "EUR")}
        result.evidence = {}
    return result


def looks_like_filename(title: str) -> bool:
    """'Dokumenteneingang_10-12-2026-c4b80001', 'scan0042.pdf': ein Name ohne
    Leerzeichen mit Ziffern - so benennen Scanner und Mailanhaenge, nicht Menschen."""
    return bool(re.fullmatch(r"[\w.\-]+", title)) and re.search(r"\d", title) is not None


def payment_title(doc_title: str, values: dict[str, Any], label: str | None = None) -> str:
    title = (doc_title or "").strip()
    if label and (not title or looks_like_filename(title)):
        title = label.strip()
    if not title:
        parts = [values.get("creditor_name"), values.get("invoice_number")]
        title = " ".join(str(part) for part in parts if part) or "Zahlung aus Paperless"
    return title[:200]


# ---------------------------------------------------------------- Datenbank


async def _connection(session: AsyncSession, household_id: UUID) -> Any:
    return (
        await session.execute(
            text(
                "select c.*, (now() at time zone h.timezone)::date as today "
                "from paperless_connections c join households h on h.id = c.household_id "
                "where c.household_id = :household_id"
            ),
            {"household_id": str(household_id)},
        )
    ).one_or_none()


async def _set_status(
    session: AsyncSession, household_id: UUID, status: str, message: str | None
) -> None:
    success = status == "active"
    await session.execute(
        text(
            "update paperless_connections set status = :status, status_message = :message, "
            "  last_sync_at = now(), "
            "  last_success_at = case when :success then now() else last_success_at end, "
            "  updated_at = now() "
            "where household_id = :household_id"
        ),
        {
            "household_id": str(household_id),
            "status": status,
            "message": message[:500] if message else None,
            "success": success,
        },
    )
    await session.commit()


async def _own_iban_tails(session: AsyncSession, household_id: UUID) -> set[str]:
    rows = (
        await session.execute(
            text(
                "select iban_last4 as tail from accounts "
                "where household_id = :household_id and iban_last4 is not null "
                "union "
                "select right(iban_masked, 4) from bank_connection_accounts "
                "where household_id = :household_id and iban_masked is not null"
            ),
            {"household_id": str(household_id)},
        )
    ).scalars()
    return {str(tail) for tail in rows if tail}


def _in_scope(check_scope: str, document_type: str | None) -> bool:
    if check_scope == "all":
        return True
    return bool(document_type and re.search(r"rechnung|invoice", document_type, re.IGNORECASE))


async def fetch_new(
    session: AsyncSession, conn: Any, client: PaperlessClient
) -> dict[int, PaperlessDocument]:
    """Neue Dokumente eintragen; liefert die im Umfang samt Text (spart den
    zweiten Abruf beim Pruefen)."""
    household_id = str(conn.household_id)
    fresh: dict[int, PaperlessDocument] = {}
    cursor: datetime | None = conn.sync_cursor
    async for doc in client.documents_added_since(after=cursor, since_day=conn.import_since):
        correspondent = await client.correspondent_name(doc.correspondent_id)
        document_type = await client.document_type_name(doc.document_type_id)
        in_scope = _in_scope(conn.check_scope, document_type)
        inserted = (
            await session.execute(
                text(
                    "insert into paperless_documents (household_id, paperless_id, title, "
                    "  correspondent, document_type, created_date, added_at, check_status) "
                    "values (:household_id, :paperless_id, :title, :correspondent, "
                    "  :document_type, :created_date, :added_at, :check_status) "
                    "on conflict (household_id, paperless_id) do nothing returning id"
                ),
                {
                    "household_id": household_id,
                    "paperless_id": doc.id,
                    "title": doc.title[:300],
                    "correspondent": correspondent[:200] if correspondent else None,
                    "document_type": document_type[:200] if document_type else None,
                    "created_date": doc.created,
                    "added_at": doc.added,
                    "check_status": "pending" if in_scope else "skipped",
                },
            )
        ).scalar_one_or_none()
        if inserted is not None and in_scope:
            fresh[doc.id] = doc
        if doc.added is not None and (cursor is None or doc.added > cursor):
            cursor = doc.added
            await session.execute(
                text(
                    "update paperless_connections set sync_cursor = :cursor "
                    "where household_id = :household_id"
                ),
                {"household_id": household_id, "cursor": cursor},
            )
        await session.commit()
    return fresh


@dataclass(frozen=True)
class _Model:
    settings: llm.LLMSettings
    target: llm.Target
    scope: llm.CallScope


async def _model(session: AsyncSession, household_id: UUID) -> tuple[_Model | None, str | None]:
    """KI-Anbindung oder der Grund, warum es keine gibt (fuer die Anzeige)."""
    settings = await llm.load_settings(session, household_id)
    found = await llm.resolve_target(settings)
    if found.reason_code == reasons.AI_DISABLED:
        return None, "Die KI ist ausgeschaltet – neue Dokumente warten auf die Prüfung."
    if found.target is None:
        return None, "Die KI ist gerade nicht erreichbar – der nächste Lauf versucht es wieder."
    return (
        _Model(
            settings=settings,
            target=found.target,
            scope=llm.CallScope(
                session=session,
                household_id=household_id,
                stage=payment_check.LLM_STAGE,
                prompt_version=payment_check.EXTRACTOR_VERSION,
            ),
        ),
        None,
    )


async def _related_payments(
    session: AsyncSession, household_id: UUID, values: dict[str, Any], is_reminder: bool
) -> tuple[UUID | None, UUID | None]:
    """(gemahnte Rechnung, moegliche Dublette) - beides nur ueber die
    Rechnungsnummer, nie ueber den Betrag allein."""
    number = comparable(values.get("invoice_number"))
    if len(number) < 4:
        return None, None
    rows = (
        await session.execute(
            text(
                "select id, invoice_number, amount_minor, is_reminder from open_payments "
                "where household_id = :household_id and invoice_number is not null "
                "  and status <> 'dismissed' order by created_at"
            ),
            {"household_id": str(household_id)},
        )
    ).all()
    reminded: UUID | None = None
    duplicate: UUID | None = None
    for row in rows:
        if comparable(row.invoice_number) != number:
            continue
        if is_reminder and not row.is_reminder and reminded is None:
            reminded = UUID(str(row.id))
        elif not is_reminder and not row.is_reminder and duplicate is None and (
            row.amount_minor == values.get("amount_minor")
        ):
            duplicate = UUID(str(row.id))
    return reminded, duplicate


async def _store_verdict(
    session: AsyncSession,
    conn: Any,
    document_row: Any,
    reply: payment_check.CheckReply,
    own_tails: set[str],
) -> bool:
    """Urteil speichern und ggf. die Zahlung anlegen. True = Zahlung angelegt."""
    household_id = UUID(str(conn.household_id))
    verdict = str(reply.verdict)
    checked = check_fields(
        reply.fields,
        verdict=verdict,
        correspondent=document_row.correspondent,
        document_created=document_row.created_date,
        own_iban_tails=own_tails,
        today=conn.today,
    )
    warnings = list(checked.warnings)
    if reply.partial:
        warnings.append(f"model_input_partial:{reply.parts_sent}/{reply.parts_total}")
    await session.execute(
        text(
            "update paperless_documents set check_status = 'checked', verdict = :verdict, "
            "  verdict_reason = :reason, check_warnings = :warnings, check_message = null, "
            "  model_name = :model, checked_at = now(), "
            "  check_attempts = check_attempts + 1, updated_at = now() "
            "where id = :id"
        ),
        {
            "id": str(document_row.id),
            "verdict": verdict,
            "reason": reply.reason[:500] if reply.reason else None,
            "warnings": warnings,
            "model": reply.model_name,
        },
    )
    if verdict == "no_payment":
        return False
    values = checked.values
    is_reminder = verdict == "reminder"
    reminded, duplicate = await _related_payments(session, household_id, values, is_reminder)
    if duplicate is not None:
        warnings.append(f"duplicate_of:{duplicate}")
    kind = {"direct_debit": "direct_debit", "already_paid": "already_paid"}.get(verdict, "transfer")
    status = "paid" if verdict == "already_paid" else "open"
    paid_on = (
        (values.get("invoice_date") or document_row.created_date or conn.today)
        if status == "paid"
        else None
    )
    inserted = (
        await session.execute(
            text(
                "insert into open_payments (household_id, source, paperless_document_id, kind, "
                "  is_reminder, reminder_of_id, status, title, creditor_name, creditor_iban, "
                "  creditor_bic, amount_minor, fee_minor, currency, invoice_number, invoice_date, "
                "  due_date, payment_reference, evidence, warnings, paid_on, paid_via, "
                "  tags_sync_pending, created_by) "
                "values (:household_id, 'paperless', :document_id, :kind, :is_reminder, "
                "  :reminder_of_id, :status, :title, :creditor_name, :creditor_iban, "
                "  :creditor_bic, :amount_minor, :fee_minor, :currency, :invoice_number, "
                "  :invoice_date, :due_date, :payment_reference, cast(:evidence as jsonb), "
                "  :warnings, :paid_on, :paid_via, true, null) "
                "on conflict (paperless_document_id) where paperless_document_id is not null "
                "do nothing returning id"
            ),
            {
                "household_id": str(household_id),
                "document_id": str(document_row.id),
                "kind": kind,
                "is_reminder": is_reminder,
                "reminder_of_id": str(reminded) if reminded else None,
                "status": status,
                "title": payment_title(document_row.title, values, reply.label),
                "creditor_name": values.get("creditor_name"),
                "creditor_iban": values.get("creditor_iban"),
                "creditor_bic": values.get("creditor_bic"),
                "amount_minor": values.get("amount_minor"),
                "fee_minor": values.get("fee_minor") if is_reminder else None,
                "currency": values.get("currency", "EUR"),
                "invoice_number": values.get("invoice_number"),
                "invoice_date": values.get("invoice_date"),
                "due_date": values.get("due_date"),
                "payment_reference": values.get("payment_reference"),
                "evidence": json.dumps(checked.evidence, ensure_ascii=False),
                "warnings": warnings,
                "paid_on": paid_on,
                "paid_via": "document" if status == "paid" else None,
            },
        )
    ).scalar_one_or_none()
    return inserted is not None


async def check_pending(
    session: AsyncSession,
    conn: Any,
    client: PaperlessClient,
    fresh: dict[int, PaperlessDocument],
) -> tuple[int, int]:
    """Offene Dokumente pruefen. Liefert (geprueft, Zahlungen angelegt)."""
    household_id = UUID(str(conn.household_id))
    pending = (
        await session.execute(
            text(
                "select id, paperless_id, title, correspondent, document_type, created_date, "
                "  check_attempts from paperless_documents "
                "where household_id = :household_id and check_status = 'pending' "
                "order by added_at nulls last, paperless_id"
            ),
            {"household_id": str(household_id)},
        )
    ).all()
    if not pending:
        return 0, 0
    model, unavailable = await _model(session, household_id)
    if model is None:
        await session.execute(
            text(
                "update paperless_documents set check_message = :message, updated_at = now() "
                "where household_id = :household_id and check_status = 'pending'"
            ),
            {"household_id": str(household_id), "message": unavailable},
        )
        await session.commit()
        return 0, 0
    own_tails = await _own_iban_tails(session, household_id)
    checked = created = 0
    for found in pending:
        row: Any = found
        doc = fresh.get(int(row.paperless_id))
        if doc is None:
            try:
                doc = await client.document(int(row.paperless_id))
            except PaperlessNotFound:
                await session.execute(
                    text(
                        "update paperless_documents set check_status = 'failed', "
                        "  check_message = 'In Paperless nicht mehr vorhanden.', "
                        "  updated_at = now() where id = :id"
                    ),
                    {"id": str(row.id)},
                )
                await session.commit()
                continue
        title = row.title
        if doc.title and doc.title != row.title:
            # In Paperless umbenannt (von Hand oder per KI-Workflow): den
            # aktuellen Titel uebernehmen, bevor er in die Zahlung wandert.
            title = doc.title[:300]
            await session.execute(
                text("update paperless_documents set title = :title where id = :id"),
                {"id": str(row.id), "title": title},
            )
            row = SimpleNamespace(**{**row._asdict(), "title": title})
        reply = await payment_check.ask_model(
            model.settings,
            model.target,
            model.scope,
            payment_check.DocumentFacts(
                title=title,
                correspondent=row.correspondent,
                document_type=row.document_type,
                created=row.created_date.isoformat() if row.created_date else None,
            ),
            doc.content,
        )
        if reply.verdict is None:
            attempts = int(row.check_attempts) + 1
            failed = attempts >= MAX_ATTEMPTS
            await session.execute(
                text(
                    "update paperless_documents set check_attempts = :attempts, "
                    "  check_status = case when :failed then 'failed' else 'pending' end, "
                    "  check_message = :message, model_name = :model, updated_at = now() "
                    "where id = :id"
                ),
                {
                    "id": str(row.id),
                    "attempts": attempts,
                    "failed": failed,
                    "message": (
                        "Die KI hat keine verwertbare Antwort gegeben"
                        + (" – bitte in Paperless ansehen." if failed else "; neuer Versuch folgt.")
                        + f" ({reply.reason_code})"
                    ),
                    "model": reply.model_name,
                },
            )
            await session.commit()
            continue
        if await _store_verdict(session, conn, row, reply, own_tails):
            created += 1
        checked += 1
        await session.commit()
    return checked, created


async def _tag_ids(session: AsyncSession, conn: Any, client: PaperlessClient) -> tuple[int, int]:
    open_id = conn.tag_open_id or await client.ensure_tag(conn.tag_open_name, TAG_COLORS["open"])
    paid_id = conn.tag_paid_id or await client.ensure_tag(conn.tag_paid_name, TAG_COLORS["paid"])
    if open_id != conn.tag_open_id or paid_id != conn.tag_paid_id:
        await session.execute(
            text(
                "update paperless_connections set tag_open_id = :open_id, tag_paid_id = :paid_id "
                "where household_id = :household_id"
            ),
            {"household_id": str(conn.household_id), "open_id": open_id, "paid_id": paid_id},
        )
        await session.commit()
    return open_id, paid_id


async def write_tags(session: AsyncSession, conn: Any, client: PaperlessClient) -> int:
    """Zahlstatus nach Paperless: offen -> Tag "offen", bezahlt -> "bezahlt",
    erledigt -> keiner von beiden. Andere Tags bleiben unberuehrt."""
    household_id = str(conn.household_id)
    rows = (
        await session.execute(
            text(
                "select p.id, p.status, d.paperless_id from open_payments p "
                "join paperless_documents d on d.id = p.paperless_document_id "
                "where p.household_id = :household_id and p.source = 'paperless' "
                "  and p.tags_sync_pending order by p.updated_at"
            ),
            {"household_id": household_id},
        )
    ).all()
    if not rows:
        return 0
    if not conn.write_tags:
        await session.execute(
            text(
                "update open_payments set tags_sync_pending = false "
                "where household_id = :household_id and tags_sync_pending"
            ),
            {"household_id": household_id},
        )
        await session.commit()
        return 0
    open_id, paid_id = await _tag_ids(session, conn, client)
    written = 0
    for row in rows:
        state = {"open": "open", "paid": "paid"}.get(str(row.status), "none")
        add = {"open": [open_id], "paid": [paid_id]}.get(state, [])
        remove = [tag for tag in (open_id, paid_id) if tag not in add]
        try:
            await client.modify_tags(int(row.paperless_id), add=add, remove=remove)
        except PaperlessNotFound:
            state = "none"
        except PaperlessProtocolError:
            # Meist ein in Paperless geloeschter Tag: IDs vergessen, beim
            # naechsten Lauf neu suchen bzw. anlegen.
            await session.execute(
                text(
                    "update paperless_connections set tag_open_id = null, tag_paid_id = null "
                    "where household_id = :household_id"
                ),
                {"household_id": household_id},
            )
            await session.commit()
            raise
        await session.execute(
            text(
                "update open_payments set tags_sync_pending = false, tags_written_state = :state "
                "where id = :id"
            ),
            {"id": str(row.id), "state": state},
        )
        await session.commit()
        written += 1
    return written


# ---------------------------------------------------------------- Lauf


async def households_due() -> list[UUID]:
    """Haushalte mit eingeschalteter Verbindung, deren Schluessel nicht abgelehnt wurde."""
    factory = get_session_factory()
    async with factory() as session:
        rows = (
            await session.execute(
                text(
                    "select household_id from paperless_connections "
                    "where sync_enabled and status <> 'auth_failed'"
                )
            )
        ).scalars()
        return [UUID(str(row)) for row in rows]


async def sync_household(
    household_id: str | UUID, *, client_factory: ClientFactory | None = None
) -> SyncResult:
    household = UUID(str(household_id))
    factory = client_factory or _default_factory
    result = SyncResult()
    async with get_engine().connect() as lock:
        got = (
            await lock.execute(
                text("select pg_try_advisory_lock(hashtext(:key))"),
                {"key": f"paperless-sync:{household}"},
            )
        ).scalar_one()
        if not got:
            result.message = "Ein anderer Lauf ist noch aktiv."
            return result
        try:
            async with get_session_factory()() as session:
                conn = await _connection(session, household)
                if conn is None or not conn.sync_enabled or conn.status == "auth_failed":
                    return result
                try:
                    token = unseal_token(household, UUID(str(conn.id)), conn.token_ciphertext)
                except PaperlessSecretError as exc:
                    await _set_status(session, household, "auth_failed", str(exc))
                    result.status, result.message = "auth_failed", str(exc)
                    return result
                try:
                    async with factory(conn.base_url, token) as client:
                        fresh = await fetch_new(session, conn, client)
                        result.fetched = len(fresh)
                        result.checked, result.payments = await check_pending(
                            session, conn, client, fresh
                        )
                        # Tag-IDs koennen sich beim Pruefen nicht aendern, die
                        # Verbindung aber in der Zwischenzeit: frisch lesen.
                        conn = await _connection(session, household) or conn
                        result.tags_written = await write_tags(session, conn, client)
                except PaperlessAuthError as exc:
                    await session.rollback()
                    await _set_status(session, household, "auth_failed", str(exc))
                    result.status, result.message = "auth_failed", str(exc)
                    return result
                except PaperlessUnreachable as exc:
                    await session.rollback()
                    await _set_status(session, household, "unreachable", str(exc))
                    result.status, result.message = "unreachable", str(exc)
                    return result
                except PaperlessError as exc:
                    await session.rollback()
                    await _set_status(session, household, "error", str(exc))
                    result.status, result.message = "error", str(exc)
                    return result
                await _set_status(session, household, "active", None)
                result.status = "active"
        finally:
            await lock.execute(
                text("select pg_advisory_unlock(hashtext(:key))"),
                {"key": f"paperless-sync:{household}"},
            )
    logger.info(
        "paperless_sync_done",
        extra={
            "household_id": str(household),
            "fetched": result.fetched,
            "checked": result.checked,
            "payments": result.payments,
            "tags_written": result.tags_written,
        },
    )
    return result

