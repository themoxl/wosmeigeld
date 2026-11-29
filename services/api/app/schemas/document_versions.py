"""Read-only version candidates and bounded OCR page comparisons."""

from datetime import date
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from app.schemas.household_document import DocType


class DocumentVersionMeta(BaseModel):
    id: UUID
    title: str
    doc_type: DocType | None
    document_date: date | None
    page_count: int | None


class DocumentVersionSuggestion(DocumentVersionMeta):
    reason: Literal["verified_identity", "same_title_type"]


class DocumentVersionSuggestions(BaseModel):
    candidates: list[DocumentVersionSuggestion] = Field(default_factory=list)


class DocumentComparisonSide(BaseModel):
    document: DocumentVersionMeta
    page_number: int
    page_available: bool
    truncated: bool


class DocumentTextChange(BaseModel):
    kind: Literal["added", "removed", "changed"]
    older_start_line: int
    newer_start_line: int
    older_lines: list[str]
    newer_lines: list[str]


class DocumentVersionComparison(BaseModel):
    older: DocumentComparisonSide
    newer: DocumentComparisonSide
    same_file_content: bool
    compared_text_identical: bool
    unchanged_lines: int
    changes: list[DocumentTextChange] = Field(default_factory=list)
