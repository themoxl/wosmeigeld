"""KI-Ablage im Haushalts-DMS: Schalter, Anfragen, Laeufe und Journal."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.schemas.household_document import AiFilingOutcome

FilingScope = Literal["new", "all"]
AiRunOrigin = Literal["auto", "request", "assistant"]
AiRunStatus = Literal["open", "completed", "failed", "reverted", "partially_reverted"]
AiChangeKind = Literal[
    "title",
    "doc_type",
    "document_date",
    "tags_added",
    "membership_added",
    "membership_removed",
    "collection_created",
    "filed",
    "duplicate_marked",
    "revert",
]
RevertStatus = Literal["applied", "conflict", "skipped"]

# Hoechstens so viele Dokumente je Anfrage (Auswahl, Akte oder Eingang).
FILING_REQUEST_MAX_DOCUMENTS = 500


class DocumentFilingSettings(BaseModel):
    enabled: bool = False
    scope: FilingScope = "new"
    new_folder_share: float = Field(default=0.25, ge=0, le=1)
    enabled_at: datetime | None = None
    # Nur der Owner schaltet um: die Ablage liest im Hintergrund auch
    # Gesundheitsbelege aller Personen.
    can_change: bool = False
    # Dokumente, die auf die Ablage warten (angefragt oder im Umfang).
    pending: int = Field(default=0, ge=0)
    task_id: UUID | None = None


class DocumentFilingSettingsUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool | None = None
    scope: FilingScope | None = None
    new_folder_share: float | None = Field(default=None, ge=0, le=1)


class DocumentFilingRequest(BaseModel):
    """Genau eine Auswahl: Dokumente, eine Akte (samt Unterakten) oder der Eingang."""

    model_config = ConfigDict(extra="forbid")

    document_ids: list[UUID] = Field(default_factory=list, max_length=FILING_REQUEST_MAX_DOCUMENTS)
    collection_id: UUID | None = None
    include_subfolders: bool = True
    inbox: bool = False

    @model_validator(mode="after")
    def one_selection(self) -> Self:
        chosen = sum((bool(self.document_ids), self.collection_id is not None, self.inbox))
        if chosen != 1:
            raise ValueError("Genau eine Auswahl: Dokumente, eine Akte oder der Eingang.")
        return self


class DocumentFilingRequestResult(BaseModel):
    run_id: UUID | None = None
    requested: int = Field(ge=0)
    task_id: UUID | None = None


class DocumentAiChange(BaseModel):
    id: UUID
    run_id: UUID
    seq: int
    kind: AiChangeKind
    document_id: UUID | None = None
    collection_id: UUID | None = None
    before: dict[str, Any] | None = None
    after: dict[str, Any] | None = None
    created_at: datetime
    # Nur bei kind=revert: was beim Zuruecknehmen geschah.
    revert_status: RevertStatus | None = None
    reverts_change_id: UUID | None = None
    # Ist diese Aenderung schon zurueckgenommen (und mit welchem Ergebnis)?
    reverted: RevertStatus | None = None
    document_title: str | None = None
    collection_name: str | None = None


class DocumentAiRun(BaseModel):
    id: UUID
    origin: AiRunOrigin
    status: AiRunStatus
    model_name: str | None = None
    prompt_version: str | None = None
    counts: dict[str, int] = Field(default_factory=dict)
    created_at: datetime
    completed_at: datetime | None = None
    reverted_at: datetime | None = None
    # Sichtbare Aenderungen (ohne Ruecknahmen) und betroffene Dokumente.
    change_count: int = Field(default=0, ge=0)
    open_change_count: int = Field(default=0, ge=0)
    document_count: int = Field(default=0, ge=0)


class DocumentAiRunDetail(DocumentAiRun):
    changes: list[DocumentAiChange] = Field(default_factory=list)


class DocumentAiRunList(BaseModel):
    runs: list[DocumentAiRun]


class DocumentAiFilingState(BaseModel):
    outcome: AiFilingOutcome | None = None
    reason: str | None = None
    run_id: UUID | None = None
    possible_duplicate_of: UUID | None = None
    possible_duplicate_title: str | None = None
    checked_at: datetime | None = None
    changes: list[DocumentAiChange] = Field(default_factory=list)
    can_revert: bool = False


class DocumentAiRevertResult(BaseModel):
    applied: int = Field(ge=0)
    conflicts: int = Field(ge=0)
    skipped: int = Field(ge=0)


class DocumentMoveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_ids: list[UUID] = Field(min_length=1, max_length=FILING_REQUEST_MAX_DOCUMENTS)
    collection_id: UUID
    # Optional: zugleich aus dieser Akte nehmen (verschieben statt hinzufuegen).
    from_collection_id: UUID | None = None


class DocumentMoveSkip(BaseModel):
    document_id: UUID
    reason: str


class DocumentMoveResult(BaseModel):
    moved: int = Field(ge=0)
    unchanged: int = Field(ge=0)
    skipped: list[DocumentMoveSkip] = Field(default_factory=list)
