"""Personenbezogene, virtuelle Ordner fuer private Gesundheitsbelege."""

from datetime import datetime
from typing import Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, computed_field, field_validator, model_validator


class FolderName(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=120)

    @field_validator("name", mode="before")
    @classmethod
    def trim_name(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value


class ReimbursementFolderCreate(FolderName):
    insured_person_id: UUID
    kind: Literal["manual", "smart"] = "manual"
    payer_name: str | None = Field(default=None, min_length=1, max_length=160)

    @field_validator("payer_name", mode="before")
    @classmethod
    def trim_payer(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value

    @model_validator(mode="after")
    def validate_filter(self) -> Self:
        if (self.kind == "smart") != (self.payer_name is not None):
            raise ValueError("Smart folders require exactly one payer-name filter")
        return self


class ReimbursementFolderRename(FolderName):
    # Omitted filter means the old client only renames the folder.
    payer_name: str | None = Field(default=None, min_length=1, max_length=160)

    @field_validator("payer_name", mode="before")
    @classmethod
    def trim_payer(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value


class ReimbursementFolder(BaseModel):
    id: UUID
    insured_person_id: UUID
    name: str
    kind: Literal["manual", "smart"] = "manual"
    payer_name: str | None = None
    created_at: datetime
    updated_at: datetime
    document_ids: list[UUID] = Field(default_factory=list)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def document_count(self) -> int:
        return len(self.document_ids)


class ReimbursementFolderList(BaseModel):
    folders: list[ReimbursementFolder]
    manageable_person_ids: list[UUID]
