"""Virtuelle Sammlungen im Haushalts-DMS: Referenzen oder gespeicherte Filter."""

from __future__ import annotations

from datetime import datetime
from typing import Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.schemas.household_document import (
    DOCUMENT_TAG_MAX_LENGTH,
    DocType,
    normalize_document_tag,
)

CollectionKind = Literal["manual", "smart"]


class _CollectionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    description: str | None = Field(default=None, max_length=1000)
    tag: str | None = Field(default=None, max_length=DOCUMENT_TAG_MAX_LENGTH)
    doc_type: DocType | None = None
    query: str | None = Field(default=None, max_length=200)

    @field_validator("description", "query")
    @classmethod
    def strip_optional(cls, value: str | None) -> str | None:
        return (value.strip() or None) if value is not None else None

    @field_validator("tag")
    @classmethod
    def normalize_tag(cls, value: str | None) -> str | None:
        return normalize_document_tag(value) if value is not None else None


class HouseholdDocumentCollectionCreate(_CollectionInput):
    name: str = Field(min_length=1, max_length=120)
    kind: CollectionKind

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        value = value.strip()
        if not value or not value.isprintable():
            raise ValueError("Die Sammlung braucht einen druckbaren Namen.")
        return value

    @model_validator(mode="after")
    def validate_filters(self) -> Self:
        has_filter = any((self.tag, self.doc_type, self.query))
        if self.kind == "manual" and has_filter:
            raise ValueError("Eine manuelle Sammlung hat keine Filter.")
        if self.kind == "smart" and not has_filter:
            raise ValueError("Eine intelligente Sammlung braucht mindestens einen Filter.")
        return self


class HouseholdDocumentCollectionUpdate(_CollectionInput):
    # Fehlende Felder bleiben erhalten, null leert die optionalen Angaben.
    name: str | None = Field(default=None, min_length=1, max_length=120)
    kind: CollectionKind | None = None


class HouseholdDocumentCollection(HouseholdDocumentCollectionCreate):
    id: UUID
    created_at: datetime
    updated_at: datetime
    document_count: int = Field(ge=0)
