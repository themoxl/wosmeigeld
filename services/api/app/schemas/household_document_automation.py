"""Explizite Ablageregeln: ein Vorschlag ist noch keine Änderung."""

from datetime import datetime
from typing import Annotated, Self
from uuid import UUID

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

from app.schemas.household_document import DocType, DocumentTags, normalize_document_tag

AUTOMATION_BATCH_LIMIT = 50
AUTOMATION_RULE_LIMIT = 100


def _trim(value: str) -> str:
    value = " ".join(value.split())
    if not value or not value.isprintable():
        raise ValueError("Ein Text darf nicht leer sein.")
    return value


RuleName = Annotated[str, Field(max_length=120), AfterValidator(_trim)]
RulePhrase = Annotated[str, Field(max_length=160), AfterValidator(_trim)]
RuleTag = Annotated[str, Field(max_length=48), AfterValidator(normalize_document_tag)]


class AutomationRuleInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: RuleName
    active: bool = True
    match_doc_type: DocType | None = None
    match_tag: RuleTag | None = None
    match_text: RulePhrase | None = None
    collection_id: UUID | None = None
    add_tags: DocumentTags = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_rule(self) -> Self:
        if self.match_doc_type is None and self.match_tag is None and self.match_text is None:
            raise ValueError("Mindestens eine Bedingung angeben.")
        if self.collection_id is None and not self.add_tags:
            raise ValueError("Mindestens eine Aktion auswählen.")
        return self


class AutomationRuleUpdate(AutomationRuleInput):
    expected_updated_at: datetime


class AutomationRule(AutomationRuleInput):
    id: UUID
    collection_name: str | None = None
    created_at: datetime
    updated_at: datetime


class AutomationPreviewItem(BaseModel):
    id: UUID
    title: str
    updated_at: datetime
    current_tags: list[str]
    add_tags: list[str]
    add_to_collection: bool
    tag_limit_reached: bool = False


class AutomationPreview(BaseModel):
    rule: AutomationRule
    documents: list[AutomationPreviewItem]
    has_more: bool


class AutomationDocumentVersion(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    updated_at: datetime
    # Auch Mitgliedschaften können sich ohne aktualisierten Dokumentzeitpunkt
    # ändern. Ausgeführt wird deshalb nur die konkret bestätigte Vorschau.
    add_to_collection: bool
    add_tags: DocumentTags


class AutomationApply(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_rule_updated_at: datetime
    documents: list[AutomationDocumentVersion] = Field(
        min_length=1, max_length=AUTOMATION_BATCH_LIMIT
    )

    @model_validator(mode="after")
    def _unique_documents(self) -> Self:
        if len({document.id for document in self.documents}) != len(self.documents):
            raise ValueError("Jedes Dokument darf nur einmal ausgewählt werden.")
        return self


class AutomationApplyResult(BaseModel):
    document_count: int
    collection_count: int
    tags_count: int
