"""Vorschlagskarten: das Werkzeug suggest_action (docs/THEA.md, 4.3).

Thea aendert nichts (Leitplanke 2). suggest_action laeuft wie jedes Werkzeug
in read_only_session() mit den RLS-Rechten des Nutzers und prueft dort, ob
die genannten Objekte in diesem Haushalt existieren und die Aenderung
sinnvoll ist (nicht schon erledigt). Daraus entsteht eine Karte: Titel und
Erklaerung baut der Code aus der Datenbank (Namen maskiert, Betraege im
deutschen Format), `params` stehen genau so da, wie der Endpunkt sie
braucht. Den Endpunkt waehlt die Web-App anhand der Art aus einem eigenen
Register - das Modell bestimmt weder Pfad noch Koerper, und Text des Modells
steht nicht auf der Karte.

Arten und der Endpunkt, den die Web-App beim Uebernehmen ruft:

  set_category            PUT  /v1/transactions/{transaction_id}/category
  assign_contract         POST /v1/contracts/transactions/{transaction_id}/reassign
  allocate_reimbursement  POST /v1/reimbursements/cases/{case_id}/allocations
  link_document_case      POST /v1/reimbursements/documents/{document_id}/case
  link_document           POST /v1/documents/{document_id}/links
  add_document_to_collection  PUT /v1/documents/collections/{collection_id}/documents/{document_id}
  file_document           POST /v1/documents/review
  start_document_filing   POST /v1/documents/ai-filing/requests
  move_documents_to_collection  POST /v1/documents/organize/move

start_document_filing ist der Weg, auf dem Thea Akten-Strukturen anlegen und
einsortieren laesst: die KI-Ablage im Hintergrund waehlt Pfade und Titel,
nicht das Modell im Chat; jede Aenderung ist im Journal und
zuruecknehmbar. Die Karte nennt nur Zahlen und Namen aus der Datenbank.

Die Pruefungen spiegeln die des Endpunkts und nutzen, wo es sie gibt, seine
lesenden Varianten (resolve_category_id, build_reassign_preview,
preview_document_case). Alle Endpunkte verlangen Schreibrecht im Haushalt;
ohne das legt das Werkzeug keine Karte an.

Ist die Aenderung schon erledigt, antwortet das Werkzeug mit status ok und
einem Satz ("Schon erledigt: ...") - ohne Karte.
"""

from collections.abc import Awaitable, Callable
from datetime import date
from typing import Any, Final
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import Row, text

from app.assistant import links
from app.assistant.text import defuse
from app.assistant.tools.args import (
    bool_arg,
    check_keys,
    choice_arg,
    optional_int_arg,
    shown,
    uuid_arg,
    uuid_list_arg,
)
from app.assistant.tools.base import (
    ToolArgs,
    ToolContext,
    ToolLink,
    ToolProposal,
    ToolRejected,
    ToolReply,
    ToolSpec,
    mask_text,
)
from app.assistant.tools.documents import collection_path
from app.assistant.tools.reimbursements import LINK_ROWS_MAX
from app.schemas.household_document_ai import FILING_REQUEST_MAX_DOCUMENTS, DocumentFilingRequest
from app.schemas.household_document_collection import HouseholdDocumentCollection
from app.schemas.reimbursements import DocumentCaseLink, ReimbursementCase
from app.services import (
    ai_settings_service,
    category_service,
    contract_service,
    health_document_service,
    household_document_collection_service,
    household_document_filing_runs,
    household_document_filing_service,
    household_document_queries,
    reimbursement_decisions,
    reimbursement_service,
)

SET_CATEGORY: Final = "set_category"
ASSIGN_CONTRACT: Final = "assign_contract"
ALLOCATE_REIMBURSEMENT: Final = "allocate_reimbursement"
LINK_DOCUMENT_CASE: Final = "link_document_case"
LINK_DOCUMENT: Final = "link_document"
ADD_DOCUMENT_TO_COLLECTION: Final = "add_document_to_collection"
FILE_DOCUMENT: Final = "file_document"
START_DOCUMENT_FILING: Final = "start_document_filing"
MOVE_DOCUMENTS_TO_COLLECTION: Final = "move_documents_to_collection"

KINDS: Final[tuple[str, ...]] = (
    SET_CATEGORY,
    ASSIGN_CONTRACT,
    ALLOCATE_REIMBURSEMENT,
    LINK_DOCUMENT_CASE,
    LINK_DOCUMENT,
    ADD_DOCUMENT_TO_COLLECTION,
    FILE_DOCUMENT,
    START_DOCUMENT_FILING,
    MOVE_DOCUMENTS_TO_COLLECTION,
)

# Pflicht-IDs je Art (in dieser Reihenfolge geprueft) und optionale Felder.
_REQUIRED: Final[dict[str, tuple[str, ...]]] = {
    SET_CATEGORY: ("transaction_id", "category_id"),
    ASSIGN_CONTRACT: ("transaction_id", "contract_id"),
    ALLOCATE_REIMBURSEMENT: ("case_id", "transaction_id"),
    LINK_DOCUMENT_CASE: ("document_id", "case_id"),
    LINK_DOCUMENT: ("document_id", "entity_type", "entity_id"),
    ADD_DOCUMENT_TO_COLLECTION: ("collection_id", "document_id"),
    FILE_DOCUMENT: ("document_id",),
    # Genau eine Auswahl (document_ids, collection_id oder inbox) - prueft der Baustein.
    START_DOCUMENT_FILING: (),
    MOVE_DOCUMENTS_TO_COLLECTION: ("document_ids", "collection_id"),
}
_OPTIONAL: Final[dict[str, tuple[str, ...]]] = {
    LINK_DOCUMENT_CASE: ("item_index",),
    FILE_DOCUMENT: ("with_link", "with_collections"),
    START_DOCUMENT_FILING: ("document_ids", "collection_id", "include_subfolders", "inbox"),
    MOVE_DOCUMENTS_TO_COLLECTION: ("from_collection_id",),
}
_ARGS: Final = (
    "kind",
    "transaction_id",
    "category_id",
    "contract_id",
    "case_id",
    "document_id",
    "item_index",
    "entity_type",
    "entity_id",
    "collection_id",
    "with_link",
    "with_collections",
    "document_ids",
    "include_subfolders",
    "inbox",
    "from_collection_id",
)

# Ziele von link_document (Haushaltsdokument -> Fachobjekt) und ihr Name.
_LINK_TARGETS: Final[dict[str, str]] = {
    "contract": "Vertrag",
    "insurance_policy": "Police",
    "insurance_claim": "Schadenfall",
    "transaction": "Buchung",
    "dish": "Gericht",
    "funding_program_version": "Förderversion",
}
_HOUSEHOLD_DOCUMENT_TYPES: Final[dict[str, str]] = {
    "contract": "Vertrag",
    "price_change": "Preisanpassung",
    "policy": "Police",
    "invoice": "Rechnung",
    "receipt": "Quittung",
    "statement": "Auszug",
    "tax": "Steuerdokument",
    "payslip": "Gehaltsabrechnung",
    "utility_bill": "Nebenkostenabrechnung",
    "other": "Dokument",
}

# Wie DocumentCaseLink.item_index (schemas/reimbursements.py).
_ITEM_INDEX_MAX: Final = 199

_TX_SOURCE: Final = "query_analytics (Spalte transaction_id) oder transaction"
_CASE_SOURCE: Final = "die Erstattungswerkzeuge"

_DOCUMENT_TYPES: Final[dict[str, str]] = {
    "invoice": "Rechnung",
    "prescription": "Rezept",
    "submission_receipt": "Einreichungsbestätigung",
    "benefit_statement": "Leistungsabrechnung",
    "request_for_documents": "Nachforderung",
    "other": "Dokument",
    "unknown": "Dokument",
}

# Ablehnungen der lesenden Vorschau (health_document_service /
# reimbursement_decisions) - derselbe Grund, an dem Uebernehmen scheitern
# wuerde, als Satz fuer das Modell.
_DOCUMENT_REFUSALS: Final[dict[str, str]] = {
    "health_document_case_person_mismatch": (
        "Beleg und Fall gehören zu verschiedenen Personen."
    ),
    "statement_item_required": (
        "Der Beleg ist eine Sammelabrechnung; gib item_index (Position ab 0) an."
    ),
    "statement_item_not_found": (
        "item_index gibt es nur bei Sammelabrechnungen - lass es weg oder nimm eine "
        "vorhandene Position."
    ),
    "statement_approved_amount_missing": (
        "Die Leistungsabrechnung nennt keinen erstatteten Betrag."
    ),
    "statement_case_currency_mismatch": "Abrechnung und Fall haben verschiedene Währungen.",
    "statement_case_amount_mismatch": (
        "Der Rechnungsbetrag der Abrechnung passt nicht zum Fall."
    ),
    "statement_case_number_mismatch": (
        "Die Rechnungsnummer der Abrechnung passt nicht zum Fall."
    ),
    "statement_approved_exceeds_billed": (
        "Laut Abrechnung wäre mehr erstattet als in Rechnung gestellt."
    ),
    "statement_totals_exceed_invoice": (
        "Mit dieser Abrechnung wären die Erstattungen höher als die Rechnung."
    ),
}


# ---------------------------------------------------------------- Werte


def _eur(minor: int) -> str:
    """Betrag wie in der Antwort: 1.234,56 € (Ausgaben mit Minus)."""
    value = abs(int(minor))
    body = f"{value // 100:,}".replace(",", ".") + f",{value % 100:02d} €"
    return f"-{body}" if int(minor) < 0 else body


def _day(value: date | None) -> str:
    return value.strftime("%d.%m.%Y") if value is not None else "ohne Datum"


def _name(value: Any, fallback: str) -> str:
    text_value = mask_text(str(value or "").strip())
    return text_value or fallback


def _no_card(sentence: str) -> ToolReply:
    """Nichts vorzuschlagen, weil es schon so ist."""
    return ToolReply(text=f"Schon erledigt: {sentence} Keine Karte angelegt.")


# ---------------------------------------------------------------- Lesen


async def _require_editor(ctx: ToolContext) -> None:
    """Alle Endpunkte der Vorschlaege verlangen Schreibrecht im Haushalt
    (require_household_editor) - fuer Betrachter keine Karte, die beim
    Uebernehmen nur scheitern koennte."""
    can_edit = (await ctx.session.execute(text("select can_edit_household()"))).scalar()
    if not can_edit:
        raise ToolRejected(
            "Der Nutzer hat in diesem Haushalt nur Leserechte und kann Vorschläge nicht "
            "übernehmen. Beschreibe die mögliche Änderung im Text."
        )


async def _transaction(ctx: ToolContext, transaction_id: UUID) -> Row[Any]:
    row = (
        await ctx.session.execute(
            text(
                "select id, booked_date, amount_minor, currency, version, is_archived, "
                "coalesce(payee_label, payee_raw) as payee from transactions "
                "where id = :id and household_id = :household_id"
            ),
            {"id": str(transaction_id), "household_id": str(ctx.household_id)},
        )
    ).first()
    if row is None or row.is_archived:
        raise ToolRejected(
            f"Eine Buchung {transaction_id} gibt es in diesem Haushalt nicht (oder sie ist "
            f"gelöscht). Buchungs-IDs liefert {_TX_SOURCE}."
        )
    return row


def _tx_label(row: Row[Any]) -> str:
    payee = _name(row.payee, "Buchung")
    return f"„{payee}“ vom {_day(row.booked_date)} über {_eur(row.amount_minor)}"


def _tx_link(row: Row[Any]) -> ToolLink:
    return links.transaction(row.id, _name(row.payee, "Buchung"))


async def _case(ctx: ToolContext, case_id: UUID) -> ReimbursementCase:
    try:
        return await reimbursement_service.get_case(ctx.session, ctx.household_id, case_id)
    except HTTPException:
        raise ToolRejected(
            f"Einen Erstattungsfall {case_id} gibt es in diesem Haushalt nicht (oder der "
            f"Nutzer darf ihn nicht sehen). Fall-IDs liefern {_CASE_SOURCE}."
        ) from None


def _case_label(case: ReimbursementCase) -> str:
    return f"„{_name(case.provider_name, 'Erstattungsfall')}“ vom {_day(case.invoice_date)}"


async def _require_manage(ctx: ToolContext, person_id: UUID, person_name: str) -> None:
    """Gesundheitsdaten: Schreiben verlangt die Verwaltung der Person
    (health_can_manage_person) - Lesen allein reicht nicht."""
    allowed = (
        await ctx.session.execute(
            text("select health_can_manage_person(cast(:person_id as uuid))"),
            {"person_id": str(person_id)},
        )
    ).scalar()
    if not allowed:
        raise ToolRejected(
            f"Der Nutzer darf die Erstattungen von {_name(person_name, 'dieser Person')} nur "
            "ansehen, nicht ändern. Beschreibe die mögliche Zuordnung im Text."
        )


# ---------------------------------------------------------------- Arten


async def _set_category(ctx: ToolContext, args: ToolArgs) -> ToolProposal | ToolReply:
    transaction_id = uuid_arg(args, "transaction_id", source=_TX_SOURCE)
    category_id = uuid_arg(args, "category_id", source="categories")
    tx = await _transaction(ctx, transaction_id)
    splits = (
        await ctx.session.execute(
            text(
                "select s.category_id, c.name from transaction_splits s "
                "left join categories c on c.id = s.category_id "
                "where s.transaction_id = :id"
            ),
            {"id": str(transaction_id)},
        )
    ).all()
    if len(splits) != 1:
        raise ToolRejected(
            "Die Buchung ist auf mehrere Teilbeträge aufgeteilt; eine Kategorie für die ganze "
            "Buchung lässt sich nicht vorschlagen."
        )
    try:
        target = await category_service.resolve_category_id(
            ctx.session, ctx.household_id, category_id, allow_none=False
        )
    except HTTPException as exc:
        if exc.status_code == 404:
            raise ToolRejected(
                f"Eine Kategorie {category_id} gibt es in diesem Haushalt nicht. Gültige IDs "
                "liefert categories."
            ) from None
        raise ToolRejected(
            "Die Kategorie ist archiviert. Wähle eine aktive aus categories."
        ) from None
    assert target is not None
    name = _name(
        (
            await ctx.session.execute(
                text("select name from categories where id = :id"), {"id": str(target)}
            )
        ).scalar(),
        "Kategorie",
    )
    current = splits[0]
    if current.category_id is not None and UUID(str(current.category_id)) == target:
        return _no_card(f"Die Buchung {_tx_label(tx)} hat bereits die Kategorie „{name}“.")
    before = f"„{_name(current.name, 'Kategorie')}“" if current.category_id else "keine"
    return ToolProposal(
        kind=SET_CATEGORY,
        title=f"Kategorie „{name}“ für {_tx_label(tx)}",
        explanation=f"Kategorie bisher: {before}, danach: „{name}“.",
        params={
            "path": {"transaction_id": str(tx.id)},
            "body": {"category_id": str(target), "expected_version": int(tx.version)},
        },
        links=(_tx_link(tx),),
    )


async def _assign_contract(ctx: ToolContext, args: ToolArgs) -> ToolProposal | ToolReply:
    transaction_id = uuid_arg(args, "transaction_id", source=_TX_SOURCE)
    contract_id = uuid_arg(args, "contract_id", source="contracts")
    contract = await contract_service.load_contract(ctx.session, ctx.household_id, contract_id)
    if contract is None:
        raise ToolRejected(
            f"Einen Vertrag {contract_id} gibt es in diesem Haushalt nicht (oder er wurde in "
            "einen anderen zusammengeführt). Gültige IDs liefert contracts."
        )
    name = _name(contract.name, "Vertrag")
    if contract.status == "not_a_contract":
        raise ToolRejected(f"„{name}“ ist als „kein Vertrag“ markiert.")
    tx = await _transaction(ctx, transaction_id)
    preview = await contract_service.build_reassign_preview(
        ctx.session, ctx.household_id, transaction_id, contract_id
    )
    if preview.current_contract_id == contract_id:
        return _no_card(f"Die Buchung {_tx_label(tx)} gehört bereits zum Vertrag „{name}“.")
    income = contract.direction == "income"
    if (income and tx.amount_minor < 0) or (not income and tx.amount_minor > 0):
        raise ToolRejected(
            f"Die Buchung ist eine {'Ausgabe' if tx.amount_minor < 0 else 'Einnahme'}, der "
            f"Vertrag „{name}“ eine {'Einnahme' if income else 'Ausgabe'} - das passt nicht."
        )
    before = (
        f"Vertrag „{_name(preview.current_contract_name, 'Vertrag')}“ (wird gelöst)"
        if preview.current_contract_id is not None
        else "keinem Vertrag zugeordnet"
    )
    return ToolProposal(
        kind=ASSIGN_CONTRACT,
        title=f"Buchung {_tx_label(tx)} dem Vertrag „{name}“ zuordnen",
        explanation=(
            f"Bisher: {before}. Danach: Vertrag „{name}“ - fest, auch gegen die "
            "automatische Erkennung."
        ),
        params={
            "path": {"transaction_id": str(tx.id)},
            "body": {"target_contract_id": str(contract.id)},
        },
        links=(_tx_link(tx), links.contract(contract.id, name, income=income)),
    )


async def _allocate_reimbursement(
    ctx: ToolContext, args: ToolArgs
) -> ToolProposal | ToolReply:
    case_id = uuid_arg(args, "case_id", source=_CASE_SOURCE)
    transaction_id = uuid_arg(args, "transaction_id", source=_TX_SOURCE)
    case = await _case(ctx, case_id)
    await _require_manage(ctx, case.person_id, case.person_name)
    tx = await _transaction(ctx, transaction_id)
    if tx.amount_minor <= 0:
        raise ToolRejected(
            "Die Buchung ist keine Gutschrift. Einem Fall lässt sich hier nur ein "
            "Erstattungseingang (positiver Betrag) zuordnen."
        )
    if tx.currency != case.currency:
        raise ToolRejected("Buchung und Fall haben verschiedene Währungen.")
    allocations = (
        await ctx.session.execute(
            text(
                "select case_id, allocation_type, amount_minor from "
                "health_transaction_allocations where household_id = :household_id "
                "and transaction_id = :transaction_id"
            ),
            {"household_id": str(ctx.household_id), "transaction_id": str(transaction_id)},
        )
    ).all()
    label = _case_label(case)
    for row in allocations:
        if UUID(str(row.case_id)) == case.id and row.allocation_type == "reimbursement":
            return _no_card(
                f"Die Buchung {_tx_label(tx)} ist dem Fall {label} bereits mit "
                f"{_eur(row.amount_minor)} zugeordnet."
            )
    # Wie transaction_candidates: frei ist, was keiner Zuordnung gehoert.
    allocated = sum(int(row.amount_minor) for row in allocations)
    remaining = max(abs(int(tx.amount_minor)) - allocated, 0)
    if remaining <= 0:
        raise ToolRejected("Die Buchung ist schon vollständig anderen Fällen zugeordnet.")
    outstanding = int(case.outstanding_minor)
    if outstanding <= 0:
        raise ToolRejected(
            f"Im Fall {label} ist nichts mehr offen (erwartet {_eur(case.expected_minor)}, "
            f"erstattet {_eur(case.reimbursed_minor)})."
        )
    # Vorbelegung wie in der Web-App (BankReconciliationPanel): hoechstens
    # das Freie der Buchung und das Offene des Falls.
    amount = min(remaining, outstanding)
    person = _name(case.person_name, "Person")
    return ToolProposal(
        kind=ALLOCATE_REIMBURSEMENT,
        title=f"Erstattung {_tx_label(tx)} dem Fall {label} ({person}) zuordnen",
        explanation=(
            f"Zugeordnet werden {_eur(amount)}. Offen im Fall bisher: {_eur(outstanding)}; "
            f"frei auf der Buchung: {_eur(remaining)}."
        ),
        params={
            "path": {"case_id": str(case.id)},
            "body": {
                "transaction_id": str(tx.id),
                "allocation_type": "reimbursement",
                "amount_minor": amount,
            },
        },
        links=(
            links.reimbursement_case(case.id, _name(case.provider_name, "Erstattungsfall")),
            _tx_link(tx),
        ),
    )


async def _link_document_case(ctx: ToolContext, args: ToolArgs) -> ToolProposal | ToolReply:
    document_id = uuid_arg(args, "document_id", source=_CASE_SOURCE)
    case_id = uuid_arg(args, "case_id", source=_CASE_SOURCE)
    item_index = optional_int_arg(args, "item_index", minimum=0, maximum=_ITEM_INDEX_MAX)
    try:
        document = await health_document_service.get_document(
            ctx.session, ctx.household_id, document_id
        )
    except HTTPException:
        raise ToolRejected(
            f"Einen Beleg {document_id} gibt es in diesem Haushalt nicht (oder der Nutzer darf "
            f"ihn nicht sehen). Beleg-IDs liefern {_CASE_SOURCE}."
        ) from None
    case = await _case(ctx, case_id)
    await _require_manage(ctx, case.person_id, case.person_name)
    if document.insured_person_id != case.person_id:
        await _require_manage(ctx, document.insured_person_id, "der Person des Belegs")
    try:
        extraction = await health_document_service.latest_extraction(
            ctx.session, ctx.household_id, document_id
        )
    except HTTPException:
        raise ToolRejected(
            "Der Beleg ist noch nicht ausgelesen; zuordnen lässt er sich erst danach."
        ) from None
    effective = health_document_service._effective_data(extraction)
    try:
        data = reimbursement_decisions.decision_data(effective, item_index)
    except HTTPException as exc:
        items = len(effective.get("items") or [])
        if str(exc.detail) == "statement_item_required" and items:
            raise ToolRejected(
                f"Der Beleg ist eine Sammelabrechnung mit {items} Positionen; gib item_index "
                f"0 bis {items - 1} an."
            ) from None
        raise ToolRejected(_DOCUMENT_REFUSALS.get(str(exc.detail), str(exc.detail))) from None
    filename = _name(document.original_filename, "Beleg")
    label = _case_label(case)
    position = f", Position {item_index + 1}" if item_index is not None else ""
    # Wie link_document_to_case: die Position aus der Auslesung schlaegt die
    # angegebene.
    link_index = data.get("source_index") if data.get("source_index") is not None else item_index
    linked = (
        await ctx.session.execute(
            text(
                "select case_id from reimbursement_document_links "
                "where household_id = :household_id and document_id = :document_id "
                "and item_index = :item_index"
            ),
            {
                "household_id": str(ctx.household_id),
                "document_id": str(document_id),
                "item_index": link_index if link_index is not None else -1,
            },
        )
    ).first()
    linked_case = UUID(str(linked.case_id)) if linked is not None else None
    if linked_case == case.id or (
        linked_case is None and item_index is None and document.case_id == case.id
    ):
        return _no_card(f"Der Beleg „{filename}“{position} gehört bereits zum Fall {label}.")
    if linked_case is not None:
        raise ToolRejected(
            f"Der Beleg „{filename}“{position} ist schon einem anderen Fall zugeordnet; die "
            "Zuordnung muss erst dort gelöst werden."
        )
    statement = data.get("document_type") == "benefit_statement"
    if statement and extraction.confirmed_at is None:
        raise ToolRejected(
            "Die Leistungsabrechnung ist noch nicht bestätigt; erst nach der Bestätigung lässt "
            "sie sich einem Fall zuordnen."
        )
    if statement and not str(data.get("payer_name") or "").strip():
        raise ToolRejected(
            "Die Leistungsabrechnung nennt keinen Kostenträger; die Zuordnung braucht die "
            "Auswahl in der App."
        )
    body: dict[str, Any] = {
        "case_id": str(case.id),
        "apply_decision": True,
        "expected_case_version": int(case.version),
    }
    if item_index is not None:
        body["item_index"] = item_index
    try:
        preview = await health_document_service.preview_document_case(
            ctx.session, ctx.household_id, document_id, DocumentCaseLink(**body)
        )
    except HTTPException as exc:
        detail = str(exc.detail)
        raise ToolRejected(
            _DOCUMENT_REFUSALS.get(detail, f"Die Zuordnung würde abgelehnt ({detail}).")
        ) from None
    kind_name = _DOCUMENT_TYPES.get(str(data.get("document_type") or "unknown"), "Dokument")
    explanation = f"{kind_name}{position} zum Fall {label} ({_name(case.person_name, 'Person')})."
    if statement and preview.approved_minor is not None:
        explanation += (
            f" Laut Abrechnung erstattet: {_eur(preview.approved_minor)}; erwartet im Fall "
            f"danach {_eur(preview.expected_after_minor)} statt "
            f"{_eur(preview.expected_before_minor)}."
        )
    return ToolProposal(
        kind=LINK_DOCUMENT_CASE,
        title=f"Beleg „{filename}“{position} dem Fall {label} zuordnen",
        explanation=explanation,
        params={"path": {"document_id": str(document.id)}, "body": body},
        links=(
            links.health_document(document.id, filename),
            links.reimbursement_case(case.id, _name(case.provider_name, "Erstattungsfall")),
        ),
    )


async def _link_target(
    ctx: ToolContext, entity_type: str, entity_id: UUID
) -> tuple[str, ToolLink]:
    """Ziel einer Dokumentverknuepfung im Haushalt (unter RLS): Anzeigename
    und Verweis. Strenger als require_entity des Endpunkts: kein
    zusammengefuehrter/verneinter Vertrag, keine geloeschte Buchung."""
    if entity_type == "contract":
        contract = await contract_service.load_contract(ctx.session, ctx.household_id, entity_id)
        if contract is None:
            raise ToolRejected(
                f"Einen Vertrag {entity_id} gibt es in diesem Haushalt nicht (oder er wurde in "
                "einen anderen zusammengeführt). Gültige IDs liefert contracts."
            )
        name = _name(contract.name, "Vertrag")
        if contract.status == "not_a_contract":
            raise ToolRejected(f"„{name}“ ist als „kein Vertrag“ markiert.")
        return f"„{name}“", links.contract(
            contract.id, name, income=contract.direction == "income"
        )
    if entity_type == "transaction":
        tx = await _transaction(ctx, entity_id)
        return _tx_label(tx), _tx_link(tx)
    if entity_type == "dish":
        row = (
            await ctx.session.execute(
                text("select name from dishes where id = :id and household_id = :household_id"),
                {"id": str(entity_id), "household_id": str(ctx.household_id)},
            )
        ).first()
        if row is None:
            raise ToolRejected("Gericht nicht verfügbar. Gültige IDs liefert grocery_dishes.")
        name = _name(defuse(row.name), "Gericht")
        return f"„{name}“", links.dish(entity_id, name)
    if entity_type == "funding_program_version":
        funding = await household_document_queries.funding_version_link_target(
            ctx.session, ctx.household_id, entity_id
        )
        if funding is None:
            raise ToolRejected(
                "Förderversion nicht verfügbar. Gültige IDs liefert funding_program_versions."
            )
        version_label, program_id = funding
        name = _name(defuse(version_label), "Förderversion")
        return f"„{name}“", links.funding_program(program_id, name, version_id=entity_id)
    if entity_type == "insurance_policy":
        sql = (
            "select coalesce(label, insurer_name) as name from insurance_policies "
            "where id = :id and household_id = :household_id"
        )
    else:
        sql = (
            "select title as name from insurance_claims "
            "where id = :id and household_id = :household_id"
        )
    row = (
        await ctx.session.execute(
            text(sql), {"id": str(entity_id), "household_id": str(ctx.household_id)}
        )
    ).first()
    kind_name = _LINK_TARGETS[entity_type]
    if row is None:
        source = "insurance_policies" if entity_type == "insurance_policy" else "insurance_claims"
        raise ToolRejected(
            f"{'Eine' if entity_type == 'insurance_policy' else 'Einen'} {kind_name} {entity_id} "
            f"gibt es in diesem Haushalt nicht. Gültige IDs liefert {source}."
        )
    name = _name(row.name, kind_name)
    link = (
        links.insurance_policy(entity_id, name)
        if entity_type == "insurance_policy"
        else links.insurance_claim(entity_id, name)
    )
    return f"„{name}“", link


async def _link_document(ctx: ToolContext, args: ToolArgs) -> ToolProposal | ToolReply:
    document_id = uuid_arg(args, "document_id", source="documents_search")
    entity_type = choice_arg(args, "entity_type", tuple(_LINK_TARGETS))
    if entity_type is None:
        raise ToolRejected(f"'entity_type' fehlt. Erlaubt sind: {', '.join(_LINK_TARGETS)}.")
    entity_id = uuid_arg(args, "entity_id", source="dem Werkzeug des Objekts")
    try:
        document = await household_document_queries.get_document(
            ctx.session, ctx.household_id, document_id
        )
    except HTTPException:
        raise ToolRejected(
            f"Ein Dokument {document_id} gibt es in diesem Haushalt nicht. Dokument-IDs liefert "
            "documents_search."
        ) from None
    label, target_link = await _link_target(ctx, entity_type, entity_id)
    kind_name = _LINK_TARGETS[entity_type]
    title = _name(defuse(document.title), "Dokument")
    existing = await household_document_queries.list_links(
        ctx.session, ctx.household_id, document_id
    )
    if any(
        link.entity_type == entity_type and link.entity_id == entity_id for link in existing
    ):
        return _no_card(f"Das Dokument „{title}“ ist bereits mit {kind_name} {label} verknüpft.")
    doc_kind = _HOUSEHOLD_DOCUMENT_TYPES.get(document.doc_type or "other", "Dokument")
    dated = f" vom {_day(document.document_date)}" if document.document_date else ""
    others = [
        f"{_LINK_TARGETS.get(link.entity_type, 'Objekt')} „{_name(link.entity_label, '…')}“"
        for link in existing
    ]
    before = ", ".join(others) if others else "mit nichts"
    return ToolProposal(
        kind=LINK_DOCUMENT,
        title=f"Dokument „{title}“ mit {kind_name} {label} verknüpfen",
        explanation=(
            f"{doc_kind}{dated}. Bisher verknüpft: {before}. Danach erscheint es auch bei "
            f"{kind_name} {label}."
        ),
        params={
            "path": {"document_id": str(document.id)},
            "body": {"entity_type": entity_type, "entity_id": str(entity_id)},
        },
        links=(links.household_document(document.id, title), target_link),
    )


async def _add_document_to_collection(ctx: ToolContext, args: ToolArgs) -> ToolProposal | ToolReply:
    collection_id = uuid_arg(args, "collection_id", source="document_collections")
    document_id = uuid_arg(args, "document_id", source="documents_search")
    try:
        collection = await household_document_collection_service.get_collection(
            ctx.session, ctx.household_id, collection_id
        )
        document = await household_document_queries.get_document(
            ctx.session, ctx.household_id, document_id
        )
    except HTTPException as exc:
        if exc.status_code in (403, 404):
            raise ToolRejected(
                "Dokument oder Akte ist nicht verfügbar. Gültige IDs liefern "
                "documents_search und document_collections."
            ) from None
        raise
    if collection.kind != "manual":
        raise ToolRejected(
            "Die Akte ist intelligent (smart). Ihre Dokumente werden durch die "
            "gespeicherten Filter bestimmt; eine manuelle Ablage ist nicht möglich."
        )
    existing = await household_document_collection_service.list_collections(
        ctx.session, ctx.household_id, document_id=document_id
    )
    title = _name(defuse(document.title), "Dokument")
    name = collection_path(collection) or "Akte"
    if any(item.id == collection.id for item in existing):
        return _no_card(f'Das Dokument "{title}" liegt bereits in "{name}".')
    _require_same_scope(collection, [document.health_person_id], title)
    return ToolProposal(
        kind=ADD_DOCUMENT_TO_COLLECTION,
        title=f'Dokument "{title}" in "{name}" ablegen',
        explanation=(
            "Das Original und alle bisherigen Akten und Verknüpfungen bleiben erhalten. "
            f'Danach erscheint das Dokument zusätzlich in der Akte "{name}".'
        ),
        params={
            "path": {
                "collection_id": str(collection.id),
                "document_id": str(document.id),
            },
            "body": {},
        },
        links=(
            links.household_document(document.id, title),
            links.document_collection(collection.id, name),
        ),
    )


# Gruende der Ablagevorschlaege (household_document_filing_service), wie die
# Dokumentseite sie nennt (DocumentReviewPanel).
_FILING_LINK_REASONS: Final[dict[str, str]] = {
    "policy_number": "Policennummer stimmt überein",
    "provider": "Anbieter stimmt überein",
    "invoice_match": "Betrag, Zeitraum und Zahlungsempfänger stimmen überein",
}
_FILING_COLLECTION_REASONS: Final[dict[str, str]] = {
    "rule": "gemerkte Regel",
    "tag": "Tag",
    "title": "Titel",
    "text": "Volltext",
}


async def _file_document(ctx: ToolContext, args: ToolArgs) -> ToolProposal | ToolReply:
    """Dokument aus dem Posteingang ablegen - mit den Ablagevorschlaegen des
    Codes (suggest_filing, dieselben wie auf der Dokumentseite), nie mit
    Werten des Modells. Wie dort sind Titel und Tags vorausgewaehlt,
    Verknuepfung und Akten nur auf Wunsch (with_link, with_collections)."""
    document_id = uuid_arg(args, "document_id", source="documents_search (review_state inbox)")
    with_link = bool_arg(args, "with_link", default=False)
    with_collections = bool_arg(args, "with_collections", default=False)
    try:
        document = await household_document_queries.get_document(
            ctx.session, ctx.household_id, document_id
        )
    except HTTPException:
        raise ToolRejected(
            f"Ein Dokument {document_id} gibt es in diesem Haushalt nicht. Dokument-IDs liefert "
            "documents_search."
        ) from None
    title = _name(defuse(document.title), "Dokument")
    if document.filed_at is not None:
        return _no_card(f"Das Dokument „{title}“ liegt schon in der Ablage.")
    if document.status == "failed":
        raise ToolRejected(
            f"„{title}“ konnte nicht gelesen werden. Ob es trotzdem abgelegt wird, entscheidet "
            "der Nutzer auf der Dokumentseite („Trotz Fehler ablegen“)."
        )
    if document.status != "ready":
        raise ToolRejected(f"„{title}“ wird noch gelesen; ablegen geht erst danach.")

    found = await household_document_filing_service.suggest_filing(
        ctx.session, ctx.household_id, document_id
    )
    changes: dict[str, Any] = {"expected_updated_at": document.updated_at.isoformat()}
    taken: list[str] = []
    not_taken: list[str] = []
    notes: list[str] = []
    card_links: list[ToolLink] = [links.household_document(document.id, title)]
    if found.title:
        changes["title"] = found.title
        taken.append(f"neuer Titel „{_name(defuse(found.title), 'Dokument')}“")
    if found.tags:
        changes["add_tags"] = list(found.tags)
        names = ", ".join(f"„{_name(defuse(tag), 'Tag')}“" for tag in found.tags)
        taken.append(f"{'Tag' if len(found.tags) == 1 else 'Tags'} {names}")
    # Ziel noch einmal wie bei link_document pruefen (Name und Verweis);
    # faellt es dabei durch, gibt es keine Verknuepfung auf der Karte.
    target = None
    if found.link is not None:
        try:
            label, target_link = await _link_target(
                ctx, found.link.entity_type, found.link.entity_id
            )
            target = (found.link, label, target_link)
        except ToolRejected:
            target = None
    if target is not None:
        suggestion, label, target_link = target
        phrase = (
            f"{_LINK_TARGETS[suggestion.entity_type]} {label} "
            f"({_FILING_LINK_REASONS[suggestion.reason]})"
        )
        if with_link:
            changes["link"] = {
                "entity_type": suggestion.entity_type,
                "entity_id": str(suggestion.entity_id),
            }
            taken.append(f"verknüpft mit {phrase}")
            card_links.append(target_link)
        else:
            not_taken.append(f"Verknüpfung mit {phrase}")
    elif with_link:
        notes.append("Eine passende Verknüpfung schlägt die App für dieses Dokument nicht vor.")
    collection_ids: list[str] = []
    for item in found.collections:
        name = _name(defuse(item.collection_name), "Akte")
        phrase = f"Akte „{name}“ ({_FILING_COLLECTION_REASONS[item.reason]})"
        if with_collections:
            collection_ids.append(str(item.collection_id))
            taken.append(f"in {phrase}")
            card_links.append(links.document_collection(item.collection_id, name))
        else:
            not_taken.append(phrase)
    if collection_ids:
        changes["collection_ids"] = collection_ids
    elif with_collections:
        notes.append("Eine passende Akte schlägt die App für dieses Dokument nicht vor.")

    doc_kind = _HOUSEHOLD_DOCUMENT_TYPES.get(document.doc_type or "other", "Dokument")
    dated = f" vom {_day(document.document_date)}" if document.document_date else ""
    sentences = [f"{doc_kind}{dated}: vom Posteingang in die Ablage."]
    if taken:
        sentences.append(f"Dabei: {'; '.join(taken)}.")
    else:
        sentences.append("Titel, Tags, Verknüpfungen und Akten bleiben, wie sie sind.")
    if not_taken:
        sentences.append(f"Nicht enthalten, auf der Dokumentseite wählbar: {'; '.join(not_taken)}.")
    sentences.extend(notes)
    return ToolProposal(
        kind=FILE_DOCUMENT,
        title=f"Dokument „{title}“ ablegen",
        explanation=" ".join(sentences),
        # Immer mit changes: der Stand beim Vorschlag (expected_updated_at)
        # schuetzt vor dem Ablegen eines inzwischen geaenderten Dokuments.
        params={
            "body": {
                "document_ids": [str(document.id)],
                "state": "filed",
                "changes": changes,
            }
        },
        links=links.dedupe(card_links),
    )


def _require_same_scope(
    collection: HouseholdDocumentCollection, person_ids: list[UUID | None], title: str
) -> None:
    """Eine private Akte nimmt nur Belege ihrer Person auf (Trigger
    household_document_members_scope_check) - sonst scheitert Uebernehmen."""
    if collection.health_person_id is None:
        return
    if any(person_id != collection.health_person_id for person_id in person_ids):
        raise ToolRejected(
            f"„{title}“ gehört nicht zur Person der privaten Akte. Eine private Akte nimmt "
            "nur Belege dieser Person auf; die Person ordnet der Nutzer auf der "
            "Dokumentseite zu."
        )


async def _collection_or_reject(
    ctx: ToolContext, collection_id: UUID
) -> HouseholdDocumentCollection:
    try:
        return await household_document_collection_service.get_collection(
            ctx.session, ctx.household_id, collection_id
        )
    except HTTPException as exc:
        if exc.status_code in (403, 404):
            raise ToolRejected(
                f"Eine Akte {collection_id} ist nicht verfügbar. Gültige IDs liefert "
                "document_collections."
            ) from None
        raise


def _documents_word(count: int) -> str:
    return "1 Dokument" if count == 1 else f"{count} Dokumente"


async def _document_rows(ctx: ToolContext, document_ids: list[UUID]) -> list[Row[Any]]:
    """Die genannten Dokumente, die der Nutzer verwalten darf (RLS und
    household_document_visible wie beim Endpunkt), in der Reihenfolge der Anfrage."""
    rows = (
        await ctx.session.execute(
            text(
                "select d.id, d.title, d.health_person_id from household_documents d "
                "where d.household_id = :household_id and d.id = any(cast(:ids as uuid[])) "
                "and household_document_visible(d.id, true)"
            ),
            {"household_id": str(ctx.household_id), "ids": [str(item) for item in document_ids]},
        )
    ).all()
    by_id = {UUID(str(row.id)): row for row in rows}
    return [by_id[item] for item in document_ids if item in by_id]


async def _start_document_filing(ctx: ToolContext, args: ToolArgs) -> ToolProposal | ToolReply:
    """KI-Ablage fuer eine Auswahl anstossen: Titel, Tags, Typ, Datum, Akten
    (auch neue Unterakten) setzt danach der Hintergrund-Task, rücknehmbar."""
    document_ids = uuid_list_arg(
        args, "document_ids", source="documents_search", maximum=FILING_REQUEST_MAX_DOCUMENTS
    )
    collection_id = (
        uuid_arg(args, "collection_id", source="document_collections")
        if args.get("collection_id") is not None
        else None
    )
    inbox = bool_arg(args, "inbox", default=False)
    include_subfolders = bool_arg(args, "include_subfolders", default=True)
    if sum((bool(document_ids), collection_id is not None, inbox)) != 1:
        raise ToolRejected(
            "Genau eine Auswahl angeben: document_ids (aus documents_search), collection_id "
            "(Akte aus document_collections, optional include_subfolders) oder inbox=true "
            "(Posteingang)."
        )
    if args.get("include_subfolders") is not None and collection_id is None:
        raise ToolRejected("include_subfolders gibt es nur zusammen mit collection_id.")
    settings = await ai_settings_service.resolve(ctx.session, ctx.household_id)
    if not settings.is_enabled:
        raise ToolRejected(
            "Die KI ist in diesem Haushalt ausgeschaltet; die KI-Ablage läuft erst, wenn "
            "sie in den Einstellungen (KI) eingeschaltet ist. Sag das dem Nutzer."
        )
    card_links: list[ToolLink] = []
    if document_ids:
        rows = await _document_rows(ctx, document_ids)
        if not rows:
            raise ToolRejected(
                "Keines der genannten Dokumente ist verfügbar oder verwaltbar. Gültige IDs "
                "liefert documents_search."
            )
        document_ids = [UUID(str(row.id)) for row in rows]
        if len(rows) == 1:
            subject = f"„{_name(defuse(rows[0].title), 'Dokument')}“"
        else:
            subject = _documents_word(len(rows))
        if len(rows) <= LINK_ROWS_MAX:
            card_links.extend(
                links.household_document(row.id, _name(defuse(row.title), "Dokument"))
                for row in rows
            )
        payload = DocumentFilingRequest(document_ids=document_ids)
    elif collection_id is not None:
        collection = await _collection_or_reject(ctx, collection_id)
        name = collection_path(collection) or "Akte"
        subject = f"Akte „{name}“" + (" samt Unterakten" if include_subfolders else "")
        card_links.append(links.document_collection(collection.id, name))
        payload = DocumentFilingRequest(
            collection_id=collection_id, include_subfolders=include_subfolders
        )
    else:
        subject = "den Posteingang"
        card_links.append(links.documents_home("Posteingang"))
        payload = DocumentFilingRequest(inbox=True)

    counted = await household_document_filing_runs.count_requestable(
        ctx.session, ctx.household_id, payload
    )
    if counted.documents == 0:
        return ToolReply(
            text=(
                f"Für {subject} gibt es nichts, was die KI-Ablage jetzt bearbeiten kann "
                "(fertig gelesen, kein Duplikat, Person entschieden, verwaltbar). Keine "
                "Karte angelegt."
            )
        )
    sentences = [
        f"Die KI-Ablage liest {_documents_word(counted.documents)} im Hintergrund, setzt "
        "Titel, Tags, Typ und Datum, sortiert in passende Akten ein und legt bei Bedarf neue "
        "(Unter-)Akten an.",
        "Von Hand gesetzte Werte und eigene Ablagen bleiben. Jede Änderung lässt sich pro "
        "Dokument oder für den ganzen Lauf zurücknehmen.",
    ]
    if counted.health_documents:
        sentences.append(
            f"Darunter {counted.health_documents} Gesundheitsbeleg"
            f"{'' if counted.health_documents == 1 else 'e'}; die KI liest auch deren Text, "
            "neue Akten dafür sind privat."
        )
    if counted.documents > FILING_REQUEST_MAX_DOCUMENTS:
        sentences.append(
            f"Ein Lauf nimmt höchstens {FILING_REQUEST_MAX_DOCUMENTS} Dokumente; den Rest "
            "erfasst eine weitere Anfrage."
        )
    body = payload.model_dump(mode="json", exclude_defaults=True)
    if collection_id is not None:
        body["include_subfolders"] = include_subfolders
    return ToolProposal(
        kind=START_DOCUMENT_FILING,
        title=f"KI-Ablage für {subject} starten",
        explanation=" ".join(sentences),
        params={"path": {}, "body": body},
        links=links.dedupe(card_links) or (links.documents_home(),),
    )


async def _move_documents_to_collection(
    ctx: ToolContext, args: ToolArgs
) -> ToolProposal | ToolReply:
    """Dokumente in eine vorhandene manuelle Akte legen, optional aus einer
    anderen heraus (verschieben). Nur IDs - neue Akten legt die KI-Ablage an."""
    document_ids = uuid_list_arg(
        args, "document_ids", source="documents_search", maximum=FILING_REQUEST_MAX_DOCUMENTS
    )
    if not document_ids:
        raise ToolRejected("'document_ids' fehlt. Gültige IDs liefert documents_search.")
    target = await _collection_or_reject(
        ctx, uuid_arg(args, "collection_id", source="document_collections")
    )
    if target.kind != "manual":
        raise ToolRejected(
            "Die Zielakte ist intelligent (smart). Ihre Dokumente bestimmen die gespeicherten "
            "Filter; nimm eine manuelle Akte."
        )
    source = None
    if args.get("from_collection_id") is not None:
        source = await _collection_or_reject(
            ctx, uuid_arg(args, "from_collection_id", source="document_collections")
        )
        if source.kind != "manual":
            raise ToolRejected(
                "Aus einer intelligenten Akte lässt sich nichts herausnehmen; lass "
                "from_collection_id weg."
            )
        if source.id == target.id:
            source = None
    rows = await _document_rows(ctx, document_ids)
    if not rows:
        raise ToolRejected(
            "Keines der genannten Dokumente ist verfügbar oder verwaltbar. Gültige IDs "
            "liefert documents_search."
        )
    target_name = collection_path(target) or "Akte"
    foreign = [
        row
        for row in rows
        if target.health_person_id is not None and row.health_person_id != target.health_person_id
    ]
    candidates = [row for row in rows if row not in foreign]
    if not candidates:
        _require_same_scope(
            target, [row.health_person_id for row in rows], _name(defuse(rows[0].title), "Dokument")
        )
    memberships = {
        (str(row.collection_id), str(row.document_id))
        for row in (
            await ctx.session.execute(
                text(
                    "select m.collection_id, m.document_id "
                    "from household_document_collection_members m "
                    "where m.household_id = :household_id "
                    "and m.collection_id = any(cast(:collections as uuid[])) "
                    "and m.document_id = any(cast(:ids as uuid[]))"
                ),
                {
                    "household_id": str(ctx.household_id),
                    "collections": [str(target.id), *([str(source.id)] if source else [])],
                    "ids": [str(row.id) for row in candidates],
                },
            )
        ).all()
    }

    def done(row: Row[Any]) -> bool:
        in_target = (str(target.id), str(row.id)) in memberships
        in_source = source is not None and (str(source.id), str(row.id)) in memberships
        return in_target and not in_source

    movable = [row for row in candidates if not done(row)]
    already = len(candidates) - len(movable)
    if not movable:
        if len(candidates) == 1:
            title = _name(defuse(candidates[0].title), "Dokument")
            return _no_card(f"„{title}“ liegt bereits in „{target_name}“.")
        return _no_card(f"Die {len(candidates)} Dokumente liegen bereits in „{target_name}“.")
    verb = "verschieben" if source is not None else "ablegen"
    if len(movable) == 1:
        subject = f"Dokument „{_name(defuse(movable[0].title), 'Dokument')}“"
    else:
        subject = _documents_word(len(movable))
    sentences = [f"Danach liegt {'es' if len(movable) == 1 else 'jedes'} in „{target_name}“"]
    if source is not None:
        source_name = collection_path(source) or "Akte"
        sentences[0] += f" und nicht mehr in „{source_name}“."
    else:
        sentences[0] += "; weitere Akten bleiben."
    sentences.append(
        "Dokumente aus dem Posteingang gelten danach als abgelegt. Verknüpfungen bleiben."
    )
    if already:
        sentences.append(f"Schon dort: {_documents_word(already)}.")
    if foreign:
        sentences.append(
            f"Nicht dabei: {_documents_word(len(foreign))} einer anderen Person - die private "
            "Akte nimmt nur Belege ihrer Person auf."
        )
    missing = len(document_ids) - len(rows)
    if missing:
        sentences.append(f"Nicht verfügbar oder nicht verwaltbar: {_documents_word(missing)}.")
    body: dict[str, Any] = {
        "document_ids": [str(row.id) for row in movable],
        "collection_id": str(target.id),
    }
    if source is not None:
        body["from_collection_id"] = str(source.id)
    card_links: list[ToolLink] = [links.document_collection(target.id, target_name)]
    if len(movable) <= LINK_ROWS_MAX:
        card_links.extend(
            links.household_document(row.id, _name(defuse(row.title), "Dokument"))
            for row in movable
        )
    return ToolProposal(
        kind=MOVE_DOCUMENTS_TO_COLLECTION,
        title=f"{subject} in „{target_name}“ {verb}",
        explanation=" ".join(sentences),
        params={"path": {}, "body": body},
        links=links.dedupe(card_links),
    )


_BUILDERS: Final[
    dict[str, Callable[[ToolContext, ToolArgs], Awaitable[ToolProposal | ToolReply]]]
] = {
    SET_CATEGORY: _set_category,
    ASSIGN_CONTRACT: _assign_contract,
    ALLOCATE_REIMBURSEMENT: _allocate_reimbursement,
    LINK_DOCUMENT_CASE: _link_document_case,
    LINK_DOCUMENT: _link_document,
    ADD_DOCUMENT_TO_COLLECTION: _add_document_to_collection,
    FILE_DOCUMENT: _file_document,
    START_DOCUMENT_FILING: _start_document_filing,
    MOVE_DOCUMENTS_TO_COLLECTION: _move_documents_to_collection,
}


def _needed(kind: str) -> str:
    fields = [*_REQUIRED[kind], *(f"{name} (optional)" for name in _OPTIONAL.get(kind, ()))]
    return ", ".join(fields)


async def _suggest_action(ctx: ToolContext, args: ToolArgs) -> ToolReply:
    check_keys(args, _ARGS)
    kind = choice_arg(args, "kind", KINDS)
    if kind is None:
        raise ToolRejected(f"'kind' fehlt. Erlaubt sind: {', '.join(KINDS)}.")
    allowed = {"kind", *_REQUIRED[kind], *_OPTIONAL.get(kind, ())}
    foreign = sorted(
        name for name, value in args.items() if name not in allowed and value is not None
    )
    if foreign:
        raise ToolRejected(
            f"{', '.join(foreign)} passt nicht zu kind {shown(kind)}. Nötig: {_needed(kind)}."
        )
    await _require_editor(ctx)
    built = await _BUILDERS[kind](ctx, args)
    if isinstance(built, ToolReply):
        return built
    return ToolReply(proposal=built)


TOOLS: Final[tuple[ToolSpec, ...]] = (
    ToolSpec(
        name="suggest_action",
        description=(
            "Änderungsvorschlag als Karte; der Nutzer übernimmt oder verwirft ihn. kind mit "
            "IDs: set_category (transaction_id, category_id), assign_contract (transaction_id, "
            "contract_id), allocate_reimbursement (case_id, transaction_id des "
            "Erstattungseingangs), link_document_case (document_id, case_id, item_index nur "
            "bei Sammelabrechnung), link_document (document_id aus documents_search, "
            "entity_type, entity_id; dish aus grocery_dishes, funding_program_version aus "
            "funding_program_versions: ID der Version, nicht des Programms), "
            "add_document_to_collection (collection_id aus "
            "document_collections, document_id aus documents_search; nur manual), "
            "file_document (document_id aus documents_search review_state=inbox: ablegen mit "
            "den Ablagevorschlägen der App; with_link/with_collections nur auf Wunsch), "
            "start_document_filing (KI-Ablage: genau eins von document_ids, collection_id "
            "mit include_subfolders oder inbox=true; benennt um, vergibt Tags, sortiert ein "
            "und legt bei Bedarf neue Akten an - so entstehen Ordnerstrukturen), "
            "move_documents_to_collection (document_ids, collection_id einer manuellen Akte, "
            "optional from_collection_id zum Verschieben)."
        ),
        parameters={
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": list(KINDS)},
                "transaction_id": {"type": "string"},
                "category_id": {"type": "string"},
                "contract_id": {"type": "string"},
                "case_id": {"type": "string"},
                "document_id": {"type": "string"},
                "item_index": {"type": "integer", "minimum": 0},
                "entity_type": {"type": "string", "enum": list(_LINK_TARGETS)},
                "entity_id": {"type": "string"},
                "collection_id": {"type": "string"},
                "with_link": {"type": "boolean"},
                "with_collections": {"type": "boolean"},
                "document_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "maxItems": FILING_REQUEST_MAX_DOCUMENTS,
                },
                "include_subfolders": {"type": "boolean"},
                "inbox": {"type": "boolean"},
                "from_collection_id": {"type": "string"},
            },
            "required": ["kind"],
        },
        handler=_suggest_action,
    ),
)
