"""Kleine verlinkte Trefferlisten fuer die globale, haushaltsgebundene Suche."""

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

SearchScope = Literal[
    "all",
    "documents",
    "contracts",
    "transactions",
    "insurance",
    "projects",
    "funding",
    "assets",
    "dishes",
    "accounts",
    "goals",
]
SearchKind = Literal[
    "document",
    "collection",
    "contract",
    "transaction",
    "insurance_policy",
    "insurance_claim",
    "project",
    "funding_program",
    "asset",
    "debt_plan",
    "dish",
    "account",
    "goal",
]


class GlobalSearchHit(BaseModel):
    id: UUID
    kind: SearchKind
    title: str
    subtitle: str | None = None
    path: str


class GlobalSearchGroup(BaseModel):
    kind: SearchKind
    items: list[GlobalSearchHit] = Field(default_factory=list)
    has_more: bool = False


class GlobalSearchResult(BaseModel):
    query: str
    scope: SearchScope
    groups: list[GlobalSearchGroup] = Field(default_factory=list)
