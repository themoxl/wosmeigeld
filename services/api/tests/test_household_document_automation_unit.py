"""Gemerkte Ablageregeln ohne Datenbank und ohne Modellzugriff."""

from collections.abc import Coroutine
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, TypeVar, cast
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.schemas.household_document_automation import (
    AutomationApply,
    AutomationDocumentVersion,
    AutomationRule,
    AutomationRuleInput,
)
from app.services import household_document_automation_service as service
from app.services import household_document_filing_service as filing

T = TypeVar("T")
NOW = datetime(2026, 11, 29, 10, tzinfo=UTC)


def run_now(coro: Coroutine[Any, Any, T]) -> T:
    try:
        coro.send(None)
    except StopIteration as finished:
        return cast(T, finished.value)
    finally:
        coro.close()
    raise AssertionError("Mock hat auf echte I/O gewartet")


def rule(**changes: Any) -> AutomationRule:
    data: dict[str, Any] = dict(
        id=uuid4(),
        name="Gasrechnung",
        match_doc_type="invoice",
        match_text="Musterstadt",
        collection_id=uuid4(),
        collection_name="Energie",
        add_tags=["Energie", "Privat"],
        created_at=NOW,
        updated_at=NOW,
    )
    data.update(changes)
    return AutomationRule.model_validate(data)


def row(**changes: Any) -> Any:
    data = dict(
        id=uuid4(), title="Rechnung", updated_at=NOW, tags=["PRIVAT"], add_to_collection=True
    )
    data.update(changes)
    return SimpleNamespace(**data)


def rows(items: list[Any]) -> Any:
    return SimpleNamespace(all=lambda: items)


def version(doc_id: UUID, *, add_to_collection: bool = True) -> AutomationDocumentVersion:
    return AutomationDocumentVersion(
        id=doc_id, updated_at=NOW, add_tags=["Energie"], add_to_collection=add_to_collection
    )


@pytest.mark.parametrize(
    "payload",
    [
        {"name": "Regel", "add_tags": ["X"]},
        {"name": "Regel", "match_text": "X"},
        {"name": " ", "match_text": "X", "add_tags": ["X"]},
        {"name": "Regel", "match_text": " ", "add_tags": ["X"]},
    ],
)
def test_rule_demands_a_condition_and_action(payload: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        AutomationRuleInput.model_validate(payload)


def test_rule_normalizes_tags_and_whitespace() -> None:
    validated = AutomationRuleInput(
        name="  Energie  Haushalt ", match_tag="  KfW  ", add_tags=[" Heizung ", "HEIZUNG"]
    )
    assert validated.name == "Energie Haushalt"
    assert validated.match_tag == "KfW"
    assert validated.add_tags == ["Heizung"]


def test_and_conditions_and_literal_ocr_search_are_scoped() -> None:
    sql = service.rule_match_sql()
    assert "match_doc_type" in sql and "d.doc_type = r.match_doc_type" in sql
    assert "and (r.match_tag" in sql and "and (r.match_text" in sql
    assert "p.household_id = d.household_id" in sql and "p.document_id = d.id" in sql
    assert "strpos(lower(p.text), lower(r.match_text))" in sql
    assert " like " not in sql.lower()


def test_duplicate_selection_is_rejected() -> None:
    item = version(uuid4())
    with pytest.raises(ValidationError):
        AutomationApply(expected_rule_updated_at=NOW, documents=[item, item])


def test_preview_preserves_existing_tag_spellings_and_blocks_overflow() -> None:
    current = rule()
    item = service.preview_item(row(), current)
    assert item.current_tags == ["PRIVAT"] and item.add_tags == ["Energie"]
    assert item.add_to_collection and not item.tag_limit_reached
    full = service.preview_item(row(tags=[str(i) for i in range(20)]), current)
    assert full.tag_limit_reached


def test_preview_is_a_bounded_read(monkeypatch: pytest.MonkeyPatch) -> None:
    current, household = rule(), uuid4()
    monkeypatch.setattr(service, "_get_rule", AsyncMock(return_value=current))
    session = AsyncMock()
    session.execute.return_value = rows([row() for _ in range(51)])
    preview = run_now(service.preview_rule(session, household, current.id))
    assert len(preview.documents) == 50 and preview.has_more
    statement, params = session.execute.await_args.args
    assert str(statement).startswith("select ")
    assert params["household_id"] == str(household) and params["limit"] == 51
    assert "d.status = 'ready'" in str(statement) and "r.active" in str(statement)
    # Regeln greifen nie auf Gesundheitsbelege oder offene Vorschlaege.
    assert service.GENERAL_ONLY in str(statement)


def test_apply_rechecks_rule_before_loading_documents(monkeypatch: pytest.MonkeyPatch) -> None:
    current, household = rule(), uuid4()
    session = AsyncMock()
    monkeypatch.setattr(service, "_get_rule", AsyncMock(return_value=current))
    lock = AsyncMock()
    monkeypatch.setattr(service, "_lock_collection", lock)
    payload = AutomationApply(
        expected_rule_updated_at=NOW - timedelta(seconds=1),
        documents=[version(uuid4())],
    )
    with pytest.raises(HTTPException) as exc:
        run_now(service.apply_rule(session, household, current.id, payload))
    assert exc.value.detail == "document_automation_preview_stale"
    lock.assert_awaited_once_with(session, household, current.collection_id)
    session.execute.assert_not_awaited()


def test_apply_rechecks_every_document_before_mutating(monkeypatch: pytest.MonkeyPatch) -> None:
    current, household = rule(), uuid4()
    session = AsyncMock()
    monkeypatch.setattr(service, "_get_rule", AsyncMock(return_value=current))
    monkeypatch.setattr(service, "_lock_collection", AsyncMock())
    first, second = row(), row(updated_at=NOW + timedelta(seconds=1))
    payload = AutomationApply(
        expected_rule_updated_at=NOW,
        documents=[
            version(first.id),
            version(second.id),
        ],
    )
    session.execute.return_value = rows([first, second])
    with pytest.raises(HTTPException) as exc:
        run_now(service.apply_rule(session, household, current.id, payload))
    assert exc.value.detail == "document_automation_preview_stale"
    session.execute.assert_awaited_once()
    assert "for update of d" in str(session.execute.await_args.args[0])


def test_apply_inserts_only_confirmed_members_and_missing_tags(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    current, household = rule(), uuid4()
    session = AsyncMock()
    monkeypatch.setattr(service, "_get_rule", AsyncMock(return_value=current))
    monkeypatch.setattr(service, "_lock_collection", AsyncMock())
    picked = row()
    session.execute.side_effect = [rows([picked]), rows([row()]), None, None]
    payload = AutomationApply(
        expected_rule_updated_at=NOW,
        documents=[version(picked.id)],
    )
    result = run_now(service.apply_rule(session, household, current.id, payload))
    assert (result.document_count, result.collection_count, result.tags_count) == (1, 1, 1)
    calls = session.execute.await_args_list
    assert calls[0].args[1]["ids"] == [str(picked.id)]
    assert "on conflict (collection_id, document_id) do nothing" in str(calls[1].args[0])
    assert calls[1].args[1]["ids"] == [str(picked.id)]
    assert calls[3].args[1]["tags"] == ["PRIVAT", "Energie"]
    assert all(call.args[1]["household_id"] == str(household) for call in calls)


def test_changed_membership_requires_new_confirmation(monkeypatch: pytest.MonkeyPatch) -> None:
    current, household = rule(), uuid4()
    session = AsyncMock()
    monkeypatch.setattr(service, "_get_rule", AsyncMock(return_value=current))
    monkeypatch.setattr(service, "_lock_collection", AsyncMock())
    # Seit der Vorschau aus der Akte entfernt, aber Dokumentzeitpunkt unverändert.
    changed = row(add_to_collection=True)
    session.execute.return_value = rows([changed])
    payload = AutomationApply(
        expected_rule_updated_at=NOW, documents=[version(changed.id, add_to_collection=False)]
    )
    with pytest.raises(HTTPException) as exc:
        run_now(service.apply_rule(session, household, current.id, payload))
    assert exc.value.detail == "document_automation_preview_stale"
    session.execute.assert_awaited_once()


def test_inbox_suggestions_prioritize_rule_and_merge_tags() -> None:
    household, target = uuid4(), uuid4()
    doc = SimpleNamespace(id=uuid4(), tags=["Privat"])
    session = AsyncMock()
    session.execute.return_value = rows(
        [
            SimpleNamespace(id=uuid4(), name="A", reason="title"),
            SimpleNamespace(id=target, name="Energie", reason="rule"),
            SimpleNamespace(id=None, rule_tags=["PRIVAT", "Strom", "strom"]),
        ]
    )
    collections_found, tags = run_now(filing._collection_suggestions(session, household, doc, []))
    assert collections_found[0].collection_id == target
    assert collections_found[0].reason == "rule"
    assert tags == ["Strom"]
    query, params = session.execute.await_args.args
    assert "household_document_automation_rules" in str(query)
    assert params["household_id"] == str(household)
