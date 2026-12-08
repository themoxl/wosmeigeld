"""Vertragspruefung: Vertragsdokument <-> Vertrag <-> Buchungen (docs/THEA.md 4.7).

Leitplanke 3: der Abgleich ist Code. Diese Funktion rechnet deterministisch,
ohne Modell, und liest nur (reine SELECTs) - sie laeuft deshalb in der
API-Sitzung des Nutzers (RLS) wie in Theas `read_only_session`.

Drei Quellen, jede aus ihrem zustaendigen Dienst:

  Dokument  mit dem Vertrag verknuepfte Haushaltsdokumente (entity_type
            contract) vom Typ contract/policy/price_change und ihre juengste
            Extraktion - bestaetigte Felder bevorzugt, vorgeschlagene als
            unbestaetigt gekennzeichnet (household_document_queries). Geprueft
            wird die neueste gueltige Fassung (nicht abgeloest, ausgelesen,
            bestaetigt vor unbestaetigt, dann nach Datum); Preisanpassungen
            bilden mit ihr einen Verlauf nach "neuer Preis ab".
  Vertrag   die Felder des Vertragsdatensatzes; der Kuendigungstermin aus
            contract_service.compute_term_deadline (wie /fixkosten).
  Bank      die Preistreppe aus den zugeordneten Buchungen
            (contract_service.plan_amount_stages - dieselbe Stufenregel wie
            Erstlauf und Neuberechnung des Betragsverlaufs).

Gleich ist ein Betrag innerhalb der Preisstufen-Toleranz des
Vertragsabgleichs (contract_matching_service.amount_tolerance_minor) - keine
eigene Zahl. "Bald" bei der Kuendigungsfrist ist das Fenster der
Vertragsuebersicht (contract_service._TERM_SOON_DAYS).

Ohne Dokument oder ohne Auslesung (KI aus) gibt es kein Fehler-, sondern ein
sauberes Ergebnis: Befund no_document bzw. document_not_read, Felder unknown.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from typing import Any, Final, cast
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.contract import Contract, ContractAmountStagePlan
from app.schemas.contract_document_check import (
    CheckBank,
    CheckBankSide,
    CheckBankStage,
    CheckContractSide,
    CheckDocument,
    CheckDocumentSide,
    CheckEvidence,
    CheckEvidenceLocation,
    CheckField,
    CheckStatus,
    CheckValue,
    ContractCheckFinding,
    ContractDocumentCheck,
    ContractFieldCheck,
    DocumentRole,
)
from app.schemas.household_document import (
    FIELD_DOC_TYPES,
    DocType,
    HouseholdDocument,
    HouseholdDocumentExtraction,
)
from app.services import contract_service
from app.services import household_document_queries as queries
from app.services.contract_matching_service import amount_tolerance_minor

_MAIN_TYPES: Final = frozenset({"contract", "policy"})
_PRICE_CHANGE: Final = "price_change"

# Turnus des Vertrags im Vokabular der Dokumentfelder (ContractFields.interval).
_INTERVALS: Final[dict[str, str]] = {
    "weekly": "weekly",
    "monthly": "monthly",
    "quarterly": "quarterly",
    "semiannual": "half_yearly",
    "yearly": "yearly",
}


# ---------------------------------------------------------------- Werte


def _eur(minor: int) -> str:
    value = abs(int(minor))
    body = f"{value // 100:,}".replace(",", ".") + f",{value % 100:02d} €"
    return f"-{body}" if minor < 0 else body


def _german(day: date) -> str:
    return day.strftime("%d.%m.%Y")


def _int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return None


def _date(value: Any) -> date | None:
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        try:
            return date.fromisoformat(value.strip())
        except ValueError:
            return None
    return None


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) and value.strip() else None


def _flag(value: Any) -> bool | None:
    return value if isinstance(value, bool) else None


def _iso(value: date | None) -> str | None:
    return value.isoformat() if value is not None else None


def same_amount(expected: int, actual: int) -> bool:
    """Gleicher Preis? Toleranz der Preisstufen des Vertragsabgleichs
    (amount_tolerance_minor - dieselbe Bandbreite, mit der plan_amount_stages
    die Bank-Treppe bildet)."""
    return abs(abs(actual) - abs(expected)) <= amount_tolerance_minor(expected)


# ---------------------------------------------------------------- Dokumente


@dataclass(frozen=True)
class _Read:
    """Ein verknuepftes Dokument mit seiner juengsten Extraktion."""

    document: HouseholdDocument
    extraction: HouseholdDocumentExtraction | None
    # Verwendbare Felder: bestaetigt, sonst vorgeschlagen; None = nicht ausgelesen.
    values: dict[str, Any] | None
    confirmed: bool

    def value(self, field: str) -> Any:
        return (self.values or {}).get(field)

    @property
    def as_of(self) -> date:
        """Stand des Betrags: bei einer Preisanpassung "neuer Preis ab"
        (start_date), sonst das Dokumentdatum; ersatzweise Beginn bzw.
        Hochladetag."""
        start = _date(self.value("start_date"))
        if self.document.doc_type == _PRICE_CHANGE:
            first, second = start, self.document.document_date
        else:
            first, second = self.document.document_date, start
        return first or second or self.document.created_at.date()

    @property
    def amount(self) -> int | None:
        return _int(self.value("amount_minor"))


def _usable(extraction: HouseholdDocumentExtraction | None) -> tuple[dict[str, Any] | None, bool]:
    if extraction is None:
        return None, False
    if extraction.status == "confirmed" and extraction.confirmed_fields is not None:
        return dict(extraction.confirmed_fields), True
    if extraction.status == "proposed":
        return dict(extraction.fields), False
    return None, False


async def _reads(session: AsyncSession, household_id: UUID, contract_id: UUID) -> list[_Read]:
    documents = await queries.documents_for_entity(session, household_id, "contract", contract_id)
    reads: list[_Read] = []
    for document in documents:
        if document.doc_type not in FIELD_DOC_TYPES:
            continue
        if document.health_person_id is not None or document.health_suggested:
            # Zusaetzlich zur RLS-Sperre: auch ohne RLS kein Gesundheitsbeleg.
            continue
        try:
            extraction: HouseholdDocumentExtraction | None = await queries.latest_extraction(
                session, household_id, document.id
            )
        except HTTPException:
            extraction = None
        values, confirmed = _usable(extraction)
        reads.append(_Read(document, extraction, values, confirmed))
    return reads


def _main(reads: list[_Read]) -> _Read | None:
    """Neueste gueltige Fassung: nicht abgeloest, ausgelesen, bestaetigt vor
    unbestaetigt, dann nach Stand und Hochladezeit."""
    mains = [read for read in reads if read.document.doc_type in _MAIN_TYPES]
    if not mains:
        return None
    return max(
        mains,
        key=lambda read: (
            not read.document.is_superseded,
            read.values is not None,
            read.confirmed,
            read.as_of,
            read.document.created_at,
        ),
    )


def _evidence(read: _Read, field: str) -> CheckEvidence | None:
    """Fundstelle wie gespeichert (docs/THEA.md 4.5); sie gehoert zu genau dem
    Wert der Extraktion - bei einer Korrektur sucht die Bestaetigung neu."""
    if read.extraction is None:
        return None
    stored = read.extraction.field_evidence
    entry = stored.get(field)
    if not isinstance(entry, dict):
        return None
    rotations: dict[int, int] = {}
    for page in stored.get("_pages") or []:
        if isinstance(page, dict) and _int(page.get("page_number")) is not None:
            rotations[int(page["page_number"])] = _int(page.get("rotation")) or 0
    locations: list[CheckEvidenceLocation] = []
    for location in entry.get("locations") or []:
        if not isinstance(location, dict):
            continue
        page_number = _int(location.get("page_number"))
        box = location.get("box")
        if page_number is None or not isinstance(box, list):
            continue
        if not all(isinstance(item, int | float) and not isinstance(item, bool) for item in box):
            continue
        confidence = location.get("confidence")
        locations.append(
            CheckEvidenceLocation(
                page_number=page_number,
                box=[float(item) for item in box],
                method=_text(location.get("method")),
                confidence=(
                    float(confidence)
                    if isinstance(confidence, int | float) and not isinstance(confidence, bool)
                    else None
                ),
                rotation=rotations.get(page_number),
            )
        )
    return CheckEvidence(
        document_id=read.document.id,
        field=field,
        source=_text(entry.get("source")),
        quote=_text(entry.get("quote")),
        verified=_flag(entry.get("verified")),
        quote_matches_value=_flag(entry.get("quote_matches_value")),
        locations=locations,
    )


def _document_side(read: _Read | None, field: str, value: CheckValue) -> CheckDocumentSide:
    if read is None or read.values is None:
        return CheckDocumentSide()
    return CheckDocumentSide(
        value=value,
        document_id=read.document.id,
        confirmed=read.confirmed,
        evidence=_evidence(read, field) if value is not None else None,
    )


def _not_read_message(read: _Read) -> str:
    document = read.document
    extraction = read.extraction
    if document.status in ("pending", "processing"):
        return "Das Vertragsdokument wird noch gelesen; die Felder fehlen noch."
    if document.status == "failed":
        return "Das Vertragsdokument konnte nicht gelesen werden; die Felder fehlen."
    if extraction is None:
        return "Das Vertragsdokument ist noch nicht ausgelesen."
    if extraction.status == "skipped" and extraction.reason == "ai_disabled":
        return "Die Vertragsfelder wurden nicht ausgelesen (KI ist ausgeschaltet)."
    if extraction.status == "failed":
        return "Das Auslesen der Vertragsfelder ist fehlgeschlagen."
    return "Für das Vertragsdokument liegen keine ausgelesenen Vertragsfelder vor."


# ---------------------------------------------------------------- Felder


def _status(
    document_known: bool, document_value: CheckValue, contract_value: CheckValue
) -> CheckStatus:
    if not document_known:
        return "unknown"
    if document_value is None:
        return "missing_in_document" if contract_value is not None else "unknown"
    if contract_value is None:
        return "missing_in_contract"
    return "match" if document_value == contract_value else "differs"


def _field(
    field: CheckField,
    document: CheckDocumentSide,
    contract_value: CheckValue,
    *,
    document_known: bool,
    bank: CheckBankSide | None = None,
    note: str | None = None,
) -> ContractFieldCheck:
    return ContractFieldCheck(
        field=field,
        document=document,
        contract=CheckContractSide(value=contract_value),
        bank=bank or CheckBankSide(),
        status=_status(document_known, document.value, contract_value),
        note=note,
    )


@dataclass(frozen=True)
class _Timeline:
    """Betragsverlauf laut Dokumenten: gepruefte Fassung plus Preisanpassungen."""

    entries: list[_Read]
    today: date

    @property
    def current(self) -> _Read | None:
        """Was laut Dokumenten heute gilt (letzter Eintrag mit Betrag, der
        nicht in der Zukunft beginnt)."""
        past = [
            entry
            for entry in self.entries
            if entry.amount is not None and entry.as_of <= self.today
        ]
        return past[-1] if past else None

    @property
    def upcoming(self) -> list[_Read]:
        return [
            entry
            for entry in self.entries
            if entry.amount is not None and entry.as_of > self.today
        ]

    def price_change_matches(self, amount: int) -> bool:
        return any(
            entry.document.doc_type == _PRICE_CHANGE
            and entry.amount is not None
            and same_amount(entry.amount, amount)
            for entry in self.entries
        )

    def guarantee(self) -> _Read | None:
        stated = [
            entry for entry in self.entries if _date(entry.value("price_guarantee_until"))
        ]
        return stated[-1] if stated else None


def _amount_check(
    contract: Contract,
    timeline: _Timeline,
    document_known: bool,
    bank_now: ContractAmountStagePlan | None,
    interval_differs: bool,
) -> ContractFieldCheck:
    current = timeline.current
    document_value = current.amount if current is not None else None
    bank = (
        CheckBankSide(value=bank_now.amount_minor, since=bank_now.valid_from)
        if bank_now is not None
        else CheckBankSide()
    )
    notes: list[str] = []
    status: CheckStatus
    if not document_known:
        status = "unknown"
    elif document_value is None:
        # Nur eine kuenftige Preisanpassung: was heute gilt, sagt kein Dokument.
        status = "unknown" if timeline.upcoming else "missing_in_document"
    else:
        contract_ok = same_amount(document_value, contract.amount_minor)
        bank_ok = bank_now is None or same_amount(document_value, bank_now.amount_minor)
        status = "match" if contract_ok and bank_ok else "differs"
        if not contract_ok:
            notes.append(
                f"Vertrag {_eur(contract.amount_minor)} statt {_eur(document_value)} laut Dokument"
            )
        if bank_now is not None and not bank_ok:
            notes.append(
                f"Buchungen seit {_german(bank_now.valid_from)}: {_eur(bank_now.amount_minor)}"
            )
    if interval_differs and document_value is not None:
        notes.append("Turnus weicht ab – Beträge nur bedingt vergleichbar")
    for entry in timeline.upcoming:
        assert entry.amount is not None
        notes.append(f"Laut Dokument ab {_german(entry.as_of)}: {_eur(entry.amount)}")
    if bank_now is None:
        notes.append("Keine zugeordneten Buchungen")
    return ContractFieldCheck(
        field="amount_minor",
        document=_document_side(current, "amount_minor", document_value),
        contract=CheckContractSide(value=contract.amount_minor),
        bank=bank,
        status=status,
        note="; ".join(notes) or None,
    )


# ---------------------------------------------------------------- Pruefung


async def check_contract_documents(
    session: AsyncSession, household_id: UUID, contract_id: UUID, *, today: date
) -> ContractDocumentCheck:
    """Vertragsdokument <-> Vertrag <-> Buchungen je Feld, mit Befunden.

    404 contract_not_found wie die uebrigen Vertragsrouten (fremder Haushalt,
    zusammengefuehrt, unbekannt)."""
    contract = await contract_service.require_contract(session, household_id, contract_id)
    # Gesundheitsbelege und offene Vorschlaege zaehlen nie als Vertragsdokument:
    # das Ergebnis geht auch an Thea. Gilt fuer den Rest der Transaktion.
    await queries.restrict_to_general_documents(session)
    reads = await _reads(session, household_id, contract_id)
    main = _main(reads)
    main_read = main if main is not None and main.values is not None else None
    price_changes = [
        read
        for read in reads
        if read.document.doc_type == _PRICE_CHANGE
        and not read.document.is_superseded
        and read.values is not None
    ]
    entries = sorted(
        [*([main_read] if main_read is not None else []), *price_changes],
        key=lambda read: (read.as_of, read.document.created_at),
    )
    timeline = _Timeline(entries=entries, today=today)
    document_known = bool(entries)
    main_known = main_read is not None

    assigned = await contract_service.load_assigned_transactions(
        session, household_id, contract_id
    )
    stages = contract_service.plan_amount_stages(assigned)
    bank_now = stages[-1] if stages else None
    first_booked = min((item.booked_date for item in assigned), default=None)
    last_booked = max((item.booked_date for item in assigned), default=None)
    expense = contract.direction == "expense"

    # ---- Felder
    contract_interval = _INTERVALS.get(contract.frequency)
    current = timeline.current
    interval_source = (
        current if current is not None and _text(current.value("interval")) else main_read
    )
    document_interval = (
        _text(interval_source.value("interval")) if interval_source is not None else None
    )
    interval_differs = (
        document_interval is not None
        and contract_interval is not None
        and document_interval != contract_interval
    )
    fields: list[ContractFieldCheck] = [
        _amount_check(contract, timeline, document_known, bank_now, interval_differs),
        _field(
            "interval",
            _document_side(interval_source, "interval", document_interval),
            contract_interval,
            document_known=interval_source is not None,
        ),
    ]

    start = _date(main_read.value("start_date")) if main_read else None
    fields.append(
        _field(
            "start_date",
            _document_side(main_read, "start_date", _iso(start)),
            _iso(contract.starts_on),
            document_known=main_known,
            bank=CheckBankSide(value=_iso(first_booked)),
            note=f"Erste zugeordnete Buchung am {_german(first_booked)}" if first_booked else None,
        )
    )
    terms: tuple[tuple[CheckField, int | None], ...] = (
        ("minimum_term_months", contract.min_term_months),
        ("notice_period_days", contract.cancellation_period_days),
    )
    for field, contract_value in terms:
        value = _int(main_read.value(field)) if main_read else None
        fields.append(
            _field(
                field,
                _document_side(main_read, field, value),
                contract_value,
                document_known=main_known,
            )
        )

    deadline = contract_service.compute_term_deadline(contract, today)
    fixed = deadline if deadline is not None and deadline.kind == "fixed_term" else None
    stated_cancellation = _date(main_read.value("next_cancellation_date")) if main_read else None
    cancellation = _field(
        "next_cancellation_date",
        _document_side(main_read, "next_cancellation_date", _iso(stated_cancellation)),
        _iso(fixed.term_ends_on) if fixed else None,
        document_known=main_known,
        note=(
            f"Kündigung muss bis {_german(fixed.deadline_on)} beim Anbieter sein" if fixed else None
        ),
    )
    if stated_cancellation is not None and stated_cancellation < today:
        cancellation = cancellation.model_copy(
            update={
                "status": "unknown",
                "note": "Termin laut Dokument liegt zurück; der Vertrag rechnet ab heute weiter",
            }
        )
    fields.append(cancellation)

    findings: list[ContractCheckFinding] = []

    # ---- Preisgarantie
    guarantee = timeline.guarantee()
    guarantee_until = _date(guarantee.value("price_guarantee_until")) if guarantee else None
    violation: ContractAmountStagePlan | None = None
    guaranteed: int | None = None
    if guarantee is not None and guarantee_until is not None:
        guaranteed = guarantee.amount
        if guaranteed is None:
            before = [
                entry
                for entry in entries
                if entry.amount is not None and entry.as_of <= guarantee.as_of
            ]
            guaranteed = before[-1].amount if before else None
        if expense and guaranteed is not None:
            violation = next(
                (
                    stage
                    for stage in stages
                    if guarantee.as_of <= stage.valid_from <= guarantee_until
                    and stage.amount_minor > guaranteed
                    and not same_amount(guaranteed, stage.amount_minor)
                ),
                None,
            )
    guarantee_status: CheckStatus
    if guarantee_until is None:
        guarantee_status = "unknown"
        guarantee_note = None
    elif violation is not None:
        guarantee_status = "differs"
        guarantee_note = (
            f"Erhöhung auf {_eur(violation.amount_minor)} ab {_german(violation.valid_from)} "
            "während der Preisgarantie"
        )
    elif not stages:
        guarantee_status = "unknown"
        guarantee_note = "Keine zugeordneten Buchungen"
    else:
        guarantee_status = "match"
        guarantee_note = (
            "Preisgarantie läuft noch; keine Erhöhung in den Buchungen"
            if guarantee_until >= today
            else "Keine Erhöhung während der Preisgarantie"
        )
    fields.append(
        ContractFieldCheck(
            field="price_guarantee_until",
            document=_document_side(guarantee, "price_guarantee_until", _iso(guarantee_until)),
            contract=CheckContractSide(),
            bank=(
                CheckBankSide(value=bank_now.amount_minor, since=bank_now.valid_from)
                if bank_now is not None and guarantee_until is not None
                else CheckBankSide()
            ),
            status=guarantee_status if document_known else "unknown",
            note=guarantee_note,
        )
    )

    # ---- Befunde
    if main is None:
        findings.append(
            ContractCheckFinding(
                code="no_document",
                message="Mit dem Vertrag ist kein Vertragsdokument verknüpft.",
            )
        )
    elif main_read is None:
        findings.append(
            ContractCheckFinding(
                code="document_not_read",
                message=_not_read_message(main),
                document_id=main.document.id,
            )
        )

    document_amount = current.amount if current is not None else None
    if bank_now is not None:
        booked = bank_now.amount_minor
        if document_amount is not None and not same_amount(document_amount, booked):
            assert current is not None
            if expense and booked > document_amount and not timeline.price_change_matches(booked):
                findings.append(
                    ContractCheckFinding(
                        code="price_increase_without_document",
                        message=(
                            f"Die Buchungen zeigen seit {_german(bank_now.valid_from)} "
                            f"{_eur(booked)} statt {_eur(document_amount)} laut Dokument; ein "
                            "Preisänderungsschreiben dazu ist nicht verknüpft."
                        ),
                        document_id=current.document.id,
                        document_minor=document_amount,
                        bank_minor=booked,
                        since=bank_now.valid_from,
                    )
                )
            else:
                findings.append(
                    ContractCheckFinding(
                        code="document_amount_differs_from_bookings",
                        message=(
                            f"Laut Dokument {_eur(document_amount)}, die Buchungen zeigen seit "
                            f"{_german(bank_now.valid_from)} {_eur(booked)}."
                        ),
                        document_id=current.document.id,
                        document_minor=document_amount,
                        bank_minor=booked,
                        since=bank_now.valid_from,
                    )
                )
        elif (
            document_amount is None
            and expense
            and len(stages) > 1
            and booked > stages[-2].amount_minor
            and not timeline.price_change_matches(booked)
        ):
            findings.append(
                ContractCheckFinding(
                    code="price_increase_without_document",
                    message=(
                        f"Die Buchungen zeigen seit {_german(bank_now.valid_from)} {_eur(booked)} "
                        f"statt {_eur(stages[-2].amount_minor)}; ein Preisänderungsschreiben "
                        "dazu ist nicht verknüpft."
                    ),
                    document_minor=None,
                    bank_minor=booked,
                    since=bank_now.valid_from,
                )
            )

    if violation is not None and guarantee is not None and guarantee_until is not None:
        findings.append(
            ContractCheckFinding(
                code="price_guarantee_active_but_increase",
                message=(
                    f"Laut Dokument gilt eine Preisgarantie bis {_german(guarantee_until)}"
                    + (f" ({_eur(guaranteed)})" if guaranteed is not None else "")
                    + f"; die Buchungen zeigen ab {_german(violation.valid_from)} "
                    f"{_eur(violation.amount_minor)}."
                ),
                document_id=guarantee.document.id,
                document_minor=guaranteed,
                bank_minor=violation.amount_minor,
                since=violation.valid_from,
            )
        )

    for entry in entries:
        if not entry.confirmed:
            findings.append(
                ContractCheckFinding(
                    code="document_unconfirmed",
                    message=(
                        "Die ausgelesenen Felder der Preisanpassung sind noch nicht bestätigt."
                        if entry.document.doc_type == _PRICE_CHANGE
                        else "Die ausgelesenen Felder des Vertragsdokuments sind noch nicht "
                        "bestätigt."
                    ),
                    document_id=entry.document.id,
                )
            )

    if fixed is not None and 0 <= fixed.days_left <= contract_service._TERM_SOON_DAYS:
        findings.append(
            ContractCheckFinding(
                code="notice_deadline_upcoming",
                message=(
                    f"Kündigung muss bis {_german(fixed.deadline_on)} beim Anbieter sein "
                    f"(wirksam zum {_german(fixed.term_ends_on)}); noch {fixed.days_left} Tage."
                ),
                deadline_on=fixed.deadline_on,
                term_ends_on=fixed.term_ends_on,
                days_left=fixed.days_left,
            )
        )

    # ---- Dokumente in zeitlicher Folge
    main_id = main.document.id if main is not None else None
    price_change_ids = {read.document.id for read in price_changes}

    def role(read: _Read) -> DocumentRole:
        if read.document.id == main_id:
            return "main"
        if read.document.id in price_change_ids:
            return "price_change"
        return "other"

    documents = [
        CheckDocument(
            document_id=read.document.id,
            title=read.document.title,
            doc_type=cast(DocType, read.document.doc_type),
            document_date=read.document.document_date,
            status=read.document.status,
            is_superseded=read.document.is_superseded,
            role=role(read),
            extraction_status=read.extraction.status if read.extraction else None,
            extraction_reason=read.extraction.reason if read.extraction else None,
            confirmed=read.confirmed,
            effective_from=read.as_of,
            amount_minor=read.amount,
        )
        for read in sorted(reads, key=lambda read: (read.as_of, read.document.created_at))
    ]

    return ContractDocumentCheck(
        contract_id=contract.id,
        contract_name=contract.name,
        direction=contract.direction,
        checked_on=today,
        main_document_id=main_id,
        documents=documents,
        bank=CheckBank(
            stages=[
                CheckBankStage(
                    amount_minor=stage.amount_minor,
                    valid_from=stage.valid_from,
                    valid_to=stage.valid_to,
                    transaction_count=stage.transaction_count,
                )
                for stage in stages
            ],
            transaction_count=len(assigned),
            first_booked_on=first_booked,
            last_booked_on=last_booked,
        ),
        fields=fields,
        findings=findings,
    )
