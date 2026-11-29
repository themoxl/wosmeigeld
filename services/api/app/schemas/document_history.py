"""Kleine, anfuegende DMS-Metadaten-Historie (keine Dokumentinhalte)."""

from datetime import date, datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

DocumentHistoryEventType = Literal[
    "document_created",
    "document_updated",
    "document_deleted",
    "link_added",
    "link_removed",
    "link_changed",
    "collection_added",
    "collection_removed",
    "collection_changed",
    "reminder_created",
    "reminder_updated",
    "reminder_deleted",
]


class DocumentHistoryFacts(BaseModel):
    fields: list[str] = Field(default_factory=list)
    status_before: str | None = None
    status_after: str | None = None
    filed_before: bool | None = None
    filed_after: bool | None = None
    doc_type_before: str | None = None
    doc_type_after: str | None = None
    date_before: date | None = None
    date_after: date | None = None
    target_type: str | None = None
    target_id: UUID | None = None
    previous_target_type: str | None = None
    previous_target_id: UUID | None = None
    collection_id: UUID | None = None
    previous_collection_id: UUID | None = None
    reminder_id: UUID | None = None
    reminder_kind: str | None = None


class DocumentHistoryEvent(BaseModel):
    id: UUID
    document_id: UUID
    actor_user_id: UUID | None
    event: DocumentHistoryEventType
    facts: DocumentHistoryFacts
    created_at: datetime


class DocumentHistoryList(BaseModel):
    items: list[DocumentHistoryEvent]
    total: int = Field(ge=0)
    limit: int = Field(ge=1)
    offset: int = Field(ge=0)
