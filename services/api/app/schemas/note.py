from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

NoteSource = Literal["web", "mobile", "home_assistant", "thea"]


def _clean(value: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("Die Notiz darf nicht leer sein.")
    return cleaned


class Note(BaseModel):
    id: UUID
    body: str
    source: NoteSource
    created_by: UUID | None
    created_by_label: str | None
    done_at: datetime | None
    created_at: datetime
    updated_at: datetime


class NoteList(BaseModel):
    items: list[Note]
    open_count: int


class NoteCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    body: str = Field(min_length=1, max_length=2000)

    _body = field_validator("body")(_clean)


class NoteUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    body: str | None = Field(default=None, min_length=1, max_length=2000)
    done: bool | None = None

    @field_validator("body")
    @classmethod
    def _body(cls, value: str | None) -> str | None:
        return None if value is None else _clean(value)
