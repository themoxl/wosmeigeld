"""Seitenbezogene Wissenssuche im Haushalts-DMS (keine Gesundheitsbelege)."""

from datetime import date
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

PassageMode = Literal["lexical", "hybrid"]
PassageSource = Literal["lexical", "semantic", "both"]
SemanticStatus = Literal["not_requested", "not_configured", "used", "empty", "unavailable"]


class DocumentPassageHit(BaseModel):
    document_id: UUID
    title: str
    page: int
    snippet: str
    document_date: date | None
    is_superseded: bool
    source: PassageSource


class DocumentPassageResults(BaseModel):
    items: list[DocumentPassageHit]
    mode: PassageMode
    semantic_status: SemanticStatus
    scan_capped: bool = False
    offset: int = 0
    has_more: bool = False


class DocumentEmbeddingStatus(BaseModel):
    configured: bool
    eligible_pages: int = 0
    indexed_pages: int = 0
    oversized_pages: int = 0


class DocumentEmbeddingIndexRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    collection_id: UUID | None = None
    pages: int = Field(default=4, ge=1, le=4)


class DocumentEmbeddingIndexResult(BaseModel):
    indexed_pages: int
    indexed_passages: int
    skipped_changed_pages: int = 0
    has_more: bool
