"""Automatische Erstattungskette: Einreichung -> Vorgaenge -> Leistungsabrechnung -> Konto.

Ein Lauf betrachtet alle bestaetigten Einreichungen und Leistungsabrechnungen
eines Haushalts auf einmal. Darum haengt das Ergebnis nicht von der Reihenfolge
ab, in der die Belege hochgeladen wurden:

1. Jeder Beleg einer Einreichung wird ein Vorgang ("eingereicht"). Passt er
   genau zu einer einzeln hochgeladenen Rechnung, haengt er sich an deren
   Vorgang.
2. Jede Position einer Leistungsabrechnung sucht ihren Vorgang: gleicher
   Rechnungsbetrag, vertraegliche Belegart, Abrechnung kurz nach dem Eingang.
   Sicher ist ein Paar, das in jeder bestmoeglichen Zuordnung vorkommt (siehe
   assign); sind nur gleichwertige Belege vertauschbar, geht es der Reihe
   nach. Dann wird der Bescheid angewendet. Gibt es Kandidaten, aber keinen
   sicheren, entscheidet der Mensch (Vorschlaege, beim Lesen berechnet).
   Kommt dem Betrag nach kein Beleg in Frage, entsteht der Vorgang aus der
   Abrechnung; kommt die Einreichung spaeter, zieht die Position zu ihrem
   Beleg um.
3. Eine Gutschrift mit genau dem Auszahlungsbetrag kurz nach der Abrechnung
   wird den Vorgaengen der Abrechnung zugeordnet, aufgeteilt nach Bescheid.

Jeder automatische Schritt traegt seine Herkunft an der Zeile, die die
Wahrheit haelt (Vorgang: origin_*, auto_managed; Verknuepfung: source,
evidence; Bankzuordnung: source='rule', evidence) und laesst sich
zuruecknehmen. Zurueckgenommenes steht in reimbursement_match_rejections und
kommt im naechsten Lauf nicht wieder.

Der Lauf ruft keine KI auf. Er laeuft im Worker (ohne RLS, deshalb ist jede
Abfrage ausdruecklich auf den Haushalt begrenzt), nie im API-Request: dort
saehe er unter RLS nur die Personen dessen, der klickt.
"""

from __future__ import annotations

import logging
import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.reimbursements import (
    ReimbursementCase,
    ReimbursementCaseCreate,
    ReimbursementCaseUpdate,
    TransactionAllocationCreate,
)
from app.services import reimbursement_decisions, reimbursement_service

logger = logging.getLogger(__name__)

# Gemessen am Bestand folgt die Abrechnung dem Eingang meist nach 4 Tagen,
# selten nach gut 5 Wochen.
RECEIPT_WINDOW_DAYS = 45
# Eine einzeln hochgeladene Rechnung kann laenger liegen, bevor sie eingereicht wird.
INVOICE_WINDOW_DAYS = 180
# Die Gutschrift folgt der Abrechnung nach wenigen Bankarbeitstagen.
BANK_WINDOW_DAYS = 10
FALLBACK_PAYER = "Krankenversicherung"

KIND_LABELS = {
    "pharmacy": "Apotheke", "doctor": "Arzt", "dentist": "Zahnarzt",
    "hospital": "Krankenhaus", "therapy": "Heilmittel", "aid": "Hilfsmittel",
    "vision": "Sehhilfe", "other": "Beleg",
}


@dataclass
class Position:
    """Eine Position: ein Beleg einer Einreichung oder eine Zeile einer Abrechnung."""

    document_id: UUID
    person_id: UUID
    document_type: str
    item_index: int  # stabile Positionsnummer (source_index), -1 = ganzes Dokument
    list_index: int | None  # Stelle in items, None = flaches Dokument
    day: date  # Eingang der Einreichung bzw. Datum der Abrechnung
    reference: str | None  # Einreichungs- bzw. Abrechnungsnummer
    kind: str | None
    patient: str | None
    billed: int | None
    approved: int | None
    currency: str
    document_data: dict[str, Any]
    item: dict[str, Any]
    case_id: UUID | None = None
    link_source: str | None = None

    @property
    def key(self) -> tuple[UUID, int]:
        return (self.document_id, self.item_index)

    @property
    def link_index(self) -> int | None:
        return None if self.item_index < 0 else self.item_index


@dataclass
class CaseInfo:
    id: UUID
    person_id: UUID
    person_name: str
    billed: int
    billed_source: str
    invoice_date: date
    currency: str
    decision_status: str
    origin_kind: str | None
    origin_document_id: UUID | None
    origin_item_index: int | None
    auto_managed: bool
    patient_name: str | None
    decided: bool
    user_links: int
    manual_allocations: int
    reimbursement_allocations: int
    reviewed: bool = False
    receipt_keys: set[tuple[UUID, int]] = field(default_factory=set)
    statement_keys: set[tuple[UUID, int]] = field(default_factory=set)

    @property
    def origin_key(self) -> tuple[UUID, int] | None:
        if self.origin_document_id is None:
            return None
        # Position 0 ist die erste Position, nicht "ganzes Dokument" (-1).
        index = -1 if self.origin_item_index is None else int(self.origin_item_index)
        return (self.origin_document_id, index)

    @property
    def removable(self) -> bool:
        """Darf die Kette diesen Vorgang zuruecknehmen? Nur ihren eigenen, unveraenderten.

        Abgehakt in der Pruefmatrix heisst: ein Mensch hat ihn geprueft.
        """
        return (
            self.auto_managed and self.user_links == 0 and self.manual_allocations == 0
            and not self.reviewed
        )

    @property
    def billed_known(self) -> bool:
        return self.billed_source != "unknown" and self.billed > 0

    @property
    def is_open(self) -> bool:
        """Wartet auf einen Bescheid."""
        return not self.decided and self.decision_status in {"none", "processing"}


@dataclass
class ChainState:
    household_id: UUID
    positions: list[Position]
    cases: dict[UUID, CaseInfo]
    persons: dict[UUID, dict[str, Any]]
    payers: list[tuple[UUID, str]]
    rejections: set[tuple[str, UUID, int, UUID | None]]
    index: dict[tuple[UUID, int], Position] = field(default_factory=dict)

    def rejected(self, kind: str, key: tuple[UUID, int], target: UUID | None = None) -> bool:
        return (kind, key[0], key[1], target) in self.rejections

    def position(self, key: tuple[UUID, int]) -> Position | None:
        if len(self.index) != len(self.positions):
            self.index = {position.key: position for position in self.positions}
        return self.index.get(key)


@dataclass
class ChainResult:
    receipt_cases: int = 0
    receipt_links: int = 0
    decisions: int = 0
    statement_cases: int = 0
    bank_allocations: int = 0
    patients: int = 0
    failures: int = 0

    def as_dict(self) -> dict[str, int]:
        return dict(self.__dict__)


def _day(value: Any) -> date | None:
    if isinstance(value, date):
        return value
    try:
        return date.fromisoformat(str(value)[:10]) if value else None  # fest: ISO-Datum
    except ValueError:
        return None


def _amount(value: Any) -> int | None:
    return int(value) if isinstance(value, int | float) and not isinstance(value, bool) else None


def _positions_of(row: Any) -> list[Position]:
    data: dict[str, Any] = row.data
    created = row.created_at.date() if isinstance(row.created_at, datetime) else date.today()
    currency = str(data.get("currency") or "EUR").upper()
    items = [item for item in (data.get("items") or []) if isinstance(item, dict)]
    base: dict[str, Any] = {
        "document_id": UUID(str(row.id)), "person_id": UUID(str(row.insured_person_id)),
        "document_type": str(data.get("document_type")), "currency": currency,
        "document_data": data}
    if data.get("document_type") == "submission_receipt":
        day = _day(data.get("submission_date")) or created
        reference = data.get("external_reference")
        if not items:
            return [Position(**base, item_index=-1, list_index=None, day=day,
                             reference=reference, kind=data.get("receipt_kind"),
                             patient=data.get("person_name"), billed=None, approved=None,
                             item={})]
        return [
            Position(**base, item_index=int(item["source_index"])
                     if isinstance(item.get("source_index"), int) else index,
                     list_index=index, day=day, reference=reference,
                     kind=item.get("receipt_kind"), patient=item.get("person_name"),
                     billed=_amount(item.get("billed_minor")), approved=None, item=item)
            for index, item in enumerate(items)
        ]
    day = _day(data.get("statement_date")) or _day(data.get("invoice_date")) or created
    reference = data.get("statement_number")
    if not items:
        return [Position(**base, item_index=-1, list_index=None, day=day, reference=reference,
                         kind=data.get("receipt_kind"), patient=data.get("person_name"),
                         billed=_amount(data.get("billed_minor")),
                         approved=reimbursement_decisions.approved_amount(data), item=data)]
    result = []
    for index, item in enumerate(items):
        merged = reimbursement_decisions.decision_data(data, index)
        billed = _amount(item.get("billed_minor"))
        if billed is None and len(items) == 1:
            # Eine einzige Position ohne eigenen Betrag: der Rechnungsbetrag der
            # Abrechnung ist ihrer (Bescheidbetraege erbt sie weiterhin nicht).
            billed = _amount(data.get("billed_minor"))
        result.append(Position(
            **base, item_index=int(item["source_index"])
            if isinstance(item.get("source_index"), int) else index,
            list_index=index, day=day, reference=reference,
            kind=item.get("receipt_kind") or data.get("receipt_kind"),
            patient=item.get("person_name") or data.get("person_name"),
            billed=billed,
            approved=reimbursement_decisions.approved_amount(merged), item=item,
        ))
    return result


def _signature(positions: list[Position]) -> tuple[Any, ...]:
    return tuple(sorted((p.billed or 0, p.approved or 0, p.item_index) for p in positions))


def _without_copies(positions: list[Position]) -> list[Position]:
    """Dieselbe Leistungsabrechnung zweimal hochgeladen zaehlt einmal.

    Gleiche Nummer, gleiche Person und dieselben Positionen: die Kopie bleibt
    aussen vor, sonst stritten zwei gleiche Positionen um einen Vorgang und
    keine wuerde angewendet. Behalten wird die, an der schon etwas haengt,
    sonst die zuerst hochgeladene.
    """
    by_document: dict[UUID, list[Position]] = {}
    for position in positions:
        if position.document_type == "benefit_statement" and position.reference:
            by_document.setdefault(position.document_id, []).append(position)
    groups: dict[tuple[Any, ...], list[UUID]] = {}
    for document_id, items in by_document.items():
        key = (items[0].person_id, str(items[0].reference).strip(), _signature(items))
        groups.setdefault(key, []).append(document_id)
    dropped: set[UUID] = set()
    for documents in groups.values():
        if len(documents) < 2:
            continue
        keep = next((document_id for document_id in documents
                     if any(p.case_id for p in by_document[document_id])), documents[0])
        dropped.update(document_id for document_id in documents if document_id != keep
                       and not any(p.case_id for p in by_document[document_id]))
    return [position for position in positions if position.document_id not in dropped]


async def load_state(session: AsyncSession, household_id: UUID) -> ChainState:
    params = {"household_id": str(household_id)}
    documents = (await session.execute(text(
        "select d.id, d.insured_person_id, d.created_at, d.case_id, e.data "
        "from reimbursement_documents d "
        "join lateral (select x.confirmed_data as data from document_extractions x "
        "  where x.document_id = d.id and x.household_id = d.household_id "
        "  and x.confirmed_at is not null order by x.created_at desc limit 1) e on true "
        "where d.household_id = :household_id and d.processing_status = 'confirmed' "
        "and d.document_type in ('submission_receipt', 'benefit_statement') "
        "and jsonb_typeof(e.data) = 'object' order by d.created_at, d.id"
    ), params)).all()
    positions: list[Position] = []
    legacy_links: dict[UUID, UUID] = {}
    for row in documents:
        positions.extend(_positions_of(row))
        if row.case_id is not None:
            legacy_links[UUID(str(row.id))] = UUID(str(row.case_id))

    links: dict[tuple[UUID, int], tuple[UUID, str]] = {}
    for row in (await session.execute(text(
        "select document_id, item_index, case_id, source from reimbursement_document_links "
        "where household_id = :household_id"
    ), params)).all():
        links[(UUID(str(row.document_id)), int(row.item_index))] = (
            UUID(str(row.case_id)), str(row.source))
    for position in positions:
        link = links.get(position.key) or links.get((position.document_id, -1))
        if link is None and position.document_id in legacy_links:
            link = (legacy_links[position.document_id], "user")
        if link is not None:
            position.case_id, position.link_source = link
    positions = _without_copies(positions)

    cases: dict[UUID, CaseInfo] = {}
    for row in (await session.execute(text(
        "select c.id, c.insured_person_id, p.display_name, c.billed_minor, c.billed_source, "
        "c.invoice_date, c.currency, c.decision_status, c.origin_kind, c.origin_document_id, "
        "c.origin_item_index, c.auto_managed, c.patient_name, c.reviewed_at, "
        "exists (select 1 from reimbursement_check_reviews r where r.household_id = "
        "  c.household_id and r.case_id = c.id) as judged, "
        "exists (select 1 from reimbursement_submissions s where s.household_id = c.household_id "
        "  and s.case_id = c.id and s.decision_source = 'document' and s.status = 'decided') "
        "  as decided, "
        "(select count(*) from reimbursement_document_links l where l.household_id = "
        "  c.household_id and l.case_id = c.id and l.source = 'user') as user_links, "
        "(select count(*) from health_transaction_allocations a where a.household_id = "
        "  c.household_id and a.case_id = c.id and a.source = 'manual') as manual_allocations, "
        "(select count(*) from health_transaction_allocations a where a.household_id = "
        "  c.household_id and a.case_id = c.id and a.allocation_type = 'reimbursement') "
        "  as reimbursement_allocations "
        "from health_expense_cases c join health_insured_persons p on p.id = "
        "c.insured_person_id and p.household_id = c.household_id "
        "where c.household_id = :household_id"
    ), params)).all():
        cases[UUID(str(row.id))] = CaseInfo(
            id=UUID(str(row.id)), person_id=UUID(str(row.insured_person_id)),
            person_name=row.display_name, billed=int(row.billed_minor),
            billed_source=row.billed_source, invoice_date=row.invoice_date,
            currency=row.currency, decision_status=row.decision_status,
            origin_kind=row.origin_kind,
            origin_document_id=UUID(str(row.origin_document_id))
            if row.origin_document_id else None,
            origin_item_index=row.origin_item_index, auto_managed=bool(row.auto_managed),
            patient_name=row.patient_name, decided=bool(row.decided),
            user_links=int(row.user_links), manual_allocations=int(row.manual_allocations),
            reimbursement_allocations=int(row.reimbursement_allocations),
            reviewed=row.reviewed_at is not None or bool(row.judged),
        )
    for position in positions:
        case = cases.get(position.case_id) if position.case_id else None
        if case is not None:
            target = case.receipt_keys if position.document_type == "submission_receipt" \
                else case.statement_keys
            target.add(position.key)

    persons = {
        UUID(str(row.id)): dict(row._mapping)
        for row in (await session.execute(text(
            "select id, display_name, birth_date, patients_kept from health_insured_persons "
            "where household_id = :household_id and is_active"
        ), params)).all()
    }
    payers = [
        (UUID(str(row.id)), str(row.name))
        for row in (await session.execute(text(
            "select id, name from reimbursement_payers where household_id = :household_id "
            "and is_active order by created_at"
        ), params)).all()
    ]
    rejections = {
        (row.kind, UUID(str(row.document_id)), int(row.item_index),
         UUID(str(row.case_id or row.transaction_id)) if (row.case_id or row.transaction_id)
         else None)
        for row in (await session.execute(text(
            "select kind, document_id, item_index, case_id, transaction_id "
            "from reimbursement_match_rejections where household_id = :household_id"
        ), params)).all()
    }
    return ChainState(household_id, positions, cases, persons, payers, rejections)


# --- Regeln -------------------------------------------------------------------


def kinds_compatible(left: str | None, right: str | None) -> bool:
    return not left or not right or left == right or "other" in {left, right}


def other_patient(
    state: ChainState, person_id: UUID, patient: str | None, fallback: str | None = None,
) -> str | None:
    """Der Patient einer Abrechnung, wenn er nicht sicher die Person selbst ist.

    Ein kurzer Anzeigename (ein Wort, ein Kurzname) laesst offen, ob die
    Abrechnung die Person meint. Dann steht ihr Name am Vorgang - als Angabe,
    nicht als Zuordnung: zu einer anderen Person wandert ein Vorgang nur bei
    einem sicheren Treffer (target_person).
    """
    name = " ".join(str(patient or "").split())
    if not name:
        return None
    owner = state.persons.get(person_id) or {}
    if reimbursement_service._person_name_match(
        name, owner.get("display_name") or fallback
    ) is True:
        return None
    return name[:120]  # fest: Spaltenlaenge


def patient_compatible(position: Position, case: CaseInfo) -> bool:
    """Nur ein anderer, am Vorgang schon bekannter Patient ist ein Widerspruch."""
    if not position.patient or not case.patient_name:
        return True
    return reimbursement_service._person_name_match(position.patient, case.patient_name) \
        is not False


def target_person(state: ChainState, position: Position) -> UUID:
    """Unter welcher Person ein neuer Vorgang liegt.

    Hat der Haushalt "alles hier lassen" gewaehlt, bleibt er bei der Person des
    Belegs. Sonst geht er zur einzigen anderen Person, deren Name zum Patienten
    passt - bei keiner oder mehreren bleibt er ebenfalls beim Beleg.
    """
    owner = state.persons.get(position.person_id) or {}
    if owner.get("patients_kept") or not position.patient:
        return position.person_id
    if reimbursement_service._person_name_match(
        position.patient, owner.get("display_name")
    ) is not False:
        return position.person_id
    matches = [
        person_id for person_id, person in state.persons.items()
        if person_id != position.person_id
        and reimbursement_service._person_name_match(
            position.patient, person.get("display_name")) is True
    ]
    return matches[0] if len(matches) == 1 else position.person_id


def _owners(state: ChainState, case: CaseInfo) -> set[UUID]:
    owners = {case.person_id}
    origin = state.position(case.origin_key) if case.origin_key else None
    if origin is not None:
        owners.add(origin.person_id)
    return owners


def case_reference_day(state: ChainState, case: CaseInfo) -> date:
    origin = state.position(case.origin_key) if case.origin_key else None
    return origin.day if origin is not None and case.origin_kind == "receipt" \
        else case.invoice_date


def case_kind(state: ChainState, case: CaseInfo) -> str | None:
    origin = state.position(case.origin_key) if case.origin_key else None
    return origin.kind if origin is not None else None


def statement_fits(state: ChainState, position: Position, case: CaseInfo) -> bool:
    """Darf diese Abrechnungsposition zu diesem offenen Vorgang gehoeren?"""
    if case.currency != position.currency or state.rejected("link", position.key, case.id):
        return False
    if not ({position.person_id, target_person(state, position)} & _owners(state, case)):
        return False
    if not kinds_compatible(position.kind, case_kind(state, case)):
        return False
    if not patient_compatible(position, case):
        return False
    start = case_reference_day(state, case)
    window = RECEIPT_WINDOW_DAYS if case.origin_kind == "receipt" else INVOICE_WINDOW_DAYS
    return start <= position.day <= start + timedelta(days=window)


def receipt_fits(state: ChainState, position: Position, case: CaseInfo) -> bool:
    """Gehoert dieser Beleg einer Einreichung sicher zu einer einzelnen Rechnung?"""
    if position.billed is None or not case.billed_known or position.billed != case.billed:
        return False
    if case.currency != position.currency or state.rejected("link", position.key, case.id):
        return False
    if not ({position.person_id, target_person(state, position)} & _owners(state, case)):
        return False
    return case.invoice_date <= position.day <= case.invoice_date + timedelta(
        days=INVOICE_WINDOW_DAYS)


def unique_pairs(
    candidates: dict[tuple[UUID, int], list[UUID]],
) -> dict[tuple[UUID, int], UUID]:
    """Paare, die von beiden Seiten eindeutig sind - unabhaengig von der Reihenfolge."""
    claims = Counter(target for targets in candidates.values() for target in set(targets))
    return {
        key: targets[0] for key, targets in candidates.items()
        if len(set(targets)) == 1 and claims[targets[0]] == 1
    }


# Mahngebuehren, Porto: so weit darf der Betrag auf dem Beleg von dem der
# Abrechnung abweichen und trotzdem gefragt werden (automatisch nie).
FEE_TOLERANCE_MINOR = 1000


def amounts_confusable(left: int, right: int) -> bool:
    """Koennte es derselbe Beleg sein, obwohl die Betraege abweichen?

    Bis 10 EUR daneben (eine Mahnung mit Gebuehren eingereicht, die Kasse
    rechnet die Rechnung ab) oder Ziffern vertauscht (verlesen).
    """
    return abs(left - right) <= FEE_TOLERANCE_MINOR or sorted(str(left)) == sorted(str(right))


def plausible(position: Position, case: CaseInfo) -> bool:
    """Kommt der Vorgang dem Betrag nach fuer die Abrechnungsposition in Frage?

    Ungelesene Betraege kommen immer in Frage; ein gelesener, deutlich anderer
    Betrag nicht - dann gehoert die Position zu einem Beleg, der hier fehlt.
    """
    if position.billed is None or not case.billed_known:
        return True
    return amounts_confusable(position.billed, case.billed)


# Groessere Gruppen gleicher Betraege werden nicht durchprobiert.
_MATCH_POSITIONS_LIMIT = 6
_MATCH_CASES_LIMIT = 8
# Allerweltswoerter in Namen von Leistungserbringern sagen nichts ueber Gleichheit.
GENERIC_PROVIDER_WORDS = frozenset({
    "apotheke", "apotheken", "praxis", "gemeinschaftspraxis", "praxisgemeinschaft", "gmbh",
    "inhaber", "zahnarzt", "zahnaerzte", "zahnärzte", "zahnarztpraxis", "aerzte", "ärzte",
    "ärztin", "aerztin", "arztpraxis", "hausarzt", "hausarztpraxis", "facharzt", "fachärztin",
    "kinder", "jugendarzt", "jugendarztpraxis", "kinderarzt", "kinderarztpraxis", "klinik",
    "klinikum", "krankenhaus", "ambulanz", "center", "zentrum", "verrechnungsstelle",
    "abrechnung", "medizin", "allgemeinmedizin", "labor", "laboratoriumsmedizin",
    "physiotherapie", "therapie", "dres", "markt", "bahnhof", "stadt", "altstadt",
})


def _components(
    edges: dict[tuple[UUID, int], list[UUID]],
) -> list[tuple[list[tuple[UUID, int]], set[UUID]]]:
    """Zerlegt Positionen und Vorgaenge in Gruppen, die einander betreffen."""
    parent: dict[Any, Any] = {}

    def find(node: Any) -> Any:
        parent.setdefault(node, node)
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    for key, targets in edges.items():
        find(("p", key))
        for target in targets:
            parent[find(("p", key))] = find(("c", target))
    groups: dict[Any, tuple[list[tuple[UUID, int]], set[UUID]]] = {}
    for key, targets in edges.items():
        if not targets:
            continue
        keys, cases = groups.setdefault(find(("p", key)), ([], set()))
        keys.append(key)
        cases.update(targets)
    return list(groups.values())


def _maximum_matchings(
    keys: list[tuple[UUID, int]], edges: dict[tuple[UUID, int], list[UUID]],
) -> list[dict[tuple[UUID, int], UUID]]:
    """Alle Zuordnungen, die so viele Positionen wie moeglich unterbringen."""
    best: list[dict[tuple[UUID, int], UUID]] = []
    best_size = 0
    current: dict[tuple[UUID, int], UUID] = {}

    def walk(index: int, used: set[UUID]) -> None:
        nonlocal best_size
        if len(current) + (len(keys) - index) < best_size:
            return
        if index == len(keys):
            if len(current) > best_size:
                best_size = len(current)
                best.clear()
            if current and len(current) == best_size:
                best.append(dict(current))
            return
        key = keys[index]
        for target in dict.fromkeys(edges[key]):
            if target not in used:
                current[key] = target
                walk(index + 1, used | {target})
                del current[key]
        walk(index + 1, used)

    walk(0, set())
    return best


def _provider_words(state: ChainState, case: CaseInfo) -> set[str]:
    origin = state.position(case.origin_key) if case.origin_key else None
    name = str(origin.item.get("provider_name") or "") if origin is not None else ""
    return {word for word in re.findall(r"[^\W\d_]{4,}", name.casefold())
            if word not in GENERIC_PROVIDER_WORDS}


def same_receipt(state: ChainState, left: CaseInfo, right: CaseInfo) -> bool:
    """Sehen zwei Vorgaenge mit gleichem Betrag nach demselben Beleg aus?

    Gleiche Person, vertraegliche Belegart und eins von: aus derselben
    Einreichung (aeltere Lesungen fuehren Rezept und Quittung desselben Kaufs
    noch als zwei Belege; neue fassen die Fotos eines Belegs zusammen) oder
    gleiches Rechnungsdatum bei derselben Belegart oder demselben
    Leistungserbringer (nochmal eingereicht). Den Betrag prueft der Aufrufer.
    """
    if left.person_id != right.person_id or left.currency != right.currency:
        return False
    left_kind, right_kind = case_kind(state, left), case_kind(state, right)
    if not kinds_compatible(left_kind, right_kind):
        return False
    if left.origin_document_id is not None and left.origin_kind == right.origin_kind == "receipt" \
            and left.origin_document_id == right.origin_document_id:
        return True
    if left.invoice_date != right.invoice_date:
        return False
    return bool(left_kind and left_kind == right_kind and left_kind != "other") \
        or bool(_provider_words(state, left) & _provider_words(state, right))


def shadowed_cases(state: ChainState) -> set[UUID]:
    """Offene Vorgaenge, deren gleicher Beleg schon abgerechnet ist (der Zwilling).

    Sie kommen fuer eine neue Abrechnung erst in Frage, wenn sonst keiner
    passt - etwa die Ablehnung der doppelten Einreichung.
    """
    decided = [case for case in state.cases.values() if case.decided and case.billed_known]
    return {
        case.id for case in state.cases.values()
        if case.is_open and case.billed_known and any(
            other.id != case.id and other.billed == case.billed
            and same_receipt(state, case, other) for other in decided)
    }


def interchangeable(state: ChainState, left: CaseInfo, right: CaseInfo) -> bool:
    """Ist egal, welcher der beiden Vorgaenge die Abrechnung bekommt?

    Derselbe Beleg (same_receipt) oder derselbe Leistungserbringer mit
    gleichem Betrag, etwa zwei gleiche Behandlungen.
    """
    if same_receipt(state, left, right):
        return True
    if left.person_id != right.person_id or left.currency != right.currency:
        return False
    if not kinds_compatible(case_kind(state, left), case_kind(state, right)):
        return False
    return bool(_provider_words(state, left) & _provider_words(state, right))


def _in_order(
    state: ChainState, keys: list[tuple[UUID, int]],
    edges: dict[tuple[UUID, int], list[UUID]], targets: set[UUID],
) -> dict[tuple[UUID, int], UUID]:
    """Gleichwertige Belege der Reihe nach: fruehste Abrechnung zum fruehesten Beleg.

    Hat ein Beleg die Abrechnung bekommen, ist sein Zwilling (derselbe Beleg
    noch einmal) erst dran, wenn sonst keiner bleibt - sonst rutschte die
    Abrechnung des Folgemonats auf den uebrigen Zwilling des Vormonats.
    """
    def position_order(key: tuple[UUID, int]) -> tuple[Any, ...]:
        position = state.position(key)
        return (position.day if position else date.max, str(key[0]), key[1])

    def case_order(case_id: UUID) -> tuple[Any, ...]:
        case = state.cases[case_id]
        return (case_reference_day(state, case), str(case.origin_document_id),
                case.origin_item_index if case.origin_item_index is not None else -1,
                str(case_id))

    used: set[UUID] = set()
    twins: set[UUID] = set()
    result: dict[tuple[UUID, int], UUID] = {}
    for key in sorted(keys, key=position_order):
        options = sorted((target for target in set(edges[key]) if target not in used),
                         key=case_order)
        if not options:
            continue
        pick = next((target for target in options if target not in twins), options[0])
        result[key] = pick
        used.add(pick)
        twins.update(target for target in targets if target != pick and same_receipt(
            state, state.cases[target], state.cases[pick]))
    return result


def assign(
    state: ChainState, edges: dict[tuple[UUID, int], list[UUID]],
) -> dict[tuple[UUID, int], tuple[UUID, bool]]:
    """Welche Abrechnungsposition sicher zu welchem Vorgang gehoert.

    `edges` nennt je Position die Vorgaenge mit genau ihrem Rechnungsbetrag.
    Sicher ist ein Paar, das in jeder bestmoeglichen Zuordnung vorkommt - von
    beiden Seiten eindeutig, oder weil nur so alle Positionen unterkommen
    (eine Abrechnung hat nur einen Beleg, die naechste dann den anderen).
    Lassen sich nur gleichwertige Belege vertauschen (derselbe Beleg zweimal),
    geht es der Reihe nach; der zweite bleibt als doppelt eingereicht stehen.
    Ergebnis: Position -> (Vorgang, der Reihe nach zugeordnet).
    """
    result: dict[tuple[UUID, int], tuple[UUID, bool]] = {}
    for keys, targets in _components(edges):
        if len(keys) > _MATCH_POSITIONS_LIMIT or len(targets) > _MATCH_CASES_LIMIT:
            pairs = unique_pairs({key: edges[key] for key in keys})
            result.update({key: (target, False) for key, target in pairs.items()})
            continue
        matchings = _maximum_matchings(keys, edges)
        if not matchings:
            continue
        if len(matchings) == 1:
            result.update({key: (target, False) for key, target in matchings[0].items()})
            continue
        cases = [state.cases[target] for target in targets]
        # Ein einziger Beleg fuer mehrere Abrechnungen ist keine Reihenfolgefrage.
        if len(cases) > 1 and all(
                interchangeable(state, first, other)
                for index, first in enumerate(cases) for other in cases[index + 1:]):
            ordered = _in_order(state, keys, edges, targets)
            if len(ordered) == len(matchings[0]):
                result.update({key: (target, True) for key, target in ordered.items()})
                continue
        common = {key: target for key, target in matchings[0].items()
                  if all(matching.get(key) == target for matching in matchings[1:])}
        result.update({key: (target, False) for key, target in common.items()})
    return result


def days_between(start: date, end: date) -> int:
    return (end - start).days


# --- Bausteine ------------------------------------------------------------------


async def _payer_for(session: AsyncSession, state: ChainState, data: dict[str, Any]) -> UUID | None:
    """Kostentraeger: aus der Abrechnung, sonst der einzige des Haushalts, sonst ein neuer."""
    if str(data.get("payer_name") or "").strip():
        return None
    if len(state.payers) == 1:
        return state.payers[0][0]
    row = (await session.execute(text(
        "insert into reimbursement_payers (household_id, payer_type, name) "
        "values (:household_id, 'pkv', :name) "
        "on conflict (household_id, lower(name)) do update set name = excluded.name "
        "returning id"
    ), {"household_id": str(state.household_id), "name": FALLBACK_PAYER})).one()
    return UUID(str(row.id))


async def delete_case(session: AsyncSession, household_id: UUID, case_id: UUID) -> None:
    """Loescht einen Vorgang samt Verknuepfungen, Bescheiden und Zuordnungen.

    Der 1:1-Verweis eines Dokuments haelt den Vorgang fest (ON DELETE
    RESTRICT) und wird vorher geloest; alles andere kaskadiert.
    """
    params = {"household_id": str(household_id), "case_id": str(case_id)}
    await session.execute(text(
        "update reimbursement_documents set case_id = null, updated_at = now() "
        "where household_id = :household_id and case_id = :case_id"
    ), params)
    await session.execute(text(
        "delete from health_expense_cases where household_id = :household_id and id = :case_id"
    ), params)


async def decide(
    session: AsyncSession,
    state: ChainState,
    position: Position,
    case_id: UUID,
    *,
    source: str,
    evidence: str,
    user_id: UUID | None = None,
) -> ReimbursementCase:
    """Wendet den Bescheid einer Abrechnungsposition auf einen Vorgang an.

    Steht die Position noch in ihrem eigenen, automatisch angelegten Vorgang,
    zieht sie um und der leere Vorgang faellt weg. Nennt die Abrechnung einen
    anderen Rechnungsbetrag als der Beleg (verlesen oder anders abgerechnet),
    gilt ihr Betrag; der alte bleibt an der Verknuepfung.
    """
    household_id = state.household_id
    if position.case_id is not None and position.case_id != case_id:
        current = state.cases.get(position.case_id)
        if current is None or current.origin_key != position.key or not current.removable:
            raise HTTPException(status_code=409, detail="statement_item_already_linked")
        await delete_case(session, household_id, current.id)
        state.cases.pop(current.id, None)
        position.case_id = None
    case = await reimbursement_service.get_case(session, household_id, case_id)
    data = reimbursement_decisions.decision_data(position.document_data, position.list_index)
    previous: int | None = None
    changes: dict[str, Any] = {}
    if position.billed is not None and position.billed != case.billed_minor:
        previous = case.billed_minor
        changes["billed_minor"] = position.billed
    patient = other_patient(state, case.person_id, position.patient, case.person_name)
    if not case.patient_name and patient:
        changes["patient_name"] = patient
    if changes:
        case = await reimbursement_service.update_case(
            session, household_id, case.id, ReimbursementCaseUpdate.model_validate(changes),
            by_user=False, billed_source="statement" if "billed_minor" in changes else None,
        )
    payer_id = await _payer_for(session, state, data)
    case = await reimbursement_decisions.apply_decision(
        session, household_id, user_id, position.document_id, case, data,
        position.link_index, payer_id,
    )
    await reimbursement_decisions.link_item(
        session, household_id, position.document_id, case, position.link_index,
        source=source, evidence=evidence, previous_billed_minor=previous,
    )
    position.case_id, position.link_source = case.id, source
    info = state.cases.get(case.id)
    if info is not None:
        info.decided = True
        info.statement_keys.add(position.key)
        info.billed = case.billed_minor
    return case


async def _receipt_case(session: AsyncSession, state: ChainState, position: Position) -> None:
    """Ein Beleg der Einreichung wird ein Vorgang "eingereicht"."""
    item = position.item
    number = (position.list_index or 0) + 1
    provider = str(item.get("provider_name") or "").strip() or (
        f"Beleg {number} aus Einreichung {position.reference}" if position.reference
        else f"Beleg {number} einer Einreichung"
    )
    invoice_day = _day(item.get("invoice_date"))
    # Ein verlesenes Datum nach dem Eingang oder Jahre davor ist keines.
    if invoice_day is None or not (
        position.day - timedelta(days=2 * 365) <= invoice_day <= position.day
    ):
        invoice_day = position.day
    billed = position.billed or 0
    person_id = target_person(state, position)
    owner = state.persons.get(person_id) or {}
    patient = position.patient if position.patient and reimbursement_service._person_name_match(
        position.patient, owner.get("display_name")) is False else None
    case = await reimbursement_service.create_case(
        session, state.household_id,
        ReimbursementCaseCreate(
            insured_person_id=person_id, provider_name=provider[:240],  # fest: Spaltenlaenge
            invoice_number=(str(item.get("invoice_number"))[:160]  # fest: Spaltenlaenge
                            if item.get("invoice_number") else None),
            invoice_date=invoice_day, billed_minor=billed,
            currency=position.currency, submission_status="submitted",
            decision_status="processing",
            patient_name=str(patient)[:120] if patient else None,  # fest: Spaltenlaenge
        ),
        origin={"document_id": position.document_id, "item_index": position.item_index,
                "kind": "receipt"},
        billed_source="ocr" if billed else "unknown",
    )
    evidence = (f"Beleg {number} aus Einreichung {position.reference} "
                f"vom {position.day.strftime('%d.%m.%Y')}")
    await reimbursement_decisions.link_item(
        session, state.household_id, position.document_id, case, position.link_index,
        source="auto", evidence=evidence,
    )
    position.case_id, position.link_source = case.id, "auto"
    state.cases[case.id] = CaseInfo(
        id=case.id, person_id=case.person_id, person_name=case.person_name,
        billed=case.billed_minor, billed_source=case.billed_source,
        invoice_date=case.invoice_date, currency=case.currency,
        decision_status=case.decision_status, origin_kind="receipt",
        origin_document_id=position.document_id, origin_item_index=position.item_index,
        auto_managed=True, patient_name=case.patient_name, decided=False, user_links=0,
        manual_allocations=0, reimbursement_allocations=0, receipt_keys={position.key},
    )


async def _statement_case(session: AsyncSession, state: ChainState, position: Position) -> None:
    """Kein Beleg passt: der Vorgang entsteht aus der Abrechnung selbst."""
    if position.billed is None or position.approved is None:
        return
    label = KIND_LABELS.get(position.kind or "other", "Beleg")
    provider = f"{label} laut Leistungsabrechnung" + (
        f" {position.reference}" if position.reference else "")
    person_id = target_person(state, position)
    case = await reimbursement_service.create_case(
        session, state.household_id,
        ReimbursementCaseCreate(
            insured_person_id=person_id, provider_name=provider[:240],  # fest: Spaltenlaenge
            invoice_date=position.day, billed_minor=position.billed,
            currency=position.currency, submission_status="submitted",
            decision_status="processing",
        ),
        origin={"document_id": position.document_id, "item_index": position.item_index,
                "kind": "statement"},
        billed_source="statement",
    )
    state.cases[case.id] = CaseInfo(
        id=case.id, person_id=case.person_id, person_name=case.person_name,
        billed=case.billed_minor, billed_source="statement", invoice_date=case.invoice_date,
        currency=case.currency, decision_status=case.decision_status, origin_kind="statement",
        origin_document_id=position.document_id, origin_item_index=position.item_index,
        auto_managed=True, patient_name=None, decided=False, user_links=0,
        manual_allocations=0, reimbursement_allocations=0,
    )
    await decide(session, state, position, case.id, source="auto",
                 evidence="Kein Beleg aus einer Einreichung passt - "
                          "Vorgang aus der Leistungsabrechnung")


async def _savepoint(session: AsyncSession, result: ChainResult, label: str, step: Any) -> bool:
    """Ein Schritt, der scheitert, bleibt lokal - der Lauf geht weiter."""
    try:
        async with session.begin_nested():
            await step()
        return True
    except (HTTPException, IntegrityError, ValueError) as exc:
        result.failures += 1
        logger.warning("reimbursement_chain_step_failed", extra={
            "step": label, "error": getattr(exc, "detail", None) or type(exc).__name__,
        })
        return False


# --- Lauf -----------------------------------------------------------------------


async def run(session: AsyncSession, household_id: UUID) -> ChainResult:
    """Ein Lauf der Kette fuer einen Haushalt. Committet nicht.

    Zwei Laeufe zugleich serialisiert die Advisory-Sperre; der Teilindex auf
    der Herkunft verhindert trotzdem jeden doppelten Vorgang.
    """
    await session.execute(text(
        "select pg_advisory_xact_lock(hashtextextended(:key, 0))"
    ), {"key": f"autochain:{household_id}"})
    state = await load_state(session, household_id)
    result = ChainResult()
    await _place_receipts(session, state, result)
    await _place_statements(session, state, result)
    await _place_bank(session, state, result)
    await _fill_patients(session, state, result)
    return result


async def _fill_patients(session: AsyncSession, state: ChainState, result: ChainResult) -> None:
    """Nennt die Abrechnung eines Vorgangs einen Patienten, steht er am Vorgang.

    Auch an Vorgaengen, die schon entschieden waren, bevor die Regel ihn
    erkannte. Ein vorhandener Name bleibt, abgehakte Zeilen fasst die Kette
    nicht an.
    """
    for case in list(state.cases.values()):
        if case.patient_name or case.reviewed or not case.statement_keys:
            continue
        positions = [state.position(key) for key in sorted(case.statement_keys, key=str)]
        found = next((name for position in positions if position is not None
                      and (name := other_patient(state, case.person_id, position.patient,
                                                 case.person_name))), None)
        if found is None:
            continue
        patient: str = found

        async def fill(case: CaseInfo = case, patient: str = patient) -> None:
            await reimbursement_service.update_case(
                session, state.household_id, case.id,
                ReimbursementCaseUpdate(patient_name=patient), by_user=False,
            )
            case.patient_name = patient

        if await _savepoint(session, result, "patient", fill):
            result.patients += 1


async def _place_receipts(session: AsyncSession, state: ChainState, result: ChainResult) -> None:
    receipts = [
        position for position in state.positions
        if position.document_type == "submission_receipt" and position.case_id is None
        and not state.rejected("case", position.key)
    ]
    invoices = [
        case for case in state.cases.values()
        if case.is_open and case.origin_kind in {None, "invoice"} and not case.receipt_keys
    ]
    pairs = unique_pairs({
        position.key: [case.id for case in invoices if receipt_fits(state, position, case)]
        for position in receipts
    })
    for position in receipts:
        case_id = pairs.get(position.key)
        if case_id is not None:
            target: UUID = case_id

            async def link(position: Position = position, case_id: UUID = target) -> None:
                case = await reimbursement_service.get_case(session, state.household_id, case_id)
                await reimbursement_decisions.link_item(
                    session, state.household_id, position.document_id, case,
                    position.link_index, source="auto",
                    evidence=f"Betrag gleich, eingereicht mit {position.reference}",
                )
                position.case_id, position.link_source = case_id, "auto"
                state.cases[case_id].receipt_keys.add(position.key)
            if await _savepoint(session, result, "receipt_link", link):
                result.receipt_links += 1
            continue

        async def create(position: Position = position) -> None:
            await _receipt_case(session, state, position)
        if await _savepoint(session, result, "receipt_case", create):
            result.receipt_cases += 1


def _movable(state: ChainState, position: Position) -> bool:
    """Steht die Position allein in ihrem eigenen automatischen Vorgang?"""
    case = state.cases.get(position.case_id) if position.case_id else None
    return (
        case is not None and case.origin_kind == "statement"
        and case.origin_key == position.key and case.removable and not case.receipt_keys
    )


def statement_candidates(state: ChainState, position: Position) -> list[CaseInfo]:
    """Die offenen Vorgaenge, zu denen diese Abrechnungsposition gehoeren kann."""
    return [
        case for case in state.cases.values()
        if case.is_open and case.origin_kind != "statement" and case.id != position.case_id
        and statement_fits(state, position, case)
    ]


async def _place_statements(
    session: AsyncSession, state: ChainState, result: ChainResult
) -> None:
    pending = [
        position for position in state.positions
        if position.document_type == "benefit_statement"
        and (position.case_id is None or _movable(state, position))
    ]
    candidates = {position.key: statement_candidates(state, position) for position in pending}
    twins = shadowed_cases(state)

    def exact(position: Position) -> list[UUID]:
        found = [case.id for case in candidates[position.key] if case.billed_known
                 and position.billed is not None and case.billed == position.billed]
        return [case_id for case_id in found if case_id not in twins] or found

    pairs = assign(state, {position.key: exact(position) for position in pending})
    for position in pending:
        pair = pairs.get(position.key)
        if pair is not None:
            case_id, in_order = pair
            case = state.cases[case_id]
            days = days_between(case_reference_day(state, case), position.day)
            evidence = (f"Rechnungsbetrag gleich, Abrechnung {days} Tage nach "
                        + ("dem Eingang" if case.origin_kind == "receipt" else "der Rechnung"))
            if in_order:
                evidence += " - gleichwertige Belege, der Reihe nach zugeordnet"

            target: UUID = case_id

            async def apply(position: Position = position, case_id: UUID = target,
                            evidence: str = evidence) -> None:
                await decide(session, state, position, case_id, source="auto",
                             evidence=evidence)
            if await _savepoint(session, result, "statement_decision", apply):
                result.decisions += 1
            continue
        if position.case_id is None \
                and not any(plausible(position, case) for case in candidates[position.key]) \
                and not state.rejected("case", position.key):
            async def create(position: Position = position) -> None:
                await _statement_case(session, state, position)
            if await _savepoint(session, result, "statement_case", create):
                result.statement_cases += 1


@dataclass
class Payout:
    """Eine Abrechnung mit Auszahlung und die Vorgaenge, auf die sie sich verteilt."""

    document_id: UUID
    day: date
    amount: int
    currency: str
    payer_name: str
    shares: list[tuple[UUID, int]]


def payouts(state: ChainState) -> list[Payout]:
    """Abrechnungen, deren Positionen alle entschieden sind und deren Geld fehlt."""
    by_document: dict[UUID, list[Position]] = {}
    for position in state.positions:
        if position.document_type == "benefit_statement":
            by_document.setdefault(position.document_id, []).append(position)
    result = []
    for document_id, positions in by_document.items():
        paying = [position for position in positions if (position.approved or 0) > 0]
        if not paying or any(position.case_id is None for position in paying):
            continue
        cases = [state.cases.get(position.case_id) for position in paying if position.case_id]
        if any(case is None or case.reimbursement_allocations for case in cases):
            continue
        shares: dict[UUID, int] = {}
        for position in paying:
            if position.case_id is not None:
                share = shares.get(position.case_id, 0) + int(position.approved or 0)
                shares[position.case_id] = share
        data = paying[0].document_data
        result.append(Payout(
            document_id=document_id, day=paying[0].day,
            amount=sum(shares.values()), currency=paying[0].currency,
            payer_name=str(data.get("payer_name") or ""), shares=list(shares.items()),
        ))
    return result


async def bank_candidates(
    session: AsyncSession, state: ChainState, payout: Payout
) -> list[Any]:
    rows = (await session.execute(text(
        "select t.id, t.booked_date, t.amount_minor, t.payee_label, t.note from transactions t "
        "where t.household_id = :household_id and not t.is_archived "
        "and t.currency = :currency and t.amount_minor = :amount "
        "and t.booked_date between :start and :end "
        "and t.amount_minor - coalesce((select sum(a.amount_minor) "
        "  from health_transaction_allocations a where a.household_id = t.household_id "
        "  and a.transaction_id = t.id), 0) >= :amount "
        "order by t.booked_date, t.id"
    ), {"household_id": str(state.household_id), "currency": payout.currency,
        "amount": payout.amount, "start": payout.day,
        "end": payout.day + timedelta(days=BANK_WINDOW_DAYS)})).all()
    return [row for row in rows
            if not state.rejected("bank", (payout.document_id, -1), UUID(str(row.id)))]


def payer_named(payout: Payout, row: Any) -> bool:
    """Nennt die Buchung den Kostentraeger? Ein Wort ab vier Buchstaben genuegt."""
    words = [word for word in re.findall(r"[^\W\d_]+", payout.payer_name.casefold())
             if len(word) >= 4 and word not in {"krankenversicherung", "versicherung"}]
    haystack = f"{row.payee_label or ''} {row.note or ''}".casefold()
    return bool(words) and any(word in haystack for word in words)


async def allocate(
    session: AsyncSession, state: ChainState, payout: Payout, transaction_id: UUID, *,
    source: str, evidence: dict[str, Any], user_id: UUID | None = None,
) -> None:
    for case_id, amount in payout.shares:
        await reimbursement_service.create_allocation(
            session, state.household_id, user_id, case_id,
            TransactionAllocationCreate(transaction_id=transaction_id,
                                        allocation_type="reimbursement", amount_minor=amount),
            source=source, confidence=1.0 if source == "manual" else 0.95, evidence=evidence,
        )
        info = state.cases.get(case_id)
        if info is not None:
            info.reimbursement_allocations += 1


async def _place_bank(session: AsyncSession, state: ChainState, result: ChainResult) -> None:
    open_payouts = payouts(state)
    found: dict[tuple[UUID, int], list[UUID]] = {}
    rows_by_id: dict[UUID, Any] = {}
    for payout in open_payouts:
        rows = await bank_candidates(session, state, payout)
        if len(rows) > 1:
            named = [row for row in rows if payer_named(payout, row)]
            rows = named if len(named) == 1 else rows
        found[(payout.document_id, -1)] = [UUID(str(row.id)) for row in rows]
        rows_by_id.update({UUID(str(row.id)): row for row in rows})
    pairs = unique_pairs(found)
    for payout in open_payouts:
        transaction_id = pairs.get((payout.document_id, -1))
        if transaction_id is None:
            continue
        row = rows_by_id[transaction_id]
        evidence = {
            "document_id": str(payout.document_id),
            "reason": f"Auszahlungsbetrag gleich, gebucht "
                      f"{days_between(payout.day, row.booked_date)} Tage nach der Abrechnung",
        }

        booking: UUID = transaction_id

        async def apply(payout: Payout = payout, transaction_id: UUID = booking,
                        evidence: dict[str, Any] = evidence) -> None:
            await allocate(session, state, payout, transaction_id, source="rule",
                           evidence=evidence)
        if await _savepoint(session, result, "bank_allocation", apply):
            result.bank_allocations += 1


# --- Zuruecknehmen und Aufraeumen -----------------------------------------------


async def _reject(
    session: AsyncSession, household_id: UUID, person_id: UUID, kind: str,
    document_id: UUID, item_index: int, *, case_id: UUID | None = None,
    transaction_id: UUID | None = None, user_id: UUID | None = None,
) -> None:
    await session.execute(text(
        "insert into reimbursement_match_rejections "
        "(household_id, insured_person_id, kind, document_id, item_index, case_id, "
        "transaction_id, created_by) values (:household_id, :person_id, :kind, :document_id, "
        ":item_index, :case_id, :transaction_id, :user_id) on conflict do nothing"
    ), {"household_id": str(household_id), "person_id": str(person_id), "kind": kind,
        "document_id": str(document_id), "item_index": item_index,
        "case_id": str(case_id) if case_id else None,
        "transaction_id": str(transaction_id) if transaction_id else None,
        "user_id": str(user_id) if user_id else None})


async def _document_person(session: AsyncSession, household_id: UUID, document_id: UUID) -> UUID:
    row = (await session.execute(text(
        "select insured_person_id from reimbursement_documents where id = :id "
        "and household_id = :household_id"
    ), {"id": str(document_id), "household_id": str(household_id)})).first()
    if row is None:
        raise HTTPException(status_code=404, detail="health_document_not_found")
    return UUID(str(row.insured_person_id))


async def revert_case(
    session: AsyncSession, household_id: UUID, case_id: UUID, user_id: UUID | None
) -> None:
    """Nimmt einen automatisch angelegten Vorgang zurueck, solange niemand ihn geaendert hat."""
    state = await load_state(session, household_id)
    case = state.cases.get(case_id)
    if case is None:
        raise HTTPException(status_code=404, detail="reimbursement_case_not_found")
    if not case.removable or case.origin_key is None:
        raise HTTPException(status_code=409, detail="auto_case_changed")
    document_id, item_index = case.origin_key
    await _reject(session, household_id, await _document_person(
        session, household_id, document_id), "case", document_id, item_index, user_id=user_id)
    await delete_case(session, household_id, case_id)


async def _unlink(
    session: AsyncSession, household_id: UUID, document_id: UUID, item_index: int,
    legacy_case_id: UUID | None = None,
) -> UUID | None:
    """Loest eine Verknuepfung, entzieht ihren Bescheid und gibt den alten Betrag zurueck.

    Fuer das ganze Dokument (-1) faellt auch der alte Verweis am Dokument weg;
    gibt es nur diesen (`legacy_case_id`), wird er geloest.
    """
    params = {"household_id": str(household_id), "document_id": str(document_id),
              "item_index": item_index}
    link = (await session.execute(text(
        "delete from reimbursement_document_links where household_id = :household_id "
        "and document_id = :document_id and item_index = :item_index "
        "returning case_id, previous_billed_minor"
    ), params)).first()
    case_id = UUID(str(link.case_id)) if link is not None \
        else legacy_case_id if item_index == -1 else None
    if case_id is None:
        return None
    if item_index == -1:
        await session.execute(text(
            "update reimbursement_documents set case_id = null, updated_at = now() "
            "where household_id = :household_id and id = :document_id and case_id = :case_id"
        ), {**params, "case_id": str(case_id)})
    await session.execute(text(
        "update reimbursement_submissions set status = 'draft', updated_at = now() "
        "where household_id = :household_id and case_id = :case_id "
        "and decision_source = 'document' and source_document_id = :document_id "
        "and coalesce(source_item_index, -1) = :item_index"
    ), {**params, "case_id": str(case_id)})
    case = await reimbursement_service.get_case(session, household_id, case_id)
    if link is not None and link.previous_billed_minor is not None:
        previous = int(link.previous_billed_minor)
        case = await reimbursement_service.update_case(
            session, household_id, case_id,
            ReimbursementCaseUpdate(billed_minor=previous), by_user=False,
            billed_source="ocr" if previous else "unknown",
        )
    await reimbursement_decisions.refresh_case(session, household_id, case)
    return case_id


async def revert_link(
    session: AsyncSession, household_id: UUID, document_id: UUID, item_index: int,
    user_id: UUID | None,
) -> None:
    """Loest eine Verknuepfung der Abrechnung; der naechste Lauf wiederholt sie nicht.

    Automatische ebenso wie die, die jemand mit "Passt" bestaetigt hat - wer
    sich vertan hat, soll es in der Pruefmatrix zuruecknehmen koennen. Wie
    beim Lesen (load_state) gilt fuer eine Position auch die Verknuepfung des
    ganzen Dokuments und, aelter, der Verweis am Dokument selbst.
    """
    params = {"household_id": str(household_id), "document_id": str(document_id),
              "item_index": item_index}
    row = (await session.execute(text(
        "select case_id, source, item_index from reimbursement_document_links "
        "where household_id = :household_id and document_id = :document_id "
        "and item_index in (:item_index, -1) order by item_index desc limit 1"
    ), params)).first()
    if row is not None:
        if row.source not in {"auto", "user"}:
            raise HTTPException(status_code=409, detail="link_not_automatic")
        case_id, linked_index = UUID(str(row.case_id)), int(row.item_index)
    else:
        legacy = (await session.execute(text(
            "select case_id from reimbursement_documents where household_id = :household_id "
            "and id = :document_id and case_id is not null"
        ), params)).first()
        if legacy is None:
            raise HTTPException(status_code=404, detail="statement_item_not_linked")
        case_id, linked_index = UUID(str(legacy.case_id)), -1
    case = (await session.execute(text(
        "select origin_document_id, origin_item_index from health_expense_cases "
        "where household_id = :household_id and id = :id"
    ), {"household_id": str(household_id), "id": str(case_id)})).one()
    if case.origin_document_id is not None and UUID(str(case.origin_document_id)) == document_id \
            and case.origin_item_index is not None \
            and int(case.origin_item_index) in {item_index, linked_index}:
        # Die Position steht in ihrem eigenen Vorgang: dann ist es der Vorgang.
        await revert_case(session, household_id, case_id, user_id)
        return
    await _unlink(session, household_id, document_id, linked_index, case_id)
    await _reject(session, household_id, await _document_person(
        session, household_id, document_id), "link", document_id, item_index,
        case_id=case_id, user_id=user_id)


async def revert_allocation(
    session: AsyncSession, household_id: UUID, allocation_id: UUID, user_id: UUID | None
) -> None:
    """Nimmt eine automatische Bankzuordnung zurueck - mit allen Teilen derselben Gutschrift."""
    row = (await session.execute(text(
        "select case_id, transaction_id, source, evidence->>'document_id' as document_id "
        "from health_transaction_allocations where household_id = :household_id and id = :id"
    ), {"household_id": str(household_id), "id": str(allocation_id)})).first()
    if row is None:
        raise HTTPException(status_code=404, detail="transaction_allocation_not_found")
    if row.source != "rule":
        raise HTTPException(status_code=409, detail="allocation_not_automatic")
    parts = (await session.execute(text(
        "select id, case_id from health_transaction_allocations where household_id = "
        ":household_id and transaction_id = :transaction_id and source = 'rule' "
        "and evidence->>'document_id' is not distinct from :document_id"
    ), {"household_id": str(household_id), "transaction_id": str(row.transaction_id),
        "document_id": row.document_id})).all()
    for part in parts:
        await reimbursement_service.delete_allocation(
            session, household_id, UUID(str(part.case_id)), UUID(str(part.id)))
    if row.document_id:
        document_id = UUID(row.document_id)
        await _reject(session, household_id, await _document_person(
            session, household_id, document_id), "bank", document_id, -1,
            transaction_id=UUID(str(row.transaction_id)), user_id=user_id)


async def forget_document(
    session: AsyncSession, household_id: UUID, document_id: UUID,
    item_indices: set[int] | None = None,
) -> None:
    """Raeumt ab, was die Kette aus einem Beleg gemacht hat.

    Fuer das Herausnehmen eines Belegs und fuer eine automatische Bestaetigung,
    die eine neue Lesung ersetzt: unveraenderte Vorgaenge, die nur aus ihm
    entstanden, fallen weg; ein von Hand geaenderter bleibt und verliert nur
    seine Herkunft. Seine Bescheide werden entzogen, die betroffenen Vorgaenge
    neu gerechnet - sonst blieben sie "entschieden" ohne Bescheid.
    `item_indices`: nur diese Positionen (Fotos einer Einreichung neu zugeordnet).
    """
    state = await load_state(session, household_id)
    for case in list(state.cases.values()):
        if case.origin_document_id != document_id:
            continue
        origin_index = -1 if case.origin_item_index is None else int(case.origin_item_index)
        if item_indices is not None and origin_index not in item_indices:
            continue
        if case.removable:
            await delete_case(session, household_id, case.id)
        else:
            await session.execute(text(
                "update health_expense_cases set origin_document_id = null, "
                "origin_item_index = null, origin_kind = null, auto_managed = false "
                "where household_id = :household_id and id = :id"
            ), {"household_id": str(household_id), "id": str(case.id)})
    links = (await session.execute(text(
        "select item_index from reimbursement_document_links where household_id = "
        ":household_id and document_id = :document_id"
    ), {"household_id": str(household_id), "document_id": str(document_id)})).all()
    for link in links:
        if item_indices is not None and int(link.item_index) not in item_indices:
            continue
        await _unlink(session, household_id, document_id, int(link.item_index))
    if item_indices is not None:
        return
    # Bescheide ohne Verknuepfungszeile (Altbestand) ebenso.
    affected = (await session.execute(text(
        "update reimbursement_submissions set status = 'draft', updated_at = now() "
        "where household_id = :household_id and source_document_id = :document_id "
        "and decision_source = 'document' and status = 'decided' returning case_id"
    ), {"household_id": str(household_id), "document_id": str(document_id)})).all()
    for row in {UUID(str(row.case_id)) for row in affected}:
        fresh = await reimbursement_service.get_case(session, household_id, row)
        await reimbursement_decisions.refresh_case(session, household_id, fresh)


async def has_user_dependants(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> bool:
    """Haengt an diesem Beleg etwas, das ein Mensch entschieden hat?"""
    row = (await session.execute(text(
        "select exists (select 1 from reimbursement_document_links where household_id = "
        "  :household_id and document_id = :document_id and source = 'user') "
        "or exists (select 1 from health_expense_cases where household_id = :household_id "
        "  and origin_document_id = :document_id "
        "  and (not auto_managed or reviewed_at is not null or exists ("
        "    select 1 from reimbursement_check_reviews r where r.household_id = "
        "    health_expense_cases.household_id and r.case_id = health_expense_cases.id))) "
        "as dependants"
    ), {"household_id": str(household_id), "document_id": str(document_id)})).one()
    return bool(row.dependants)
