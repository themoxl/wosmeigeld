"""Editable drafts derived from an existing household document."""

from decimal import Decimal
from typing import Annotated
from uuid import UUID

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints


def _printable_line(value: str) -> str:
    if not value.isprintable():
        raise ValueError("Text must be printable")
    return value


def _printable_text(value: str) -> str:
    if any(not char.isprintable() and char not in "\n\r\t" for char in value):
        raise ValueError("Text must be printable")
    return value


RecipeName = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=160),
    AfterValidator(_printable_line),
]
RecipeUnit = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=40),
    AfterValidator(_printable_line),
]
RecipePreparation = Annotated[
    str,
    StringConstraints(strip_whitespace=True, max_length=12_000),
    AfterValidator(_printable_text),
]


class RecipeIngredientDraft(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: RecipeName
    # Match dish_ingredients.quantity (numeric(10,2)); no substitute for missing amounts.
    quantity: Decimal | None = Field(gt=0, max_digits=10, decimal_places=2)
    unit: RecipeUnit | None


class RecipeDraft(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: RecipeName
    servings: Annotated[int, Field(strict=True, ge=1, le=100)] | None
    preparation: RecipePreparation | None
    ingredients: list[RecipeIngredientDraft] = Field(min_length=1, max_length=40)


class RecipeDocumentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_id: UUID


class RecipeDocumentSuggestion(BaseModel):
    document_id: UUID
    document_title: str
    source_pages: list[int]
    partial_source: bool
    recipe: RecipeDraft | None


class RecipeDocumentImport(RecipeDocumentInput):
    # Unlike the model proposal, the confirmed draft must specify servings.
    name: RecipeName
    servings: Annotated[int, Field(strict=True, ge=1, le=100)]
    preparation: RecipePreparation | None
    ingredients: list[RecipeIngredientDraft] = Field(min_length=1, max_length=40)
