"""DMS-Erinnerungen: direkte Datums-Fundstellen, keine Fristenberechnung durch KI.

OCR liefert nur Vorschlaege. Erst eine ausdrueckliche Bestaetigung oder ein
manueller Eintrag erzeugt eine Erinnerung; kein Versand und keine fachliche
Statusaenderung. Alle Abfragen sind haushaltsgebunden und laufen unter RLS.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Iterable
from datetime import date
from typing import Any, Final, cast
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.document_reminder import (
    DocumentReminder,
    DocumentReminderConfirm,
    DocumentReminderCreate,
    DocumentReminderList,
    DocumentReminderProposal,
    DocumentReminderProposals,
    DocumentReminderUpdate,
    ReminderKind,
    ReminderStatus,
)
from app.services.household_document_queries import GENERAL_ONLY, not_found

MAX_PAGES: Final = 80
MAX_PAGE_CHARS: Final = 24_000
MAX_PROPOSALS: Final = 20
# Scanne eine groessere begrenzte Menge, damit bestaetigte Funde nicht die
# weiteren 20 Vorschlaege dahinter verdecken.
MAX_SCAN_PROPOSALS: Final = 200
MAX_REMINDER_LIST: Final = 200

# Nur ausdruecklich beschriftete vollstaendige Daten; keine aus Zeitraeumen
# berechneten Fristen und keine beliebigen Datumsangaben wie Rechnungsdatum.
_LABELS: Final[dict[ReminderKind, str]] = {
    "payment": (
        r"zahlbar\s+bis|zu\s+zahlen\s+bis|zahlungsziel(?:\s+bis)?|zahlungsfrist\s+bis|"
        r"fällig(?:\s+spätestens)?\s+(?:am|bis|zum)|fälligkeitsdatum"
    ),
    "cancellation": (
        r"kündigung(?:\s+spätestens)?(?:\s+einzureichen)?\s+bis|"
        r"kündigungsfrist\s+bis|spätester\s+kündigungstermin"
    ),
    "warranty": (
        r"garantie(?:zeit)?(?:\s+gültig|\s+läuft)?\s+bis|garantieende(?:\s+am)?|"
        r"gewährleistung(?:\s+gültig)?\s+bis"
    ),
    "validity": r"gültig\s+bis(?:\s+einschließlich)?|gültigkeitsende(?:\s+am)?",
    "submission": (
        r"(?:einreichungsfrist|antragsfrist|rücksendefrist|antwortfrist)\s+bis|"
        r"(?:einreichen|nachreichen|einzusenden|zurücksenden)\s+bis|frist\s+bis"
    ),
}
_TITLES: Final[dict[ReminderKind, str]] = {
    "payment": "Zahlungsziel laut Dokument",
    "cancellation": "Kündigungstermin laut Dokument",
    "warranty": "Garantie / Gewährleistung laut Dokument",
    "validity": "Gültigkeitsende laut Dokument",
    "submission": "Frist / Einreichung laut Dokument",
}
_DATE_RE = re.compile(
    r"(?<!\w)(?:"
    + "|".join(f"(?P<{kind}>{pattern})" for kind, pattern in _LABELS.items())
    + r")[ \t]*(?:(?:zum|einschließlich)[ \t]+)?(?:[:=–—-][ \t]*)?(?:\r?\n[ \t]*)?"
    r"(?P<due>(?:[0-9]{1,2}\.[0-9]{1,2}\.[0-9]{4}|[0-9]{4}-[0-9]{2}-[0-9]{2}))"
    r"(?![0-9])",
    re.IGNORECASE,
)
_BASE_SELECT = (
    "select r.id, r.document_id, d.title as document_title, r.title, r.kind, r.status, "
    "r.due_on, r.note, r.source, r.source_page, r.source_quote, r.created_at, r.updated_at "
    "from household_document_reminders r join household_documents d "
    "on d.id = r.document_id and d.household_id = r.household_id "
)


def _parse_date(raw: str) -> date | None:
    try:
        if "." in raw:
            day, month, year = map(int, raw.split("."))
            value = date(year, month, day)
        else:
            value = date.fromisoformat(raw)
    except ValueError:
        return None
    return value if 1900 <= value.year <= 2200 else None


def extract_proposals(
    pages: Iterable[tuple[int, str]], *, limit: int = MAX_PROPOSALS
) -> DocumentReminderProposals:
    """Identifiziert beschriftete Daten; Duplikate derselben Art/Zeit nur einmal."""
    items: list[DocumentReminderProposal] = []
    seen: set[tuple[ReminderKind, date]] = set()
    for page_number, content in pages:
        for match in _DATE_RE.finditer(content):
            kind = next(key for key in _LABELS if match.group(key) is not None)
            due_on = _parse_date(match.group("due"))
            if due_on is None or (kind, due_on) in seen:
                continue
            # Explizite Negation nicht als Handlungsbedarf vorschlagen.
            before = content[max(0, match.start() - 28) : match.start()].rsplit("\n", 1)[-1]
            if re.search(r"\b(?:nicht|keine[rn]?)\s*$", before, re.IGNORECASE):
                continue
            quote = " ".join(match.group(0).split())
            if len(quote) > 220:
                continue
            if len(items) >= limit:
                return DocumentReminderProposals(items=items, truncated=True)
            key = hashlib.sha256(
                f"{kind}|{due_on.isoformat()}|{page_number}|{quote}".encode()
            ).hexdigest()
            seen.add((kind, due_on))
            items.append(
                DocumentReminderProposal(
                    key=key,
                    title=_TITLES[kind],
                    kind=kind,
                    due_on=due_on,
                    source_page=page_number,
                    source_quote=quote,
                )
            )
    return DocumentReminderProposals(items=items)


async def _require_document(
    session: AsyncSession, household_id: UUID, document_id: UUID, *, lock: bool = False
) -> tuple[str, int | None]:
    row = (
        await session.execute(
            text(
                "select status, page_count from household_documents "
                "where household_id = :household_id and id = :document_id"
                + (" for update" if lock else "")
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        raise not_found()
    return str(row.status), cast(int | None, row.page_count)


async def _current_proposals(
    session: AsyncSession, household_id: UUID, document_id: UUID, *, lock: bool = False
) -> DocumentReminderProposals:
    status, page_count = await _require_document(session, household_id, document_id, lock=lock)
    if status != "ready":
        return DocumentReminderProposals(items=[])
    rows = (
        await session.execute(
            text(
                "select page_number, left(text, :max_chars) as page_text, "
                "length(text) > :max_chars as truncated from household_document_pages "
                "where household_id = :household_id and document_id = :document_id "
                "order by page_number limit :max_pages"
            ),
            {
                "household_id": str(household_id),
                "document_id": str(document_id),
                "max_chars": MAX_PAGE_CHARS,
                "max_pages": MAX_PAGES,
            },
        )
    ).all()
    result = extract_proposals(
        ((row.page_number, row.page_text) for row in rows), limit=MAX_SCAN_PROPOSALS
    )
    if (page_count or 0) > MAX_PAGES or any(row.truncated for row in rows):
        result.truncated = True
    return result


async def suggest_reminders(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> DocumentReminderProposals:
    result = await _current_proposals(session, household_id, document_id)
    if not result.items:
        return result
    existing = (
        await session.execute(
            text(
                "select kind, due_on from household_document_reminders "
                "where household_id = :household_id and document_id = :document_id"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).all()
    known = {(row.kind, row.due_on) for row in existing}
    # Auch erledigte oder verworfene Vorschlaege bleiben bewusst aussortiert.
    remaining = [item for item in result.items if (item.kind, item.due_on) not in known]
    result.truncated = result.truncated or len(remaining) > MAX_PROPOSALS
    result.items = remaining[:MAX_PROPOSALS]
    return result


async def list_reminders(
    session: AsyncSession,
    household_id: UUID,
    *,
    today: date,
    document_id: UUID | None = None,
    status_filter: ReminderStatus | None = None,
    until: date | None = None,
    limit: int = MAX_REMINDER_LIST,
    offset: int = 0,
    general_only: bool = False,
) -> DocumentReminderList:
    """general_only=True fuer Wege ausserhalb der eigenen DMS-Ansicht (Home
    Assistant, Thea): ohne Fristen von Gesundheitsbelegen und offenen
    Vorschlaegen. Die DMS-Ansicht selbst zeigt, was die RLS freigibt."""
    if document_id is not None:
        await _require_document(session, household_id, document_id)
    clauses = ["r.household_id = :household_id"]
    params: dict[str, Any] = {"household_id": str(household_id), "today": today}
    if general_only:
        clauses.append(
            "exists (select 1 from household_documents d where d.id = r.document_id "
            f"and d.household_id = r.household_id and {GENERAL_ONLY})"
        )
    if document_id is not None:
        clauses.append("r.document_id = :document_id")
        params["document_id"] = str(document_id)
    if status_filter is not None:
        clauses.append("r.status = :status_filter")
        params["status_filter"] = status_filter
    if until is not None:
        clauses.append("r.due_on <= :until")
        params["until"] = until
    where = " where " + " and ".join(clauses)
    counts = (
        await session.execute(
            text(
                "select count(*) as total, "
                "count(*) filter (where r.status = 'open' and r.due_on < :today) as overdue_count, "
                "count(*) filter (where r.status = 'open' and r.due_on >= :today) "
                "as upcoming_count "
                "from household_document_reminders r" + where
            ),
            params,
        )
    ).one()
    rows = (
        await session.execute(
            text(
                _BASE_SELECT + where + " order by (r.status <> 'open'), r.due_on, r.id "
                "limit :limit offset :offset"
            ),
            {**params, "limit": limit, "offset": offset},
        )
    ).all()
    return DocumentReminderList(
        items=[DocumentReminder.model_validate(dict(row._mapping)) for row in rows],
        total=counts.total,
        overdue_count=counts.overdue_count,
        upcoming_count=counts.upcoming_count,
        today=today,
        until=until,
    )


async def _read_reminder(
    session: AsyncSession, household_id: UUID, reminder_id: UUID
) -> DocumentReminder:
    row = (
        await session.execute(
            text(_BASE_SELECT + "where r.household_id = :household_id and r.id = :id"),
            {"household_id": str(household_id), "id": str(reminder_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(404, "document_reminder_not_found")
    return DocumentReminder.model_validate(dict(row._mapping))


async def create_manual_reminder(
    session: AsyncSession, household_id: UUID, payload: DocumentReminderCreate
) -> DocumentReminder:
    await _require_document(session, household_id, payload.document_id, lock=True)
    reminder_id = (
        await session.execute(
            text(
                "insert into household_document_reminders "
                "(household_id, document_id, title, kind, due_on, note) "
                "values (:household_id, :document_id, :title, :kind, :due_on, :note) returning id"
            ),
            {
                "household_id": str(household_id),
                "document_id": str(payload.document_id),
                "title": payload.title,
                "kind": payload.kind,
                "due_on": payload.due_on,
                "note": payload.note.strip() if payload.note else None,
            },
        )
    ).scalar_one()
    return await _read_reminder(session, household_id, reminder_id)


async def confirm_reminder(
    session: AsyncSession, household_id: UUID, payload: DocumentReminderConfirm
) -> DocumentReminder:
    # Der Client kann keine Fundstelle, kein Datum und keinen Typ einschleusen;
    # der Schluessel wird gegen die aktuelle, gesperrte Dokumentversion geprueft.
    result = await _current_proposals(session, household_id, payload.document_id, lock=True)
    proposal = next((item for item in result.items if item.key == payload.proposal_key), None)
    if proposal is None:
        raise HTTPException(409, "document_reminder_proposal_changed")
    params = {
        "household_id": str(household_id),
        "document_id": str(payload.document_id),
        "kind": proposal.kind,
        "due_on": proposal.due_on,
    }
    existing = (
        await session.execute(
            text(
                "select id from household_document_reminders where household_id = :household_id "
                "and document_id = :document_id and kind = :kind and due_on = :due_on "
                "order by created_at limit 1"
            ),
            params,
        )
    ).scalar_one_or_none()
    if existing is not None:
        return await _read_reminder(session, household_id, existing)
    reminder_id = (
        await session.execute(
            text(
                "insert into household_document_reminders "
                "(household_id, document_id, title, kind, due_on, source, source_page, "
                "source_quote, proposal_key) values (:household_id, :document_id, :title, "
                ":kind, :due_on, 'ocr', :page, :quote, :key) returning id"
            ),
            {
                **params,
                "title": proposal.title,
                "page": proposal.source_page,
                "quote": proposal.source_quote,
                "key": proposal.key,
            },
        )
    ).scalar_one()
    return await _read_reminder(session, household_id, reminder_id)


async def update_reminder(
    session: AsyncSession, household_id: UUID, reminder_id: UUID, payload: DocumentReminderUpdate
) -> DocumentReminder:
    updated = (
        await session.execute(
            text(
                "update household_document_reminders set status = :status, updated_at = now() "
                "where household_id = :household_id and id = :id "
                "and updated_at = :expected returning id"
            ),
            {
                "household_id": str(household_id),
                "id": str(reminder_id),
                "status": payload.status,
                "expected": payload.expected_updated_at,
            },
        )
    ).scalar_one_or_none()
    if updated is None:
        await _read_reminder(session, household_id, reminder_id)
        raise HTTPException(409, "document_reminder_changed")
    return await _read_reminder(session, household_id, reminder_id)
