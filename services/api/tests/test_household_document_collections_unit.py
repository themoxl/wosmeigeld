"""Validierung und unveraenderliche Semantik virtueller Sammlungen ohne DB."""

from collections.abc import Coroutine
from typing import Any, TypeVar, cast
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.schemas.household_document_collection import (
    HouseholdDocumentCollectionCreate,
    HouseholdDocumentCollectionUpdate,
)
from app.services import household_document_collection_service as collections
from app.services import household_document_queries as queries

T = TypeVar("T")


def _run_now(coro: Coroutine[Any, Any, T]) -> T:
    try:
        coro.send(None)
    except StopIteration as done:
        return cast(T, done.value)
    finally:
        coro.close()
    raise AssertionError("Unit-Test hat auf echte I/O gewartet")


@pytest.mark.parametrize(
    "payload",
    [
        {"name": "A", "kind": "smart"},
        {"name": "A", "kind": "smart", "query": " "},
        {"name": "A", "kind": "manual", "tag": "KfW"},
        {"name": "A", "kind": "smart", "tag": " "},
        {"name": " ", "kind": "manual"},
        {"name": "A", "kind": "smart", "doc_type": "unbekannt"},
    ],
)
def test_ungueltige_sammlungen(payload: dict[str, str]) -> None:
    with pytest.raises(ValidationError):
        HouseholdDocumentCollectionCreate.model_validate(payload)


def test_eingaben_normalisieren_und_patch_null_unterscheiden() -> None:
    smart = HouseholdDocumentCollectionCreate(
        name="  Sanierung  ", kind="smart", tag=" KfW   Projekt ", query="  Heizung  "
    )
    assert (smart.name, smart.tag, smart.query) == ("Sanierung", "KfW Projekt", "Heizung")
    edit = HouseholdDocumentCollectionUpdate(query=None)
    assert edit.model_dump(exclude_unset=True) == {"query": None}
    assert HouseholdDocumentCollectionUpdate().model_dump(exclude_unset=True) == {}


def test_patch_letzten_filter_entfernen_und_kind_aendern_nicht_erlaubt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = AsyncMock()
    current = HouseholdDocumentCollectionCreate(name="Sanierung", kind="smart", tag="KfW")
    lock = AsyncMock(return_value=current)
    monkeypatch.setattr(collections, "require_collection", lock)
    household_id, collection_id = uuid4(), uuid4()
    for payload, expected in (
        (
            HouseholdDocumentCollectionUpdate(tag=None),
            "household_document_collection_invalid_filters",
        ),
        (
            HouseholdDocumentCollectionUpdate(kind="manual"),
            "household_document_collection_kind_immutable",
        ),
    ):
        with pytest.raises(HTTPException) as exc:
            _run_now(collections.update_collection(session, household_id, collection_id, payload))
        assert exc.value.status_code == 422 and exc.value.detail == expected
        lock.assert_awaited_with(session, household_id, collection_id, lock=True)
        session.execute.assert_not_awaited()


def test_intelligente_sammlung_verbietet_manuelle_verweise(monkeypatch: pytest.MonkeyPatch) -> None:
    session = AsyncMock()
    current = HouseholdDocumentCollectionCreate(name="Sanierung", kind="smart", query="KfW")
    monkeypatch.setattr(collections, "require_collection", AsyncMock(return_value=current))
    for member in (True, False):
        with pytest.raises(HTTPException) as exc:
            _run_now(collections.set_membership(session, uuid4(), uuid4(), uuid4(), member=member))
        assert exc.value.status_code == 422
        assert exc.value.detail == "household_document_collection_smart_membership"
        session.execute.assert_not_awaited()


def test_sammlungsfilter_wird_mit_anderen_dms_filtern_kombiniert() -> None:
    household_id, collection_id = uuid4(), uuid4()
    conditions, params = queries._filters(
        household_id,
        entity_type=None,
        entity_id=None,
        doc_type="invoice",
        status_filter=None,
        q="KfW",
        tag=None,
        link_state=None,
        collection_id=collection_id,
    )
    assert params["collection_id"] == str(collection_id)
    assert params["household_id"] == str(household_id)
    assert "d.doc_type = :doc_type" in conditions
    assert any("d.search_vector @@" in condition for condition in conditions)
    assert any(
        "c.household_id = d.household_id and c.id = :collection_id" in condition
        and collections.membership_sql() in condition
        for condition in conditions
    )
