"""Thea-Werkzeuge: Erstattungen (PKV/Beihilfe), nur lesend.

Jedes Werkzeug ruft dieselben Dienste wie die Routen in
api/v1/routes/reimbursements.py - keine zweite Rechenregel:

  reimbursements_overview  get_summary (GET /summary), list_cases, list_people,
                           list_marks (GET /marks/open)
  reimbursement_cases      list_cases (GET /cases)
  reimbursement_case       get_case, list_documents und die Erstattungskette
                           (reimbursement_chain_service.build_chain - dieselbe
                           Funktion wie GET /cases/{id}/chain)
  reimbursement_folders    Sichtbare private Belegordner (manuell/intelligent)
  reimbursement_folder_documents
                           Metadaten der sichtbaren Mitglieder eines Ordners;
                           kein Volltext aus Gesundheitsbelegen

Alles laeuft in read_only_session unter der RLS des Nutzers. Gesundheitsfaelle
sind enger geschuetzt als der Haushalt (health_can_access_person): ein
Mitglied ohne Freigabe fuer eine Person sieht deren Faelle hier nicht - die
Werkzeuge filtern nicht selbst, sie bekommen die Zeilen gar nicht erst.

Ausgabe in Euro (plain/records). Belege nur mit Titel, Typ und Datum - kein
Volltext, keine Feldwerte aus dem PDF ausser den Betraegen der Kette.
"""

from datetime import date
from typing import Any, Final, get_args
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text

from app.assistant import links
from app.assistant.tools.args import (
    check_keys,
    choice_arg,
    int_arg,
    optional_int_arg,
    text_arg,
    uuid_arg,
)
from app.assistant.tools.base import (
    ToolArgs,
    ToolContext,
    ToolLink,
    ToolRejected,
    ToolReply,
    ToolSpec,
    object_schema,
    plain,
    records,
    table_of,
)
from app.schemas.reimbursement_chain import ChainEvidence, ReimbursementChain
from app.schemas.reimbursements import (
    DocumentProcessingStatus,
    DocumentType,
    ReimbursementCase,
)
from app.services import (
    health_document_service,
    reimbursement_chain_service,
    reimbursement_folder_service,
    reimbursement_mark_service,
    reimbursement_service,
)
from app.services.reimbursement_chain_service import SubmissionStart

# Wertebereich wie die Query-Schranken der Routen (year ge=2000, le=2200).
_YEAR_MIN: Final = 2000
_YEAR_MAX: Final = 2200
# Hoechstwert der Route GET /marks/open (limit le=500).
_MARKS_LIMIT: Final = 500
# Ab dieser Groesse traegt eine Liste keine Einzelverweise mehr (docs/THEA.md 4.1).
LINK_ROWS_MAX: Final = 5
_FOLDER_LIMIT: Final = 200
_DOCUMENT_TYPES: Final[tuple[str, ...]] = get_args(DocumentType)
_DOCUMENT_STATUSES: Final[tuple[str, ...]] = get_args(DocumentProcessingStatus)

# 'open' = alles ausser 'reconciled'; die uebrigen wie overall_status.
_STATUSES: Final = ("open", "action_required", "waiting", "draft", "reconciled")


def case_label(case: ReimbursementCase) -> str:
    return f"{case.provider_name}, {case.invoice_date:%d.%m.%Y} ({case.person_name})"


def case_link(case: ReimbursementCase) -> ToolLink:
    return links.reimbursement_case(case.id, case_label(case))


def _not_found(case_id: UUID) -> ToolRejected:
    return ToolRejected(
        f"Einen Erstattungsfall {case_id} gibt es nicht oder er ist für dich nicht "
        "freigegeben. Gültige IDs liefert reimbursement_cases."
    )


async def _payers_by_case(ctx: ToolContext, case_ids: list[UUID]) -> dict[UUID, list[str]]:
    """Kostentraeger je Fall aus den uebernommenen Bescheiden - derselbe
    Filter wie die Kette (decision_source 'document', status 'decided')."""
    if not case_ids:
        return {}
    rows = await ctx.session.execute(
        text(
            "select s.case_id, array_agg(distinct p.name order by p.name) as payers "
            "from reimbursement_submissions s "
            "join reimbursement_payers p on p.id = s.payer_id "
            "where s.household_id = :household_id "
            "and s.case_id = any(cast(:case_ids as uuid[])) "
            "and s.decision_source = 'document' and s.status = 'decided' "
            "group by s.case_id"
        ),
        {"household_id": str(ctx.household_id), "case_ids": [str(item) for item in case_ids]},
    )
    return {UUID(str(row.case_id)): list(row.payers) for row in rows}


def _case_row(
    case: ReimbursementCase,
    payers: dict[UUID, list[str]],
    starts: dict[UUID, SubmissionStart],
    today: date,
) -> dict[str, Any]:
    start = starts.get(case.id)
    return {
        "id": case.id,
        "person_id": case.person_id,
        "person_name": case.person_name,
        "provider_name": case.provider_name,
        "invoice_number": case.invoice_number,
        "invoice_date": case.invoice_date,
        "billed_minor": case.billed_minor,
        "expected_minor": case.expected_minor,
        "received_minor": case.reimbursed_minor,
        "outstanding_minor": case.outstanding_minor,
        "own_share_minor": case.deductible_minor + case.noncovered_minor,
        "payers": payers.get(case.id, []),
        "overall_status": case.overall_status,
        "payment_status": case.payment_status,
        "submission_status": case.submission_status,
        "submitted_on": start.on if start else None,
        "waiting_days": reimbursement_chain_service.waiting_days(case, start, today),
        "decision_status": case.decision_status,
        "reimbursement_status": case.reimbursement_status,
        "next_action": case.next_action,
        "next_action_due": case.next_action_due,
        "payment_due": case.due_date,
        "document_count": case.document_count,
        "unverified_received_minor": case.unverified_reimbursed_minor,
    }


# ---------------------------------------------------------------- Uebersicht


async def _overview(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("year",))
    year = int_arg(args, "year", default=ctx.today.year, minimum=_YEAR_MIN, maximum=_YEAR_MAX)
    year_summary = await reimbursement_service.get_summary(ctx.session, ctx.household_id, year)
    cases = await reimbursement_service.list_cases(ctx.session, ctx.household_id)
    people = await reimbursement_service.list_people(ctx.session, ctx.household_id)
    marks = await reimbursement_mark_service.list_marks(
        ctx.session, ctx.household_id, only_open=True, limit=_MARKS_LIMIT
    )

    open_cases = [case for case in cases if case.overall_status != "reconciled"]
    waiting = [case for case in open_cases if reimbursement_chain_service.waits_for_decision(case)]
    starts = await reimbursement_chain_service.submission_starts(
        ctx.session, ctx.household_id, waiting
    )
    threshold = reimbursement_chain_service.DECISION_WAIT_DAYS
    waited = {
        case.id: reimbursement_chain_service.waiting_days(case, starts.get(case.id), ctx.today)
        for case in waiting
    }
    oldest = min(waiting, key=lambda case: starts[case.id].on, default=None)
    by_status: dict[str, int] = {}
    for case in open_cases:
        by_status[case.overall_status] = by_status.get(case.overall_status, 0) + 1

    summary = {
        "year": year,
        "year_figures": year_summary.model_dump(exclude={"year", "currency"}),
        "open_case_count": len(open_cases),
        "open_by_status": by_status,
        "outstanding_minor": sum(case.outstanding_minor for case in open_cases),
        "waiting_for_decision_count": len(waiting),
        "waiting_threshold_days": threshold,
        "waiting_over_threshold_count": sum(
            1 for value in waited.values() if value is not None and value > threshold
        ),
        "oldest_waiting": (
            {
                "case_id": oldest.id,
                "provider_name": oldest.provider_name,
                "person_name": oldest.person_name,
                "submitted_on": starts[oldest.id].on,
                "submitted_on_basis": starts[oldest.id].basis,
                "waiting_days": waited[oldest.id],
            }
            if oldest is not None
            else None
        ),
        "unverified_received_minor": sum(case.unverified_reimbursed_minor for case in cases),
        "open_marks": {
            "count": len(marks),
            "expected_minor": sum(mark.expected_minor or 0 for mark in marks),
            "amount_unknown_count": sum(1 for mark in marks if mark.expected_minor is None),
        },
    }
    rows = []
    for person in people:
        own = [case for case in open_cases if case.person_id == person.id]
        rows.append(
            {
                "person_id": person.id,
                "person_name": person.display_name,
                "open_case_count": len(own),
                "outstanding_minor": sum(case.outstanding_minor for case in own),
                "action_required_count": sum(
                    1 for case in own if case.overall_status == "action_required"
                ),
                "waiting_for_decision_count": sum(1 for case in own if case.id in waited),
            }
        )
    return ToolReply(
        text=(
            "year_figures gelten für Rechnungen des Jahres; open_* über alle Jahre. "
            "open_marks: als erstattungsfähig markierte Buchungen ohne Fall. "
            "Tabelle: je Person."
        ),
        summary=plain(summary),
        table=table_of(records(rows)),
        links=(
            tuple(case_link(case) for case in waiting)
            if len(waiting) <= LINK_ROWS_MAX
            else (links.reimbursements_home(),)
        ),
    )


# ---------------------------------------------------------------- Faelle


async def _cases(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("status", "person_id", "year", "search"))
    status = choice_arg(args, "status", _STATUSES)
    person_id = (
        uuid_arg(args, "person_id", source="reimbursements_overview")
        if args.get("person_id") is not None
        else None
    )
    year = optional_int_arg(args, "year", minimum=_YEAR_MIN, maximum=_YEAR_MAX)
    search = text_arg(args, "search")
    cases = await reimbursement_service.list_cases(
        ctx.session, ctx.household_id, year=year, person_id=person_id, search=search
    )
    # Gefiltert wird auf dem angezeigten Status (Altwerte ohne Banknachweis
    # erscheinen als action_required), nicht auf der gespeicherten Spalte.
    if status == "open":
        cases = [case for case in cases if case.overall_status != "reconciled"]
    elif status is not None:
        cases = [case for case in cases if case.overall_status == status]

    payers = await _payers_by_case(ctx, [case.id for case in cases])
    starts = await reimbursement_chain_service.submission_starts(
        ctx.session,
        ctx.household_id,
        [case for case in cases if reimbursement_chain_service.is_submitted(case)],
    )
    by_status: dict[str, int] = {}
    for case in cases:
        by_status[case.overall_status] = by_status.get(case.overall_status, 0) + 1
    summary = {
        "count": len(cases),
        "by_status": by_status,
        "billed_minor": sum(case.billed_minor for case in cases),
        "received_minor": sum(case.reimbursed_minor for case in cases),
        "outstanding_minor": sum(case.outstanding_minor for case in cases),
        "currencies": sorted({case.currency for case in cases}),
    }
    rows = [_case_row(case, payers, starts, ctx.today) for case in cases]
    return ToolReply(
        summary=plain(summary),
        table=table_of(records(rows)),
        links=tuple(case_link(case) for case in cases) if len(cases) <= LINK_ROWS_MAX else (),
    )


# ---------------------------------------------------------------- Ein Fall mit Kette


def _evidence_fields(evidence: ChainEvidence | None) -> dict[str, Any]:
    """Fuer das Modell nur Seite und 'ungefaehr' - die Box ist fuer die
    Oberflaeche (GET /cases/{id}/chain)."""
    return {
        "evidence_page": evidence.page_number if evidence else None,
        "evidence_approximate": evidence.approximate if evidence else None,
    }


def _lines(chain: ReimbursementChain) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for line in chain.lines:
        invoice = line.invoice
        out.append(
            {
                "invoice": {
                    "label": invoice.label,
                    "invoice_number": invoice.invoice_number,
                    "invoice_date": invoice.invoice_date,
                    "billed_minor": invoice.billed_minor,
                    "document_id": invoice.document_id,
                    **_evidence_fields(invoice.evidence),
                },
                "decisions": [
                    {
                        "source": item.source,
                        "payer_name": item.payer_name,
                        "payer_type": item.payer_type,
                        "reference": item.reference,
                        "statement_date": item.statement_date,
                        "status": item.status,
                        "approved_minor": item.approved_minor,
                        "deductible_minor": item.deductible_minor,
                        "noncovered_minor": item.noncovered_minor,
                        "document_id": item.document_id,
                        **_evidence_fields(item.evidence),
                    }
                    for item in line.decisions
                ],
                "approved_minor": line.approved_minor,
                "difference_minor": line.difference_minor,
                "deductible_minor": line.deductible_minor,
                "noncovered_minor": line.noncovered_minor,
                "unexplained_minor": line.unexplained_minor,
                "outcome": line.outcome,
            }
        )
    return out


async def _case(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, ("id",))
    case_id = uuid_arg(args, "id", source="reimbursement_cases")
    try:
        case = await reimbursement_service.get_case(ctx.session, ctx.household_id, case_id)
        chain = await reimbursement_chain_service.build_chain(
            ctx.session, ctx.household_id, case_id, today=ctx.today
        )
    except HTTPException:
        raise _not_found(case_id) from None
    documents = await health_document_service.list_documents(
        ctx.session, ctx.household_id, case_id=case_id
    )
    dates = await reimbursement_chain_service.document_dates(
        ctx.session, ctx.household_id, {item.id for item in documents}
    )
    summary = {
        "case": {
            "id": case.id,
            "person_id": case.person_id,
            "person_name": case.person_name,
            "provider_name": case.provider_name,
            "invoice_number": case.invoice_number,
            "invoice_date": case.invoice_date,
            "treatment_from": case.treatment_from,
            "treatment_to": case.treatment_to,
            "payment_due": case.due_date,
            "overall_status": case.overall_status,
            "payment_status": case.payment_status,
            "submission_status": case.submission_status,
            "submitted_on": chain.submitted_on,
            "submitted_on_basis": chain.submitted_on_basis,
            "waiting_days": chain.waiting_days,
            "waiting_threshold_days": chain.waiting_threshold_days,
            "decision_status": case.decision_status,
            "reimbursement_status": case.reimbursement_status,
            "next_action": case.next_action,
            "next_action_due": case.next_action_due,
            "note": case.notes,
        },
        "totals": chain.totals,
        "lines": _lines(chain),
        "findings": chain.notes,
        "documents": [
            {
                "id": item.id,
                "title": item.original_filename,
                "document_type": item.document_type,
                "document_date": dates.get(item.id),
                "uploaded_on": item.created_at.astimezone().date(),
                "processing_status": item.processing_status,
            }
            for item in documents
        ],
    }
    bank = [
        {
            "booked_date": item.booked_date,
            "allocation_type": item.allocation_type,
            "amount_minor": item.amount_minor,
            "transaction_amount_minor": item.transaction_amount_minor,
            "payee_label": item.payee_label,
            "transaction_id": item.transaction_id,
        }
        for item in chain.bank
    ]
    case_links: list[ToolLink] = [case_link(case)]
    case_links += [links.health_document(item.id, item.original_filename) for item in documents]
    case_links += [
        links.transaction(item.transaction_id, item.payee_label) for item in chain.bank
    ]
    return ToolReply(
        text=(
            "Erstattungskette: lines = Rechnung ↔ Bescheid(e) je Position (outcome full/"
            "reduced/rejected/open/not_submitted), totals = Summen, Tabelle = zugeordnete "
            "Bankbuchungen (reimbursement = Erstattung, provider_payment = Zahlung an den "
            "Leistungserbringer). Alles vom Code gerechnet."
        ),
        summary=plain(summary),
        table=table_of(records(bank)),
        links=links.dedupe(case_links),
    )


# ---------------------------------------------------------------- Private Belegordner


async def _folders(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    """Manuelle/intelligente Ordner: dieselbe Mitgliedschaft wie die Oberflaeche."""
    check_keys(args, ("person_id", "q", "offset"))
    person_id = (
        uuid_arg(args, "person_id", source="reimbursements_overview")
        if args.get("person_id") is not None
        else None
    )
    query = text_arg(args, "q")
    offset = int_arg(args, "offset", default=0, minimum=0)
    result = await reimbursement_folder_service.list_folders(ctx.session, ctx.household_id)
    folders = [
        folder
        for folder in result.folders
        if (person_id is None or folder.insured_person_id == person_id)
        and (query is None or query.casefold() in folder.name.casefold())
    ]
    page = folders[offset : offset + _FOLDER_LIMIT]
    rows = [
        {
            "folder_id": folder.id,
            "name": folder.name,
            "person_id": folder.insured_person_id,
            "kind": folder.kind,
            "payer_name": folder.payer_name,
            "document_count": len(folder.document_ids),
        }
        for folder in page
    ]
    return ToolReply(
        text="Nur private Ordner von Personen, deren Belege für den Nutzer freigegeben sind.",
        summary={"total": len(folders), "offset": offset, "shown": len(page)},
        table=table_of(records(rows)),
        links=(
            tuple(links.reimbursement_folder(folder.id, folder.name) for folder in page)
            if len(page) <= LINK_ROWS_MAX
            else (links.reimbursements_home(),)
        ),
    )


async def _folder_documents(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    """Metadaten aus genau einem privaten Ordner (kein Text aus Gesundheits-PDFs)."""
    check_keys(args, ("folder_id", "q", "document_type", "processing_status", "offset"))
    folder_id = uuid_arg(args, "folder_id", source="reimbursement_folders")
    query = text_arg(args, "q")
    document_type = choice_arg(args, "document_type", _DOCUMENT_TYPES)
    processing_status = choice_arg(args, "processing_status", _DOCUMENT_STATUSES)
    offset = int_arg(args, "offset", default=0, minimum=0)
    try:
        folder = await reimbursement_folder_service.get_folder(
            ctx.session, ctx.household_id, folder_id
        )
    except HTTPException as error:
        if error.status_code not in (403, 404):
            raise
        raise ToolRejected(
            "Dieser private Ordner ist nicht verfügbar. "
            "Gültige IDs liefert reimbursement_folders."
        ) from None

    # Erst die mit RLS gelesene Ordner-Mitgliedschaft ermitteln, dann ebenfalls
    # unter RLS lesen. Die Abfrage ist auf diese Person UND diese Belege begrenzt.
    member_ids = set(folder.document_ids)
    documents = (
        await health_document_service.list_documents(
            ctx.session,
            ctx.household_id,
            person_id=folder.insured_person_id,
            document_ids=folder.document_ids,
        )
        if member_ids
        else []
    )
    matches = [
        item
        for item in documents
        if item.id in member_ids
        and item.insured_person_id == folder.insured_person_id
        and (query is None or query.casefold() in item.original_filename.casefold())
        and (document_type is None or item.document_type == document_type)
        and (processing_status is None or item.processing_status == processing_status)
    ]
    page = matches[offset : offset + _FOLDER_LIMIT]
    dates = await reimbursement_chain_service.document_dates(
        ctx.session, ctx.household_id, {item.id for item in page}
    )
    rows = [
        {
            "id": item.id,
            "title": item.original_filename,
            "document_type": item.document_type,
            "document_date": dates.get(item.id),
            "uploaded_on": item.created_at.astimezone().date(),
            "processing_status": item.processing_status,
            "case_ids": sorted({*item.linked_case_ids, *([item.case_id] if item.case_id else [])}),
        }
        for item in page
    ]
    return ToolReply(
        text=(
            "Nur Metadaten aus dem gewählten privaten Ordner. q sucht im Dateinamen, "
            "nicht im Inhalt. document_date stammt aus der Extraktion und kann "
            "noch unbestätigt sein. Kein Volltext aus Gesundheitsbelegen. "
            "Für ausdrücklich gewünschte Falldetails: reimbursement_case."
        ),
        summary=plain(
            {
                "folder_id": folder.id,
                "folder_name": folder.name,
                "kind": folder.kind,
                "payer_name": folder.payer_name,
                "person_id": folder.insured_person_id,
                "total": len(matches),
                "offset": offset,
                "shown": len(page),
            }
        ),
        table=table_of(records(rows)),
        links=(
            links.reimbursement_folder(folder.id, folder.name),
            *(
                links.health_document(item.id, item.original_filename)
                for item in page
                if len(page) <= LINK_ROWS_MAX
            ),
        ),
    )


# ---------------------------------------------------------------- Definitionen

_ID_SCHEMA: Final = {"type": "string", "description": "Fall-ID (aus reimbursement_cases)"}

TOOLS: Final[tuple[ToolSpec, ...]] = (
    ToolSpec(
        name="reimbursements_overview",
        description=(
            "Erstattungen (PKV/Beihilfe) im Überblick: Kennzahlen des Rechnungsjahres, "
            "offene Fälle aller Jahre mit offenem Betrag, wie viele seit wann auf einen "
            "Bescheid warten, markierte Buchungen ohne Fall; Tabelle je Person (mit "
            "person_id). Euro. Argument year (Standard: aktuelles Jahr)."
        ),
        parameters=object_schema(
            {"year": {"type": "integer", "minimum": _YEAR_MIN, "maximum": _YEAR_MAX}}
        ),
        handler=_overview,
    ),
    ToolSpec(
        name="reimbursement_cases",
        description=(
            "Erstattungsfälle (je Fall eine Rechnung) mit Person, Leistungserbringer, "
            "Betrag, erwartet/genehmigt, eingegangen, offen, Kostenträgern und dem Stand "
            "von Zahlung, Einreichung (seit wann), Bescheid und Bankeingang. Argumente: "
            "status (open = nicht abgeschlossen), person_id, year (Rechnungsjahr), search."
        ),
        parameters=object_schema(
            {
                "status": {"type": "string", "enum": list(_STATUSES)},
                "person_id": {"type": "string"},
                "year": {"type": "integer", "minimum": _YEAR_MIN, "maximum": _YEAR_MAX},
                "search": {"type": "string"},
            }
        ),
        handler=_cases,
    ),
    ToolSpec(
        name="reimbursement_case",
        description=(
            "Ein Erstattungsfall im Detail mit der Erstattungskette: Rechnung ↔ Bescheid "
            "je Kostenträger (genehmigt, Selbstbehalt, nicht erstattungsfähig, ungeklärte "
            "Differenz, Fundstelle) ↔ zugeordnete Bankbuchungen, Summen und Belege (Titel, "
            "Typ, Datum). Argument id."
        ),
        parameters=object_schema({"id": _ID_SCHEMA}, required=("id",)),
        handler=_case,
    ),
    ToolSpec(
        name="reimbursement_folders",
        description=(
            "Private Belegordner, auf die der Nutzer Zugriff hat (manuell/intelligent), "
            "mit Person, Kostenträgerfilter und Anzahl der Dokumente. "
            "Optional: person_id, q (Ordnername), offset."
        ),
        parameters=object_schema(
            {
                "person_id": {"type": "string"},
                "q": {"type": "string"},
                "offset": {"type": "integer", "minimum": 0},
            }
        ),
        handler=_folders,
    ),
    ToolSpec(
        name="reimbursement_folder_documents",
        description=(
            "Freigegebene Belege ausschließlich aus einem privaten Ordner: "
            "Dateiname, Typ, Datum, Bearbeitungsstand, Fall-IDs; kein Volltext. "
            "folder_id aus reimbursement_folders; optional q (Dateiname), document_type, "
            "processing_status, offset."
        ),
        parameters=object_schema(
            {
                "folder_id": {"type": "string", "description": "ID des privaten Ordners"},
                "q": {"type": "string"},
                "document_type": {"type": "string", "enum": list(_DOCUMENT_TYPES)},
                "processing_status": {"type": "string", "enum": list(_DOCUMENT_STATUSES)},
                "offset": {"type": "integer", "minimum": 0},
            },
            required=("folder_id",),
        ),
        handler=_folder_documents,
    ),
)
