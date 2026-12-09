"""Erstattungskette: Rechnung <-> Bescheid <-> Bankeingang je Fall.

Vertrag: docs/THEA.md, Abschnitt 4.4. Deterministisch aus dem, was die App
speichert - das Modell (Thea) liest die Kette nur aus und rechnet nichts nach:

  Rechnung   health_expense_cases. Ein Fall ist genau eine Rechnung; die
             Fundstelle kommt aus dem Rechnungsbeleg (reimbursement_documents
             vom Typ invoice/prescription, ueber case_id oder
             reimbursement_document_links samt Positionsindex).
  Bescheid   reimbursement_submissions mit decision_source = 'document' und
             status = 'decided' - derselbe Filter, mit dem
             reimbursement_decisions.refresh_case expected_minor bildet. Ohne
             Bescheiddokument, aber mit eingetragener Entscheidung
             (decision_status received/partial/rejected/appeal) steht die
             Entscheidung des Falls selbst da (source 'manual').
  Bank       health_transaction_allocations auf Fallebene. Zahlungen kommen
             nicht je Position, deshalb gibt es keine Aufteilung auf Zeilen.

Leistungspositionen innerhalb einer Rechnung speichert die App bewusst nicht
(keine medizinischen Beschreibungen, worker/health_documents/processor.py).
Die Kette hat deshalb heute genau eine Zeile je Fall; `lines` bleibt eine
Liste, damit der Vertrag haelt, falls Positionen spaeter dazukommen.

Fundstellen kommen aus document_extractions.field_evidence in der Form, die
der Worker schreibt und EvidencePageViewer.tsx liest ({page_number, box,
method}). Sie gelten nur, wenn der gezeigte Wert dem ausgelesenen Wert
(structured_data) entspricht: der Worker sucht die Fundstelle zum
ausgelesenen Wert, nach einer Korrektur zeigte sie sonst auf eine andere
Zahl.

Nur lesend - laeuft auch in read_only_session (Thea-Werkzeug
reimbursement_case) und unter der Gesundheits-RLS des Nutzers: ein Bescheid,
der unter einer anderen Person liegt, die der Nutzer nicht sehen darf, steht
mit Betrag (die Entscheidung haengt am Fall), aber ohne Fundstelle da.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Final
from uuid import UUID

from sqlalchemy import Row, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.reimbursement_chain import (
    ChainBankEntry,
    ChainDecision,
    ChainEvidence,
    ChainInvoice,
    ChainLine,
    ChainOutcome,
    ChainTotals,
    ReimbursementChain,
    SubmissionBasis,
)
from app.schemas.reimbursements import ReimbursementCase, ReimbursementDocument
from app.services import health_document_service, reimbursement_service

# Ab wann ein eingereichter Fall "laenger als ueblich" auf den Bescheid
# wartet. Im Erstattungsmodul gab es dafuer keine Schwelle; uebernommen ist
# die Schweigefrist der Schadenfaelle im naechtlichen Versicherungslauf
# (worker/insurance/scan.py `_CLAIM_SILENCE_DAYS`): nach
# dreissig Tagen sollte sich ein Sachbearbeiter gemeldet haben. Gezaehlt wird
# ab dem Einreichungsdatum (submission_starts), nie ab dem Rechnungsdatum.
DECISION_WAIT_DAYS: Final = 30

# Belegfotos einer Einreichung sind auch Rechnungsnachweis (je Position);
# eine eigene Rechnung geht ihnen aber vor.
_INVOICE_TYPES: Final = frozenset({"invoice", "prescription", "submission_receipt"})
# Am Fall eingetragene Entscheidung (ohne Bescheiddokument).
_DECIDED: Final = frozenset({"received", "partial", "rejected", "appeal"})
_SUBMITTED: Final = frozenset({"submitted", "documents_requested"})
# Reihenfolge wie reimbursement_decisions.approved_amount: alte PDFs nannten
# den Bescheidbetrag expected_minor bzw. reimbursed_minor.
_APPROVED_KEYS: Final = ("approved_minor", "expected_minor", "reimbursed_minor")
_INTERNAL_REFERENCE: Final = "document:"


@dataclass(frozen=True)
class SubmissionStart:
    """Seit wann ein Fall eingereicht ist - und woher das Datum stammt."""

    on: date
    basis: SubmissionBasis


@dataclass(frozen=True)
class _Extraction:
    structured: Mapping[str, Any]
    effective: Mapping[str, Any]
    evidence: Mapping[str, Any]


# ---------------------------------------------------------------- Zustaende


def is_decided(case: ReimbursementCase) -> bool:
    """Liegt eine Entscheidung vor? Ein uebernommener Bescheid setzt
    decision_status auf 'received' (reimbursement_decisions.refresh_case)."""
    return case.decision_status in _DECIDED


def is_submitted(case: ReimbursementCase) -> bool:
    return (
        case.submission_status in _SUBMITTED
        or case.decision_status != "none"
    )


def waits_for_decision(case: ReimbursementCase) -> bool:
    """Eingereicht, noch kein Bescheid, Fall nicht abgeschlossen.

    'documents_requested' zaehlt nicht: dort wartet der Versicherer auf den
    Nutzer, nicht umgekehrt (next_action des Falls)."""
    return (
        case.overall_status != "reconciled"
        and case.decision_status in ("none", "processing")
        and (case.submission_status == "submitted" or case.decision_status == "processing")
    )


def waiting_days(
    case: ReimbursementCase, start: SubmissionStart | None, today: date
) -> int | None:
    if start is None or not waits_for_decision(case):
        return None
    return (today - start.on).days


# ---------------------------------------------------------------- Einreichung


def _local_date(moment: datetime) -> date:
    """Kalendertag in der Ortszeit des Servers - derselbe Bezug wie
    date.today() in den Routen (Zeitstempel kommen in UTC)."""
    return moment.astimezone().date() if moment.tzinfo else moment.date()


def _as_date(value: Any) -> date | None:
    if isinstance(value, date):
        return value
    if not isinstance(value, str) or len(value) < 10:
        return None
    try:
        return date.fromisoformat(value[:10])
    except ValueError:
        return None


async def submission_starts(
    session: AsyncSession, household_id: UUID, cases: Sequence[ReimbursementCase]
) -> dict[UUID, SubmissionStart]:
    """Einreichungsdatum je Fall, in dieser Rangfolge:

    1. bestaetigter Einreichungsbeleg am Fall (submission_date, sonst sein
       Belegdatum - wie die Belegmaske in DocumentInspector.tsx); bei mehreren
       zaehlt der juengste (erneute Einreichung)
    2. letzte Aenderung des Einreichungsstatus im Fallprotokoll
       (health_case_events 'updated' mit submission_status in details.fields)
    3. Anlage des Falls - der Status steht seitdem unveraendert

    Zwei Abfragen fuer beliebig viele Faelle."""
    if not cases:
        return {}
    params = {
        "household_id": str(household_id),
        "case_ids": [str(case.id) for case in cases],
    }
    receipts = (
        await session.execute(
            text(
                "select links.case_id, "
                "e.data ->> 'submission_date' as submission_date, "
                "e.data ->> 'invoice_date' as invoice_date "
                "from (select d.id as document_id, d.case_id from reimbursement_documents d "
                "  where d.household_id = :household_id "
                "  and d.document_type = 'submission_receipt' "
                "  and d.case_id = any(cast(:case_ids as uuid[])) "
                "  union select l.document_id, l.case_id from reimbursement_document_links l "
                "  join reimbursement_documents d on d.id = l.document_id "
                "  where l.household_id = :household_id "
                "  and d.document_type = 'submission_receipt' "
                "  and l.case_id = any(cast(:case_ids as uuid[]))) links "
                "join lateral (select coalesce(x.confirmed_data, x.previous_confirmed_data) "
                "  as data from document_extractions x "
                "  where x.document_id = links.document_id and x.household_id = :household_id "
                "  order by x.created_at desc limit 1) e on e.data is not null"
            ),
            params,
        )
    ).all()
    by_receipt: dict[UUID, date] = {}
    for row in receipts:
        on = _as_date(row.submission_date) or _as_date(row.invoice_date)
        case_id = UUID(str(row.case_id))
        if on is not None and (case_id not in by_receipt or on > by_receipt[case_id]):
            by_receipt[case_id] = on

    changes = (
        await session.execute(
            text(
                "select case_id, max(created_at) as changed_at from health_case_events "
                "where household_id = :household_id "
                "and case_id = any(cast(:case_ids as uuid[])) and event_type = 'updated' "
                "and details -> 'fields' @> cast('[\"submission_status\"]' as jsonb) "
                "group by case_id"
            ),
            params,
        )
    ).all()
    by_change = {UUID(str(row.case_id)): _local_date(row.changed_at) for row in changes}

    starts: dict[UUID, SubmissionStart] = {}
    for case in cases:
        if case.id in by_receipt:
            starts[case.id] = SubmissionStart(by_receipt[case.id], "submission_receipt")
        elif case.id in by_change:
            starts[case.id] = SubmissionStart(by_change[case.id], "status_change")
        else:
            starts[case.id] = SubmissionStart(_local_date(case.created_at), "case_created")
    return starts


# ---------------------------------------------------------------- Fundstellen


async def _latest_extractions(
    session: AsyncSession, household_id: UUID, document_ids: set[UUID]
) -> dict[UUID, _Extraction]:
    """Juengste Extraktion je Dokument - dieselbe Wahl wie
    health_document_service.latest_extraction, nur fuer mehrere auf einmal."""
    if not document_ids:
        return {}
    rows = (
        await session.execute(
            text(
                "select distinct on (document_id) document_id, structured_data, "
                "confirmed_data, previous_confirmed_data, field_evidence "
                "from document_extractions where household_id = :household_id "
                "and document_id = any(cast(:document_ids as uuid[])) "
                "order by document_id, created_at desc"
            ),
            {
                "household_id": str(household_id),
                "document_ids": [str(item) for item in document_ids],
            },
        )
    ).all()
    out: dict[UUID, _Extraction] = {}
    for row in rows:
        structured = row.structured_data or {}
        out[UUID(str(row.document_id))] = _Extraction(
            structured=structured,
            effective=row.confirmed_data or row.previous_confirmed_data or structured,
            evidence=row.field_evidence or {},
        )
    return out


async def document_dates(
    session: AsyncSession, household_id: UUID, document_ids: set[UUID]
) -> dict[UUID, date | None]:
    """Belegdatum je Dokument aus der wirksamen Extraktion (bestaetigt vor
    Vorschlag): Bescheiddatum, sonst Einreichungsdatum, sonst Rechnungsdatum."""
    extractions = await _latest_extractions(session, household_id, document_ids)
    return {
        document_id: (
            _as_date(extraction.effective.get("statement_date"))
            or _as_date(extraction.effective.get("submission_date"))
            or _as_date(extraction.effective.get("invoice_date"))
        )
        for document_id, extraction in extractions.items()
    }


def _structured_value(data: Mapping[str, Any], key: str) -> Any:
    """Wert hinter einem field_evidence-Schluessel ("billed_minor" oder
    "items.<index>.billed_minor"). Der Positionsindex ist source_index bzw.
    die Listenposition - so vergibt ihn der Worker beim Schreiben der
    Fundstellen."""
    if not key.startswith("items."):
        return data.get(key)
    _prefix, index_text, field = key.split(".", 2)
    items = data.get("items")
    if not isinstance(items, list):
        return None
    for position, item in enumerate(items):
        if not isinstance(item, Mapping):
            continue
        source_index = item.get("source_index")
        if str(source_index if source_index is not None else position) == index_text:
            return item.get(field)
    return None


def _same_amount(value: Any, amount: int) -> bool:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    return float(value) == float(amount)


def _rotation(evidence: Mapping[str, Any], page_number: int) -> int:
    pages = evidence.get("_pages")
    if not isinstance(pages, list):
        return 0
    for page in pages:
        if isinstance(page, Mapping) and page.get("page_number") == page_number:
            rotation = page.get("rotation")
            return int(rotation) if isinstance(rotation, int | float) else 0
    return 0


def _evidence(
    document_id: UUID, extraction: _Extraction | None, keys: Sequence[str], amount: int
) -> ChainEvidence | None:
    """Erste gueltige Fundstelle (locations[0], wie die Oberflaeche) unter
    den Schluesseln, deren ausgelesener Wert dem gezeigten Betrag entspricht."""
    if extraction is None:
        return None
    for key in keys:
        if not _same_amount(_structured_value(extraction.structured, key), amount):
            continue
        entry = extraction.evidence.get(key)
        locations = entry.get("locations") if isinstance(entry, Mapping) else None
        if not isinstance(locations, list) or not locations:
            continue
        location = locations[0]
        if not isinstance(location, Mapping):
            continue
        page = location.get("page_number")
        box = location.get("box")
        if (
            not isinstance(page, int)
            or not isinstance(box, list)
            or len(box) != 4
            or not all(isinstance(item, int | float) for item in box)
        ):
            continue
        method = location.get("method")
        method_text = str(method) if method else None
        return ChainEvidence(
            document_id=document_id,
            field=key,
            page_number=page,
            box=(float(box[0]), float(box[1]), float(box[2]), float(box[3])),
            method=method_text,
            rotation=_rotation(extraction.evidence, page),
            approximate=bool(method_text and method_text.startswith("vision")),
        )
    return None


# ---------------------------------------------------------------- Seiten der Kette


def _linked_item(document: ReimbursementDocument, case_id: UUID) -> int | None:
    for link in document.linked_items:
        if link.case_id == case_id and link.item_index is not None:
            return link.item_index
    return None


def _invoice(
    case: ReimbursementCase,
    documents: Sequence[ReimbursementDocument],
    extractions: Mapping[UUID, _Extraction],
) -> ChainInvoice:
    """Rechnungsseite: Betrag und Kopf aus dem Fall, Fundstelle aus dem
    aeltesten Rechnungsbeleg, dessen ausgelesener Betrag passt."""
    chosen: tuple[UUID | None, int | None, ChainEvidence | None] = (None, None, None)
    candidates = sorted(
        (item for item in documents if item.document_type in _INVOICE_TYPES),
        key=lambda item: (item.document_type == "submission_receipt", item.created_at),
    )
    for document in candidates:
        item_index = _linked_item(document, case.id)
        key = f"items.{item_index}.billed_minor" if item_index is not None else "billed_minor"
        found = _evidence(document.id, extractions.get(document.id), (key,), case.billed_minor)
        if found is not None:
            chosen = (document.id, item_index, found)
            break
        if chosen[0] is None:
            chosen = (document.id, item_index, None)
    label = (
        f"Rechnung {case.invoice_number}"
        if case.invoice_number
        else f"Rechnung vom {case.invoice_date:%d.%m.%Y}"
    )
    return ChainInvoice(
        document_id=chosen[0],
        item_index=chosen[1],
        label=label,
        provider_name=case.provider_name,
        invoice_number=case.invoice_number,
        invoice_date=case.invoice_date,
        billed_minor=case.billed_minor,
        evidence=chosen[2],
    )


async def _decision_rows(
    session: AsyncSession, household_id: UUID, case_id: UUID
) -> list[Row[Any]]:
    return list(
        (
            await session.execute(
                text(
                    "select s.id, s.payer_id, p.name as payer_name, p.payer_type, "
                    "s.external_reference, s.source_document_id, s.source_item_index, "
                    "s.approved_minor, s.deductible_minor, s.noncovered_minor, s.status, "
                    "s.decided_at from reimbursement_submissions s "
                    "join reimbursement_payers p on p.id = s.payer_id "
                    "where s.household_id = :household_id and s.case_id = :case_id "
                    "and s.decision_source = 'document' and s.status = 'decided' "
                    "order by s.created_at"
                ),
                {"household_id": str(household_id), "case_id": str(case_id)},
            )
        ).all()
    )


def _document_decision(row: Row[Any], extractions: Mapping[UUID, _Extraction]) -> ChainDecision:
    document_id = UUID(str(row.source_document_id)) if row.source_document_id else None
    item_index = int(row.source_item_index) if row.source_item_index is not None else None
    extraction = extractions.get(document_id) if document_id else None
    keys = (f"items.{item_index}.approved_minor",) if item_index is not None else _APPROVED_KEYS
    reference = str(row.external_reference) if row.external_reference else None
    if reference is not None and reference.startswith(_INTERNAL_REFERENCE):
        # Ersatzschluessel aus apply_decision, keine Bescheidnummer.
        reference = None
    return ChainDecision(
        source="document",
        submission_id=row.id,
        payer_id=row.payer_id,
        payer_name=row.payer_name,
        payer_type=row.payer_type,
        reference=reference,
        statement_date=_as_date(extraction.effective.get("statement_date")) if extraction else None,
        recorded_on=_local_date(row.decided_at) if row.decided_at else None,
        status=str(row.status),
        approved_minor=int(row.approved_minor),
        deductible_minor=int(row.deductible_minor),
        noncovered_minor=int(row.noncovered_minor),
        document_id=document_id,
        item_index=item_index,
        evidence=(
            _evidence(document_id, extraction, keys, int(row.approved_minor))
            if document_id is not None
            else None
        ),
    )


def _line(
    case: ReimbursementCase, invoice: ChainInvoice, decisions: list[ChainDecision]
) -> ChainLine:
    billed = invoice.billed_minor
    if not decisions:
        outcome: ChainOutcome = "open" if is_submitted(case) else "not_submitted"
        return ChainLine(
            invoice=invoice,
            decisions=[],
            approved_minor=None,
            difference_minor=None,
            deductible_minor=0,
            noncovered_minor=0,
            unexplained_minor=None,
            outcome=outcome,
        )
    approved = sum(item.approved_minor for item in decisions)
    deductible = sum(item.deductible_minor for item in decisions)
    noncovered = sum(item.noncovered_minor for item in decisions)
    difference = billed - approved
    if approved >= billed:
        outcome = "full"
    elif approved == 0:
        outcome = "rejected"
    else:
        outcome = "reduced"
    return ChainLine(
        invoice=invoice,
        decisions=decisions,
        approved_minor=approved,
        difference_minor=difference,
        deductible_minor=deductible,
        noncovered_minor=noncovered,
        unexplained_minor=max(difference - deductible - noncovered, 0),
        outcome=outcome,
    )


# ---------------------------------------------------------------- Kette


async def build_chain(
    session: AsyncSession, household_id: UUID, case_id: UUID, *, today: date
) -> ReimbursementChain:
    """Die Kette eines Falls. 404 (HTTPException aus get_case), wenn der Fall
    fehlt oder unter RLS nicht sichtbar ist."""
    case = await reimbursement_service.get_case(session, household_id, case_id)
    documents = await health_document_service.list_documents(
        session, household_id, case_id=case_id
    )
    rows = await _decision_rows(session, household_id, case_id)
    allocations = await reimbursement_service.list_allocations(session, household_id, case_id)
    document_ids = {item.id for item in documents} | {
        UUID(str(row.source_document_id)) for row in rows if row.source_document_id
    }
    extractions = await _latest_extractions(session, household_id, document_ids)

    decisions = [_document_decision(row, extractions) for row in rows]
    if not decisions and is_decided(case):
        decisions = [
            ChainDecision(
                source="manual",
                status=case.decision_status,
                approved_minor=case.expected_minor,
                deductible_minor=case.deductible_minor,
                noncovered_minor=case.noncovered_minor,
            )
        ]
    lines = [_line(case, _invoice(case, documents, extractions), decisions)]

    bank = [
        ChainBankEntry(
            allocation_id=item.id,
            allocation_type=item.allocation_type,
            transaction_id=item.transaction_id,
            booked_date=item.booked_date,
            amount_minor=item.amount_minor,
            transaction_amount_minor=item.transaction_amount_minor,
            payee_label=item.payee_label,
            submission_id=item.submission_id,
        )
        for item in sorted(allocations, key=lambda entry: (entry.booked_date, entry.created_at))
    ]

    submitted = is_submitted(case)
    start = (
        (await submission_starts(session, household_id, [case])).get(case.id)
        if submitted
        else None
    )
    waited = waiting_days(case, start, today)

    approved = sum(line.approved_minor or 0 for line in lines)
    has_decision = any(line.decisions for line in lines)
    basis = approved if has_decision else case.expected_minor
    received = case.reimbursed_minor
    bank_received = sum(
        item.amount_minor for item in bank if item.allocation_type == "reimbursement"
    )
    totals = ChainTotals(
        billed_minor=sum(line.invoice.billed_minor for line in lines),
        submitted_minor=sum(line.invoice.billed_minor for line in lines) if submitted else 0,
        approved_minor=approved,
        expected_minor=case.expected_minor,
        received_minor=received,
        outstanding_minor=max(basis - received, 0),
        excess_received_minor=max(received - basis, 0),
        unexplained_minor=sum(line.unexplained_minor or 0 for line in lines),
        deductible_minor=sum(line.deductible_minor for line in lines),
        noncovered_minor=sum(line.noncovered_minor for line in lines),
        bank_received_minor=bank_received,
        received_without_booking_minor=max(received - bank_received, 0),
        unverified_received_minor=case.unverified_reimbursed_minor,
        paid_to_provider_minor=sum(
            item.amount_minor for item in bank if item.allocation_type == "provider_payment"
        ),
    )

    notes: list[str] = []
    if totals.excess_received_minor > 0:
        notes.append("received_exceeds_approved")
    if totals.received_without_booking_minor > 0:
        notes.append("received_without_booking")
    if totals.unverified_received_minor > 0:
        notes.append("cash_verification_required")
    if rows and case.expected_minor != approved:
        notes.append("expected_differs_from_decisions")
    if waited is not None and waited > DECISION_WAIT_DAYS:
        notes.append("decision_overdue")

    return ReimbursementChain(
        case_id=case.id,
        person_id=case.person_id,
        person_name=case.person_name,
        provider_name=case.provider_name,
        currency=case.currency,
        overall_status=case.overall_status,
        payment_status=case.payment_status,
        submission_status=case.submission_status,
        decision_status=case.decision_status,
        reimbursement_status=case.reimbursement_status,
        submitted_on=start.on if start else None,
        submitted_on_basis=start.basis if start else None,
        waiting_days=waited,
        waiting_threshold_days=DECISION_WAIT_DAYS,
        lines=lines,
        bank=bank,
        totals=totals,
        notes=notes,
    )
