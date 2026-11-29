"""Explizit bestaetigte Erinnerungen aus Haushaltsdokumenten."""

from __future__ import annotations

from datetime import date, datetime
from typing import Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

ReminderKind = Literal["payment", "cancellation", "warranty", "validity", "submission", "other"]
ReminderStatus = Literal["open", "done", "dismissed"]


class DocumentReminderProposal(BaseModel):
    key: str
    title: str
    kind: ReminderKind
    due_on: date
    source_page: int = Field(ge=1, le=500)
    source_quote: str


class DocumentReminderProposals(BaseModel):
    items: list[DocumentReminderProposal]
    truncated: bool = False


class DocumentReminderCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_id: UUID
    title: str = Field(min_length=1, max_length=160)
    kind: ReminderKind = "other"
    due_on: date
    note: str | None = Field(default=None, max_length=500)

    @field_validator("title")
    @classmethod
    def valid_title(cls, title: str) -> str:
        title = title.strip()
        if not title or not title.isprintable():
            raise ValueError("Ein druckbarer Titel ist erforderlich.")
        return title


class DocumentReminderConfirm(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_id: UUID
    proposal_key: str = Field(pattern=r"^[0-9a-f]{64}$")


class DocumentReminderUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: ReminderStatus
    expected_updated_at: datetime

    @model_validator(mode="after")
    def valid_timestamp(self) -> Self:
        if self.expected_updated_at.tzinfo is None:
            raise ValueError("Der Versionszeitpunkt braucht eine Zeitzone.")
        return self


class DocumentReminder(BaseModel):
    id: UUID
    document_id: UUID
    document_title: str
    title: str
    kind: ReminderKind
    status: ReminderStatus
    due_on: date
    note: str | None = None
    source: Literal["manual", "ocr"]
    source_page: int | None = None
    source_quote: str | None = None
    created_at: datetime
    updated_at: datetime


class DocumentReminderList(BaseModel):
    items: list[DocumentReminder]
    total: int = Field(ge=0)
    overdue_count: int = Field(ge=0)
    upcoming_count: int = Field(ge=0)
    today: date
    until: date | None = None
