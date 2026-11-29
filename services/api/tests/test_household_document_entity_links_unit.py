"""Schnelle Pruefungen fuer neue, RLS-gebundene DMS-Verknuepfungsziele."""

from collections.abc import Coroutine
from datetime import date
from types import SimpleNamespace
from typing import Any, TypeVar, cast
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.assistant.tools.base import ToolContext, ToolProposal, ToolRejected
from app.assistant.tools.proposals import _link_document, _link_target
from app.schemas.household_document import HouseholdDocumentLinkCreate
from app.services import household_document_queries as queries
from app.services import household_document_service as service

T = TypeVar("T")


def _run_now(coro: Coroutine[Any, Any, T]) -> T:
    """Sofort aufgeloeste Mocks ohne Netzwerk-Eventloop ausfuehren."""
    try:
        coro.send(None)
    except StopIteration as done:
        return cast(T, done.value)
    finally:
        coro.close()
    raise AssertionError("Unit-Test hat auf echte I/O gewartet")


@pytest.mark.parametrize("entity_type", ["dish", "funding_program_version"])
def test_new_entity_type_is_accepted(entity_type: Any) -> None:
    link = HouseholdDocumentLinkCreate(entity_type=entity_type, entity_id=uuid4())
    assert link.entity_type == entity_type


def test_dish_target_has_explicit_household_scope() -> None:
    household_id, dish_id = uuid4(), uuid4()
    db = AsyncMock()
    db.execute.return_value = SimpleNamespace(first=lambda: (1,))
    _run_now(service.require_entity(db, household_id, "dish", dish_id))
    query, params = db.execute.call_args.args
    assert "from dishes where id = :id and household_id = :household_id" in str(query)
    assert params == {"id": str(dish_id), "household_id": str(household_id)}


def test_funding_target_has_consistent_parent_scope_and_exposes_version_label() -> None:
    household_id, version_id, program_id = uuid4(), uuid4(), uuid4()
    db = AsyncMock()
    db.execute.return_value = SimpleNamespace(
        first=lambda: SimpleNamespace(name="Haus · 2026-11", program_id=program_id)
    )
    assert _run_now(queries.funding_version_link_target(db, household_id, version_id)) == (
        "Haus · 2026-11",
        program_id,
    )
    query, params = db.execute.call_args.args
    assert "join funding_programs p" in str(query)
    assert "p.household_id is not distinct from v.household_id" in str(query)
    assert "v.household_id = :household_id or v.household_id is null" in str(query)
    assert params == {"id": str(version_id), "household_id": str(household_id)}
    _run_now(service.require_entity(db, household_id, "funding_program_version", version_id))


@pytest.mark.parametrize("entity_type", ["dish", "funding_program_version"])
def test_missing_or_invisible_target_rejected(entity_type: str) -> None:
    db = AsyncMock()
    db.execute.return_value = SimpleNamespace(first=lambda: None)
    with pytest.raises(HTTPException) as exc:
        _run_now(service.require_entity(db, uuid4(), entity_type, uuid4()))
    assert exc.value.status_code == 404
    assert exc.value.detail == "household_document_link_target_not_found"


@pytest.mark.parametrize("entity_type", ["dish", "funding_program_version"])
def test_thea_link_proposal_uses_actual_target_id_and_exact_route(
    monkeypatch: pytest.MonkeyPatch, entity_type: str
) -> None:
    document_id, target_id, program_id = uuid4(), uuid4(), uuid4()
    db = AsyncMock()
    target_row = SimpleNamespace(name="Testziel", program_id=program_id)
    db.execute.return_value = SimpleNamespace(first=lambda: target_row)
    ctx = ToolContext(db, uuid4(), uuid4(), date(2026, 11, 29))
    document = SimpleNamespace(
        id=document_id, title="Testquelle", doc_type=None, document_date=None
    )
    monkeypatch.setattr(queries, "get_document", AsyncMock(return_value=document))
    monkeypatch.setattr(queries, "list_links", AsyncMock(return_value=[]))
    card = _run_now(
        _link_document(
            ctx,
            {
                "document_id": str(document_id),
                "entity_type": entity_type,
                "entity_id": str(target_id),
            },
        )
    )
    assert isinstance(card, ToolProposal)
    assert card.params == {
        "path": {"document_id": str(document_id)},
        "body": {"entity_type": entity_type, "entity_id": str(target_id)},
    }
    expected_path = (
        f"/lebensmittel?dish_id={target_id}"
        if entity_type == "dish"
        else f"/foerderungen?program_id={program_id}&version_id={target_id}"
    )
    assert card.links[1].path == expected_path


@pytest.mark.parametrize("entity_type", ["dish", "funding_program_version"])
def test_thea_rejects_invisible_dish_or_funding_version(entity_type: str) -> None:
    db = AsyncMock()
    db.execute.return_value = SimpleNamespace(first=lambda: None)
    ctx = ToolContext(db, uuid4(), uuid4(), date(2026, 11, 29))
    with pytest.raises(ToolRejected):
        _run_now(_link_target(ctx, entity_type, uuid4()))
