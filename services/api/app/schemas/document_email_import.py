"""Preview and explicitly confirmed import of attachments from a saved EML."""

from datetime import date
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field


class EmailAttachmentPreview(BaseModel):
    index: int
    filename: str
    size_bytes: int
    mime_type: str | None = None
    supported: bool
    error: str | None = None


class DocumentEmailPreview(BaseModel):
    message_sha256: str
    subject: str | None = None
    message_date: date | None = None
    attachments: list[EmailAttachmentPreview] = Field(default_factory=list)


class EmailAttachmentResult(BaseModel):
    index: int
    filename: str
    status: Literal["imported", "duplicate", "failed"]
    document_id: UUID | None = None
    error: str | None = None


class DocumentEmailImportResult(BaseModel):
    attachments: list[EmailAttachmentResult]
