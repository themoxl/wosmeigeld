"""Alte personenbezogene Belegordner - nur noch lesend (jetzt DMS-Akten)."""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, computed_field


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
