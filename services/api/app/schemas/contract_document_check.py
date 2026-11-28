"""Vertragspruefung: Vertragsdokument <-> Vertrag <-> Buchungen (docs/THEA.md 4.7).

Antwort von `GET /v1/contracts/{contract_id}/document-check`, gerechnet in
`app/services/contract_document_check_service.check_contract_documents` -
deterministisch, ohne Modell. Dieselbe Funktion liest Theas Werkzeug
`contract_document_check`.

Werte je Feld als `int | str | None`: Betraege in Minor Units (Cent), Daten
als `YYYY-MM-DD`, der Turnus im Vokabular der Dokumentfelder (`monthly |
quarterly | half_yearly | yearly`, beim Vertrag zusaetzlich `weekly`).
"""

from __future__ import annotations

from datetime import date
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from app.schemas.household_document import DocType, DocumentStatus, ExtractionStatus

CheckField = Literal[
    "amount_minor",
    "interval",
    "start_date",
    "minimum_term_months",
    "notice_period_days",
    "next_cancellation_date",
    "price_guarantee_until",
]
CheckStatus = Literal["match", "differs", "missing_in_document", "missing_in_contract", "unknown"]
FindingCode = Literal[
    "no_document",
    "document_not_read",
    "document_unconfirmed",
    "price_increase_without_document",
    "document_amount_differs_from_bookings",
    "price_guarantee_active_but_increase",
    "notice_deadline_upcoming",
]
DocumentRole = Literal["main", "price_change", "other"]
CheckValue = int | str | None


class CheckEvidenceLocation(BaseModel):
    """Eine Fundstelle im Format der Haushaltsdokumente (docs/THEA.md 4.5),
    dazu die Drehung der Seite aus `field_evidence._pages`."""

    page_number: int
    box: list[float]
    method: str | None = None
    confidence: float | None = None
    rotation: int | None = None


class CheckEvidence(BaseModel):
    """Fundstelle eines Feldes aus `household_document_extractions.field_evidence`."""

    document_id: UUID
    field: str
    source: str | None = None
    quote: str | None = None
    verified: bool | None = None
    quote_matches_value: bool | None = None
    locations: list[CheckEvidenceLocation] = Field(default_factory=list)


class CheckDocumentSide(BaseModel):
    value: CheckValue = None
    document_id: UUID | None = None
    # None: kein ausgelesenes Dokument; False: Felder nur vorgeschlagen.
    confirmed: bool | None = None
    evidence: CheckEvidence | None = None


class CheckContractSide(BaseModel):
    value: CheckValue = None


class CheckBankSide(BaseModel):
    value: CheckValue = None
    since: date | None = None


class ContractFieldCheck(BaseModel):
    field: CheckField
    document: CheckDocumentSide
    contract: CheckContractSide
    bank: CheckBankSide
    status: CheckStatus
    note: str | None = None


class CheckDocument(BaseModel):
    """Ein mit dem Vertrag verknuepftes Dokument vom Typ contract,
    price_change oder policy."""

    document_id: UUID
    title: str
    doc_type: DocType
    document_date: date | None
    status: DocumentStatus
    is_superseded: bool
    # main = gepruefte Fassung, price_change = Preisanpassung im Verlauf,
    # other = aeltere/abgeloeste oder nicht ausgelesene weitere Fassung.
    role: DocumentRole
    extraction_status: ExtractionStatus | None
    extraction_reason: str | None
    confirmed: bool
    # Ab wann der Betrag gilt (Beginn bzw. "neuer Preis ab"), sonst Dokumentdatum.
    effective_from: date | None
    amount_minor: int | None


class CheckBankStage(BaseModel):
    amount_minor: int
    valid_from: date
    valid_to: date | None
    transaction_count: int


class CheckBank(BaseModel):
    """Preistreppe aus den zugeordneten Buchungen (contract_service.plan_amount_stages)."""

    stages: list[CheckBankStage] = Field(default_factory=list)
    transaction_count: int = 0
    first_booked_on: date | None = None
    last_booked_on: date | None = None


class ContractCheckFinding(BaseModel):
    code: FindingCode
    message: str
    document_id: UUID | None = None
    document_minor: int | None = None
    bank_minor: int | None = None
    since: date | None = None
    deadline_on: date | None = None
    term_ends_on: date | None = None
    days_left: int | None = None


class ContractDocumentCheck(BaseModel):
    contract_id: UUID
    contract_name: str
    direction: Literal["expense", "income"]
    checked_on: date
    main_document_id: UUID | None
    documents: list[CheckDocument]
    bank: CheckBank
    fields: list[ContractFieldCheck]
    findings: list[ContractCheckFinding]
