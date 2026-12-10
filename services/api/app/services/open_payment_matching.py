"""Abgleich offener Zahlungen mit Buchungen: Vorschlaege, nie Entscheidungen.

Eine offene Zahlung (Betrag bekannt, noch kein Vorschlag, nichts bestaetigt)
sucht eine ausgehende Buchung mit genau diesem Betrag seit dem
Rechnungsdatum. Wer dazu passt, wird bewertet:

  Betrag stimmt                              0,50 (Mahnung: auch ohne Gebuehr 0,40)
  Rechnungsnummer im Verwendungszweck        +0,30
  vorgegebener Verwendungszweck gefunden     +0,20
  Empfaenger wiedererkannt                   +0,15
  gebucht zwischen Rechnung und Frist + 14   +0,05

Vorgeschlagen wird nur Eindeutiges: genau ein Kandidat, oder der beste liegt
mindestens MARGIN vor dem zweiten. Zwei gleich hohe Rechnungen desselben
Empfaengers ohne Rechnungsnummer im Verwendungszweck bleiben ohne Vorschlag -
dann waehlt der Mensch die Buchung (candidates()).

Eine Buchung wird hoechstens einer Zahlung vorgeschlagen und hoechstens einer
bestaetigt; eine abgelehnte Buchung kommt fuer diese Zahlung nie wieder.

Laeuft im Worker (privilegierte Sitzung, filtert selbst nach household_id)
nach jedem Import-Commit, nach Aenderungen an einer Zahlung und naechtlich.
candidates() laeuft im Request unter RLS.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any, Final, cast
from uuid import UUID

from sqlalchemy import CursorResult, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.services.open_payment_fields import comparable, name_words

# So viele Tage vor dem Rechnungsdatum darf eine Buchung liegen (Datum auf
# der Rechnung spaeter als die Abbuchung, Vorkasse).
DAYS_BEFORE_INVOICE: Final = 5
# Abstand zwischen bestem und zweitbestem Kandidaten fuer einen Vorschlag.
MARGIN: Final = 0.15
MIN_SCORE: Final = 0.5
# Manuelle Auswahl: so weit zurueck und so viele Buchungen.
MANUAL_DAYS_BEFORE: Final = 45
MANUAL_LIMIT: Final = 25


@dataclass(frozen=True)
class PaymentFacts:
    id: UUID
    amount_minor: int
    fee_minor: int | None
    currency: str
    invoice_number: str | None
    payment_reference: str | None
    creditor_name: str | None
    invoice_date: date | None
    due_date: date | None
    created_on: date

    @property
    def window_start(self) -> date:
        return (self.invoice_date or self.created_on) - timedelta(days=DAYS_BEFORE_INVOICE)

    def amounts(self) -> list[int]:
        """Ausgehende Betraege (negativ), die als Zahlung gelten."""
        found = [-self.amount_minor]
        if self.fee_minor and 0 < self.fee_minor < self.amount_minor:
            found.append(-(self.amount_minor - self.fee_minor))
        return found


@dataclass(frozen=True)
class Candidate:
    transaction_id: UUID
    booked_date: date
    amount_minor: int
    currency: str
    payee: str | None
    purpose: str | None
    account_name: str | None
    score: float
    evidence: str


def _payment(row: Any) -> PaymentFacts:
    return PaymentFacts(
        id=UUID(str(row.id)),
        amount_minor=int(row.amount_minor),
        fee_minor=int(row.fee_minor) if row.fee_minor is not None else None,
        currency=str(row.currency),
        invoice_number=row.invoice_number,
        payment_reference=row.payment_reference,
        creditor_name=row.creditor_name,
        invoice_date=row.invoice_date,
        due_date=row.due_date,
        created_on=row.created_on,
    )


def score(payment: PaymentFacts, tx: Any) -> tuple[float, str]:
    """Bewertung einer Buchung fuer eine Zahlung samt lesbarer Begruendung."""
    value = 0.0
    reasons: list[str] = []
    paid = -int(tx.amount_minor)
    if paid == payment.amount_minor:
        value += 0.5
        reasons.append("Betrag stimmt")
    elif payment.fee_minor and paid == payment.amount_minor - payment.fee_minor:
        value += 0.4
        reasons.append("Betrag ohne Mahngebühr")
    elif paid > 0:
        # Nur bei der Auswahl von Hand: naeher am Betrag ist besser.
        gap = abs(paid - payment.amount_minor) / max(payment.amount_minor, 1)
        value += max(0.0, 0.3 - gap)
    haystack = comparable(" ".join(
        part for part in (tx.purpose, tx.note, tx.payee_label, tx.payee_raw) if part
    ))
    invoice = comparable(payment.invoice_number)
    if len(invoice) >= 4 and invoice in haystack:
        value += 0.3
        reasons.append("Rechnungsnummer im Verwendungszweck")
    reference = comparable(payment.payment_reference)
    if len(reference) >= 6 and reference != invoice and reference in haystack:
        value += 0.2
        reasons.append("Verwendungszweck stimmt")
    creditor = name_words(payment.creditor_name)
    if creditor and creditor & name_words(" ".join(
        part for part in (tx.payee_label, tx.payee_raw, tx.purpose) if part
    )):
        value += 0.15
        reasons.append("Empfänger passt")
    booked: date = tx.booked_date
    start = payment.invoice_date or payment.created_on
    if payment.due_date and start <= booked <= payment.due_date + timedelta(days=14):
        value += 0.05
        reasons.append("rechtzeitig gebucht")
    return round(min(value, 1.0), 3), ", ".join(reasons) or "Betrag ähnlich"


_TX_COLUMNS = """
  t.id, t.booked_date, t.amount_minor, t.currency, t.payee_label, t.payee_raw,
  t.purpose_raw as purpose, t.note, a.name as account_name
"""


async def _strict_candidates(
    session: AsyncSession, household_id: UUID, payment: PaymentFacts, today: date
) -> list[Any]:
    return list(
        (
            await session.execute(
                text(
                    f"select {_TX_COLUMNS} from transactions t "
                    "left join accounts a on a.id = t.account_id "
                    "where t.household_id = :household_id and not t.is_archived "
                    "  and not t.is_transfer and t.currency = :currency "
                    "  and t.amount_minor = any(:amounts) "
                    "  and t.booked_date between :start and :today "
                    "  and not exists (select 1 from open_payment_matches m "
                    "    where m.transaction_id = t.id and m.status = 'confirmed') "
                    "  and not exists (select 1 from open_payment_matches m "
                    "    where m.transaction_id = t.id and m.open_payment_id = :payment_id "
                    "      and m.status = 'rejected') "
                    "order by t.booked_date, t.id"
                ),
                {
                    "household_id": str(household_id),
                    "currency": payment.currency,
                    "amounts": payment.amounts(),
                    "start": payment.window_start,
                    "today": today,
                    "payment_id": str(payment.id),
                },
            )
        ).all()
    )


def _pick(scored: list[tuple[float, str, Any]]) -> tuple[float, str, Any] | None:
    """Der eindeutige Kandidat oder keiner."""
    if not scored:
        return None
    ranked = sorted(scored, key=lambda item: (-item[0], item[2].booked_date))
    best = ranked[0]
    if best[0] < MIN_SCORE:
        return None
    if len(ranked) > 1 and best[0] - ranked[1][0] < MARGIN:
        return None
    return best


async def _today(session: AsyncSession, household_id: UUID) -> date:
    today: date = (
        await session.execute(
            text("select (now() at time zone timezone)::date from households where id = :id"),
            {"id": str(household_id)},
        )
    ).scalar_one()
    return today


async def run(session: AsyncSession, household_id: UUID) -> dict[str, int]:
    """Ein Abgleich fuer einen Haushalt. Schreibt nur Vorschlaege."""
    params = {"household_id": str(household_id)}
    # Vorschlaege, die nicht mehr stimmen koennen: Zahlung nicht mehr offen,
    # Buchung archiviert oder inzwischen anderswo bestaetigt.
    removed = cast(CursorResult[Any], (
        await session.execute(
            text(
                "delete from open_payment_matches m "
                "using open_payments p, transactions t "
                "where m.household_id = :household_id and m.status = 'suggested' "
                "  and p.id = m.open_payment_id and t.id = m.transaction_id "
                "  and (p.status <> 'open' or p.amount_minor is null or t.is_archived "
                "       or exists (select 1 from open_payment_matches c "
                "                  where c.transaction_id = m.transaction_id "
                "                    and c.status = 'confirmed'))"
            ),
            params,
        )
    )).rowcount
    today = await _today(session, household_id)
    rows = (
        await session.execute(
            text(
                "select p.id, p.amount_minor, p.fee_minor, p.currency, p.invoice_number, "
                "  p.payment_reference, p.creditor_name, p.invoice_date, p.due_date, "
                "  p.created_at::date as created_on "
                "from open_payments p "
                "where p.household_id = :household_id and p.status = 'open' "
                "  and p.amount_minor is not null "
                "  and not exists (select 1 from open_payment_matches m "
                "    where m.open_payment_id = p.id and m.status in ('suggested', 'confirmed')) "
                "order by p.due_date nulls last, p.invoice_date nulls last, p.created_at"
            ),
            params,
        )
    ).all()
    taken = {
        UUID(str(tx_id))
        for tx_id in (
            await session.execute(
                text(
                    "select transaction_id from open_payment_matches "
                    "where household_id = :household_id and status = 'suggested'"
                ),
                params,
            )
        ).scalars()
    }
    suggested = 0
    for row in rows:
        payment = _payment(row)
        scored = [
            (*score(payment, tx), tx)
            for tx in await _strict_candidates(session, household_id, payment, today)
            if UUID(str(tx.id)) not in taken
        ]
        choice = _pick(scored)
        if choice is None:
            continue
        value, evidence, tx = choice
        inserted = cast(CursorResult[Any], (
            await session.execute(
                text(
                    "insert into open_payment_matches (household_id, open_payment_id, "
                    "  transaction_id, status, source, score, evidence) "
                    "values (:household_id, :payment_id, :tx_id, 'suggested', 'rule', "
                    "  :score, :evidence) "
                    "on conflict do nothing"
                ),
                {
                    **params,
                    "payment_id": str(payment.id),
                    "tx_id": str(tx.id),
                    "score": value,
                    "evidence": evidence,
                },
            )
        )).rowcount
        if inserted:
            taken.add(UUID(str(tx.id)))
            suggested += 1
    return {"checked": len(rows), "suggested": suggested, "removed": int(removed or 0)}


async def candidates(
    session: AsyncSession, household_id: UUID, payment_id: UUID
) -> list[Candidate]:
    """Buchungen zur Auswahl von Hand, beste zuerst - auch mit abweichendem
    Betrag (Teilzahlung, Skonto, Sammelueberweisung)."""
    row = (
        await session.execute(
            text(
                "select p.id, p.amount_minor, p.fee_minor, p.currency, p.invoice_number, "
                "  p.payment_reference, p.creditor_name, p.invoice_date, p.due_date, "
                "  p.created_at::date as created_on "
                "from open_payments p where p.household_id = :household_id and p.id = :id"
            ),
            {"household_id": str(household_id), "id": str(payment_id)},
        )
    ).one_or_none()
    if row is None:
        return []
    today = await _today(session, household_id)
    start = (row.invoice_date or row.created_on) - timedelta(days=MANUAL_DAYS_BEFORE)
    txs = (
        await session.execute(
            text(
                f"select {_TX_COLUMNS} from transactions t "
                "left join accounts a on a.id = t.account_id "
                "where t.household_id = :household_id and not t.is_archived "
                "  and t.amount_minor < 0 and t.booked_date between :start and :today "
                "  and not exists (select 1 from open_payment_matches m "
                "    where m.transaction_id = t.id and m.status = 'confirmed') "
                "order by t.booked_date desc"
            ),
            {"household_id": str(household_id), "start": start, "today": today},
        )
    ).all()
    if row.amount_minor is None:
        facts = None
    else:
        facts = _payment(row)
    found: list[Candidate] = []
    for tx in txs:
        if facts is not None:
            value, evidence = score(facts, tx)
        else:
            value, evidence = 0.0, "Betrag der Zahlung unbekannt"
        found.append(
            Candidate(
                transaction_id=UUID(str(tx.id)),
                booked_date=tx.booked_date,
                amount_minor=int(tx.amount_minor),
                currency=str(tx.currency),
                payee=tx.payee_label or tx.payee_raw,
                purpose=tx.purpose or tx.note,
                account_name=tx.account_name,
                score=value,
                evidence=evidence,
            )
        )
    found.sort(key=lambda item: (-item.score, -item.booked_date.toordinal()))
    return found[:MANUAL_LIMIT]
