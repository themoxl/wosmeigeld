"""Fachsuche: explizite Haushaltsgrenzen, Trefferlimit und sichere Zielpfade."""

from collections.abc import Coroutine
from types import SimpleNamespace
from typing import Any, TypeVar, cast
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.services import global_search_service as service

T = TypeVar("T")


def _run_now(coro: Coroutine[Any, Any, T]) -> T:
    try:
        coro.send(None)
    except StopIteration as done:
        return cast(T, done.value)
    finally:
        coro.close()
    raise AssertionError("Unit-Test hat auf echte I/O gewartet")


def _db(rows: list[dict[str, Any]]) -> AsyncMock:
    db = AsyncMock()
    db.execute.return_value = SimpleNamespace(mappings=lambda: SimpleNamespace(all=lambda: rows))
    return db


def _hit(kind: str, title: str, variant: str = "") -> dict[str, Any]:
    return {"kind": kind, "id": uuid4(), "title": title, "subtitle": None, "variant": variant}


def test_documents_reuse_fulltext_and_exact_page(monkeypatch: pytest.MonkeyPatch) -> None:
    household = uuid4()
    document_id = uuid4()
    document = SimpleNamespace(
        id=document_id,
        title="Förderbescheid",
        original_filename="Bescheid.pdf",
        search_snippet="Seite zum Fördermittelantrag",
        search_pages=[417],
    )
    fulltext = AsyncMock(return_value=SimpleNamespace(items=[document], total=15))
    monkeypatch.setattr(service.documents, "list_documents", fulltext)
    db = _db([_hit("collection", "Förderwissen")])
    result = _run_now(
        service.search_global(db, household, "Förder", scope="documents", per_domain=5)
    )
    # Gesundheitsbelege und offene Vorschlaege gehoeren nicht in die Suche ueber alles.
    fulltext.assert_awaited_once_with(db, household, q="Förder", area="general", limit=5)
    assert [group.kind for group in result.groups] == ["document", "collection"]
    assert result.groups[0].has_more
    assert result.groups[0].items[0].path == f"/dokumente?document_id={document_id}&page=417"
    sql, params = db.execute.call_args.args
    assert "household_document_collections" in str(sql)
    assert "from transactions" not in str(sql) and params["household_id"] == str(household)


def test_per_domain_limit_and_literal_like_with_no_health_search(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    household = uuid4()
    monkeypatch.setattr(
        service.documents,
        "list_documents",
        AsyncMock(return_value=SimpleNamespace(items=[], total=0)),
    )
    income = _hit("contract", "Gehalt", "income")
    asset = _hit("asset", "Kreditposition", "debt")
    plan = _hit("debt_plan", "Kreditplan")
    db = _db([income, _hit("contract", "Anderer Vertrag"), asset, plan])
    query = "%_\\"
    result = _run_now(service.search_global(db, household, query, scope="all", per_domain=1))
    assert [group.kind for group in result.groups] == ["contract", "asset", "debt_plan"]
    assert len(result.groups[0].items) == 1 and result.groups[0].has_more
    assert (
        result.groups[0].items[0].path
        == f"/fixkosten?richtung=einnahmen&contract_id={income['id']}"
    )
    assert result.groups[1].items[0].path == f"/schulden?asset_id={asset['id']}"
    assert result.groups[2].items[0].path == f"/schulden?debt_plan_id={plan['id']}"
    sql, params = db.execute.call_args.args
    assert "reimbursement" not in str(sql) and "health_document" not in str(sql)
    assert "union all" in str(sql) and "household_id = :household_id" in str(sql)
    assert params["like"] == "%\\%\\_\\\\%" and params["fetch"] == 2
    # Keine dynamischen Nutzerwerte im SQL-Text.
    assert query not in str(sql)


def test_short_search_is_empty_and_scoped_search_has_only_needed_source(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    household = uuid4()
    no_documents = AsyncMock()
    monkeypatch.setattr(service.documents, "list_documents", no_documents)
    db = _db([])
    assert (
        _run_now(service.search_global(db, household, "a", scope="all", per_domain=5)).groups == []
    )
    db.execute.assert_not_awaited()
    _run_now(service.search_global(db, household, "Kaffee", scope="transactions", per_domain=99))
    no_documents.assert_not_awaited()
    sql, params = db.execute.call_args.args
    assert "from transactions" in str(sql) and "funding_programs" not in str(sql)
    assert params["fetch"] == 9
