"""Schemas des Haushalts-DMS (/v1/documents).

Getrennt von app/schemas/reimbursements.py: Gesundheitsbelege haengen an einer
versicherten Person, Haushaltsdokumente am ganzen Haushalt.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import date, datetime
from typing import Annotated, Any, Literal, Self, get_args
from unicodedata import normalize
from uuid import UUID

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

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
DocumentSort = Literal[
    "uploaded_desc",
    "uploaded_asc",
    "document_date_desc",
    "document_date_asc",
    "title_asc",
    "title_desc",
]
DocumentLinkState = Literal["linked", "unlinked"]
DocumentReviewState = Literal["inbox", "filed"]
# Allgemeine Dokumente, Gesundheitsbelege (samt offener Vorschlaege) oder alle.
DocumentArea = Literal["all", "general", "health"]
# Duplikate (duplicate_of_id gesetzt) ausblenden, nur sie zeigen oder alle.
DocumentDuplicates = Literal["hide", "only", "include"]
TitleSource = Literal["file", "user", "model"]
DateSource = Literal["user", "rule", "model"]
AiFilingOutcome = Literal["requested", "applied", "no_change", "skipped", "failed", "reverted"]
EntityType = Literal[
    "contract",
    "transaction",
    "insurance_policy",
    "insurance_claim",
    "asset",
    "project",
    "debt",
    "dish",
    "funding_program_version",
]
ExtractionStatus = Literal["skipped", "proposed", "failed", "confirmed"]
ContractInterval = Literal["monthly", "quarterly", "half_yearly", "yearly"]

DOC_TYPES: tuple[str, ...] = get_args(DocType)
ENTITY_TYPES: tuple[str, ...] = get_args(EntityType)
# Nur fuer diese Typen werden Vertragsfelder ausgelesen.
FIELD_DOC_TYPES: frozenset[str] = frozenset({"contract", "price_change", "policy"})
DOCUMENT_TAG_LIMIT = 20
DOCUMENT_TAG_MAX_LENGTH = 48
DOCUMENT_REVIEW_BATCH_LIMIT = 100


def normalize_document_tag(value: str) -> str:
    tag = normalize("NFC", " ".join(value.split()))
    if not tag or len(tag) > DOCUMENT_TAG_MAX_LENGTH or not tag.isprintable():
        raise ValueError(f"Ein Tag braucht 1 bis {DOCUMENT_TAG_MAX_LENGTH} druckbare Zeichen.")
    return tag


def normalize_document_tags(values: Iterable[str]) -> list[str]:
    tags: dict[str, str] = {}
    for value in values:
        tag = normalize_document_tag(value)
        tags.setdefault(tag.lower(), tag)
    return list(tags.values())


DocumentTags = Annotated[
    list[str],
    Field(max_length=DOCUMENT_TAG_LIMIT),
    AfterValidator(normalize_document_tags),
]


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
    tags: list[str] = Field(default_factory=list)
    supersedes_id: UUID | None
    uploaded_by: UUID | None
    processed_at: datetime | None
    # NULL = Eingang, unabhaengig von OCR oder bestaetigten Vertragsfeldern.
    filed_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
    # Es gibt ein neueres Dokument, das dieses ablöst (supersedes_id zeigt hierher).
    is_superseded: bool = False
    link_count: int = 0
    # Gesundheitsbeleg dieser Person: sichtbar nur mit Gesundheitsfreigabe,
    # nie im Export, in Home Assistant oder im Embedding-Index.
    health_person_id: UUID | None = None
    health_person_name: str | None = None
    # Die Erkennung haelt das Dokument fuer einen Gesundheitsbeleg, ist sich
    # aber nicht sicher; der Nutzer entscheidet.
    health_suggested: bool = False
    health_suggested_person_id: UUID | None = None
    # Belegart laut Erkennung (benefit_statement, invoice, ...), falls bekannt.
    health_document_type: str | None = None
    # Der Erstattungsbeleg zu diesem Dokument, falls es dort gefuehrt wird.
    reimbursement_document_id: UUID | None = None
    # Darf der Nutzer das Dokument aendern? Bei Gesundheitsbelegen nur mit
    # Verwaltungsfreigabe der Person.
    can_edit: bool = True
    # Wer den Titel gesetzt hat (file, user, model); null bei aelteren Dokumenten.
    title_source: TitleSource | None = None
    document_date_source: DateSource | None = None
    # Duplikat dieses Originals (in Listen ausgeblendet). Der Titel bleibt
    # leer, wenn das Original fuer den Nutzer unsichtbar ist.
    duplicate_of_id: UUID | None = None
    duplicate_of_title: str | None = None
    # Stand der KI-Ablage fuer dieses Dokument, falls sie es schon gesehen hat.
    ai_filing: AiFilingOutcome | None = None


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


class HouseholdDocumentSummary(BaseModel):
    total: int
    inbox: int
    inbox_ready: int
    inbox_waiting: int
    inbox_failed: int
    failed: int
    # Offene Vorschlaege "moeglicher Gesundheitsbeleg".
    health_suggested: int = 0
    # Als Duplikat ausgeblendete Dokumente.
    duplicates: int = 0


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
    # Die Foerderversion gehoert zu einem Programm. Die Programm-ID erlaubt
    # eine genaue Navigation, ohne die Verknuepfung selbst umzudeuten.
    entity_parent_id: UUID | None = None
    created_by: UUID | None
    created_at: datetime


class HouseholdDocumentHealthPerson(BaseModel):
    person_id: UUID


class HouseholdDocumentLinkCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    entity_type: EntityType
    entity_id: UUID
    role: str | None = Field(default=None, min_length=1, max_length=60)


class HouseholdDocumentFilingLinkSuggestion(BaseModel):
    entity_type: Literal["contract", "insurance_policy", "transaction"]
    entity_id: UUID
    entity_label: str
    reason: Literal["policy_number", "provider", "invoice_match"]


class HouseholdDocumentFilingCollectionSuggestion(BaseModel):
    collection_id: UUID
    collection_name: str
    reason: Literal["tag", "title", "text", "rule"]


class HouseholdDocumentHealthCandidate(BaseModel):
    person_id: UUID
    display_name: str


class HouseholdDocumentFilingHealthSuggestion(BaseModel):
    """Moeglicher Gesundheitsbeleg. candidates enthaelt nur Personen, deren
    Belege der Nutzer verwalten darf; person_id ist die Vorauswahl."""

    person_id: UUID | None = None
    candidates: list[HouseholdDocumentHealthCandidate] = Field(default_factory=list)
    document_type: str | None = None


class HouseholdDocumentFilingSuggestions(BaseModel):
    """Schnelle Vorschlaege aus bereits gelesenen Daten, ohne Modellaufruf."""

    title: str | None = None
    tags: DocumentTags = Field(default_factory=list)
    link: HouseholdDocumentFilingLinkSuggestion | None = None
    collections: list[HouseholdDocumentFilingCollectionSuggestion] = Field(default_factory=list)
    health_person: HouseholdDocumentFilingHealthSuggestion | None = None


class HouseholdDocumentReviewChanges(BaseModel):
    """Explizit ausgewaehlte Vorschlaege, zusammen mit der Ablage gespeichert."""

    model_config = ConfigDict(extra="forbid")

    expected_updated_at: datetime
    title: str | None = Field(default=None, min_length=1, max_length=200)
    add_tags: DocumentTags = Field(default_factory=list)
    link: HouseholdDocumentLinkCreate | None = None
    collection_ids: list[UUID] = Field(default_factory=list, max_length=10)
    # Nur auf ausdrueckliche Auswahl: als Gesundheitsbeleg dieser Person ablegen.
    health_person_id: UUID | None = None


class HouseholdDocumentReviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_ids: list[UUID] = Field(min_length=1, max_length=DOCUMENT_REVIEW_BATCH_LIMIT)
    state: DocumentReviewState
    changes: HouseholdDocumentReviewChanges | None = None

    @model_validator(mode="after")
    def changes_only_for_one_document(self) -> Self:
        if self.changes is not None and (self.state != "filed" or len(self.document_ids) != 1):
            raise ValueError("Ablagevorschläge können nur für ein Dokument übernommen werden.")
        return self


class HouseholdDocumentReviewItem(BaseModel):
    id: UUID
    filed_at: datetime | None
    updated_at: datetime
    title: str
    tags: list[str]


class HouseholdDocumentReviewResult(BaseModel):
    items: list[HouseholdDocumentReviewItem]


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
    """Teilaenderung. Fehlende Felder bleiben erhalten. Ein leeres Array
    leert die Tags. Bei document_date, notes und supersedes_id leert null."""

    model_config = ConfigDict(extra="forbid")

    title: str | None = Field(default=None, min_length=1, max_length=200)
    doc_type: DocType | None = None
    document_date: date | None = None
    notes: str | None = Field(default=None, max_length=4000)
    tags: DocumentTags = Field(default_factory=list)
    supersedes_id: UUID | None = None


class HouseholdDocumentMetadataSuggestion(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str | None = Field(default=None, min_length=1, max_length=200)
    doc_type: DocType | None = None
    document_date: date | None = None
    tags: DocumentTags = Field(default_factory=list)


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
