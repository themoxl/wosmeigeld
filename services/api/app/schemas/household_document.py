"""Schemas des Haushalts-DMS (/v1/documents).

Getrennt von app/schemas/reimbursements.py: Gesundheitsbelege haengen an einer
versicherten Person, Haushaltsdokumente am ganzen Haushalt.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any, Literal, get_args
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

DocType = Literal[
    "contract",
    "price_change",
    "policy",
    "invoice",
    "receipt",
    "statement",
    "tax",
    "payslip",
    "utility_bill",
    "other",
]
DocTypeSource = Literal["user", "rule", "model"]
DocumentStatus = Literal["pending", "processing", "ready", "failed"]
EntityType = Literal[
    "contract",
    "transaction",
    "insurance_policy",
    "insurance_claim",
    "asset",
    "project",
    "debt",
]
ExtractionStatus = Literal["skipped", "proposed", "failed", "confirmed"]
ContractInterval = Literal["monthly", "quarterly", "half_yearly", "yearly"]

DOC_TYPES: tuple[str, ...] = get_args(DocType)
ENTITY_TYPES: tuple[str, ...] = get_args(EntityType)
# Nur fuer diese Typen werden Vertragsfelder ausgelesen.
FIELD_DOC_TYPES: frozenset[str] = frozenset({"contract", "price_change", "policy"})


class HouseholdDocument(BaseModel):
    id: UUID
    title: str
    doc_type: DocType | None
    doc_type_source: DocTypeSource | None
    original_filename: str
    mime_type: str
    size_bytes: int
    sha256: str
    page_count: int | None
    status: DocumentStatus
    error: str | None
    document_date: date | None
    notes: str | None
    supersedes_id: UUID | None
    uploaded_by: UUID | None
    processed_at: datetime | None
    created_at: datetime
    updated_at: datetime
    # Es gibt ein neueres Dokument, das dieses ablöst (supersedes_id zeigt hierher).
    is_superseded: bool = False
    link_count: int = 0


class HouseholdDocumentListItem(HouseholdDocument):
    # Nur bei einer Suche (q) gesetzt.
    search_rank: float | None = None
    search_snippet: str | None = None
    search_pages: list[int] = Field(default_factory=list)


class HouseholdDocumentList(BaseModel):
    items: list[HouseholdDocumentListItem]
    total: int
    limit: int
    offset: int


class HouseholdDocumentRef(BaseModel):
    id: UUID
    title: str
    status: DocumentStatus
    created_at: datetime


class HouseholdDocumentLink(BaseModel):
    id: UUID
    document_id: UUID
    entity_type: EntityType
    entity_id: UUID
    role: str | None
    # Anzeigename des Ziels, unter den Rechten des Lesenden gelesen. None, wenn
    # das Ziel fuer ihn nicht sichtbar ist.
    entity_label: str | None
    created_by: UUID | None
    created_at: datetime


class HouseholdDocumentLinkCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    entity_type: EntityType
    entity_id: UUID
    role: str | None = Field(default=None, min_length=1, max_length=60)


class HouseholdDocumentPage(BaseModel):
    page_number: int
    method: str
    rotation: int
    width: float | None
    height: float | None
    word_count: int
    warnings: list[str] = Field(default_factory=list)


class HouseholdDocumentDetail(HouseholdDocument):
    links: list[HouseholdDocumentLink] = Field(default_factory=list)
    # Andere Dokumente des Haushalts mit identischem Inhalt (sha256).
    duplicates: list[HouseholdDocumentRef] = Field(default_factory=list)
    superseded_by: list[HouseholdDocumentRef] = Field(default_factory=list)
    pages: list[HouseholdDocumentPage] = Field(default_factory=list)


class HouseholdDocumentUpload(BaseModel):
    document: HouseholdDocumentDetail
    # True, wenn derselbe Inhalt schon im Haushalt liegt. Das neue Dokument
    # wird trotzdem angelegt - gemeldet, nicht zusammengefuehrt.
    duplicate: bool = False
    duplicates: list[HouseholdDocumentRef] = Field(default_factory=list)


class HouseholdDocumentUpdate(BaseModel):
    """Teilaenderung. Fehlende Felder bleiben; ausdruecklich `null` leert
    document_date, notes und supersedes_id (title und doc_type nicht)."""

    model_config = ConfigDict(extra="forbid")

    title: str | None = Field(default=None, min_length=1, max_length=200)
    doc_type: DocType | None = None
    document_date: date | None = None
    notes: str | None = Field(default=None, max_length=4000)
    supersedes_id: UUID | None = None


class ContractFields(BaseModel):
    """Vertragsfelder eines Vertrags, einer Preisanpassung oder einer Police.
    Unbekannt ist null."""

    model_config = ConfigDict(extra="forbid")

    provider: str | None = Field(default=None, max_length=160)
    contract_number: str | None = Field(default=None, max_length=80)
    amount_minor: int | None = Field(default=None, ge=0, le=100_000_000_00)
    interval: ContractInterval | None = None
    start_date: date | None = None
    minimum_term_months: int | None = Field(default=None, ge=0, le=600)
    notice_period_days: int | None = Field(default=None, ge=0, le=3650)
    notice_period_text: str | None = Field(default=None, max_length=500)
    price_guarantee_until: date | None = None
    next_cancellation_date: date | None = None


CONTRACT_FIELD_KEYS: tuple[str, ...] = tuple(ContractFields.model_fields)


class HouseholdDocumentExtraction(BaseModel):
    id: UUID
    document_id: UUID
    extractor_version: str
    status: ExtractionStatus
    reason: str | None
    doc_type_guess: DocType | None
    doc_type_source: DocTypeSource | None
    model_name: str | None
    fields: dict[str, Any]
    field_evidence: dict[str, Any]
    warnings: list[str]
    confirmed_fields: dict[str, Any] | None
    corrections: dict[str, Any]
    confirmed_by: UUID | None
    confirmed_at: datetime | None
    created_at: datetime


class HouseholdDocumentExtractionConfirm(BaseModel):
    """Bestaetigung durch den Nutzer: die vollstaendigen Felder, wie sie
    stimmen. Was vom Vorschlag abweicht, steht danach in `corrections`.
    doc_type setzt den Dokumenttyp als Nutzerangabe."""

    model_config = ConfigDict(extra="forbid")

    doc_type: DocType | None = None
    fields: ContractFields = Field(default_factory=ContractFields)


class HouseholdDocumentPageText(BaseModel):
    document_id: UUID
    title: str
    doc_type: DocType | None
    page_number: int
    page_count: int
    method: str
    text: str


class HouseholdDocumentSearchHit(BaseModel):
    document: HouseholdDocument
    rank: float | None
    snippet: str | None
    pages: list[int] = Field(default_factory=list)
