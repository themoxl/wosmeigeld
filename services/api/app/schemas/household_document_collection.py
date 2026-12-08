"""Akten im Haushalts-DMS: Referenzen oder gespeicherte Filter, als Baum.

Manuelle Akten koennen Unterakten haben, intelligente sind Blaetter. Eine
private Akte (health_person_id) ist nur mit Gesundheitsfreigabe fuer diese
Person sichtbar und nimmt nur deren Belege auf; Unterakten erben das.
"""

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
CollectionOrigin = Literal["user", "ai", "migration"]

# Muss zu household_document_collections_tree_check() in 0001_schema.sql passen.
COLLECTION_MAX_DEPTH = 6
COLLECTION_NAME_MAX_LENGTH = 120
COLLECTION_PAYER_MAX_LENGTH = 160


def clean_collection_name(value: str) -> str:
    value = " ".join(value.split())
    if not value or not value.isprintable():
        raise ValueError("Die Akte braucht einen druckbaren Namen.")
    return value


class _CollectionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    description: str | None = Field(default=None, max_length=1000)
    tag: str | None = Field(default=None, max_length=DOCUMENT_TAG_MAX_LENGTH)
    doc_type: DocType | None = None
    query: str | None = Field(default=None, max_length=200)
    payer_name: str | None = Field(default=None, max_length=COLLECTION_PAYER_MAX_LENGTH)

    @field_validator("description", "query", "payer_name")
    @classmethod
    def strip_optional(cls, value: str | None) -> str | None:
        return (value.strip() or None) if value is not None else None

    @field_validator("tag")
    @classmethod
    def normalize_tag(cls, value: str | None) -> str | None:
        return normalize_document_tag(value) if value is not None else None


class HouseholdDocumentCollectionCreate(_CollectionInput):
    name: str = Field(min_length=1, max_length=COLLECTION_NAME_MAX_LENGTH)
    kind: CollectionKind
    parent_id: UUID | None = None
    # Nur beim Anlegen; danach unveraenderlich (Unterakten erben).
    health_person_id: UUID | None = None
    reimbursement_source: bool = False

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        return clean_collection_name(value)

    @model_validator(mode="after")
    def validate_filters(self) -> Self:
        has_filter = any((self.tag, self.doc_type, self.query, self.payer_name))
        if self.kind == "manual" and has_filter:
            raise ValueError("Eine manuelle Akte hat keine Filter.")
        if self.kind == "smart" and not has_filter:
            raise ValueError("Eine intelligente Akte braucht mindestens einen Filter.")
        if self.kind == "smart" and self.reimbursement_source:
            raise ValueError("Nur manuelle Akten koennen Quelle fuer Erstattungen sein.")
        if self.payer_name and self.health_person_id is None:
            raise ValueError("Ein Kostentraegerfilter gibt es nur in privaten Akten.")
        return self


class HouseholdDocumentCollectionUpdate(_CollectionInput):
    # Fehlende Felder bleiben erhalten, null leert die optionalen Angaben;
    # parent_id null verschiebt auf die oberste Ebene.
    name: str | None = Field(default=None, min_length=1, max_length=COLLECTION_NAME_MAX_LENGTH)
    kind: CollectionKind | None = None
    parent_id: UUID | None = None
    reimbursement_source: bool | None = None


class CollectionPathItem(BaseModel):
    id: UUID
    name: str


class HouseholdDocumentCollection(HouseholdDocumentCollectionCreate):
    id: UUID
    created_at: datetime
    updated_at: datetime
    # Direkte Dokumente; total_count zaehlt Unterakten mit (ohne Duplikate).
    document_count: int = Field(ge=0)
    total_count: int = Field(default=0, ge=0)
    origin: CollectionOrigin = "user"
    health_person_name: str | None = None
    # Vorfahren von oben nach unten, ohne die Akte selbst.
    path: list[CollectionPathItem] = Field(default_factory=list)
    child_count: int = Field(default=0, ge=0)


class ReimbursementSourcesUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    collection_ids: list[UUID] = Field(default_factory=list, max_length=100)
