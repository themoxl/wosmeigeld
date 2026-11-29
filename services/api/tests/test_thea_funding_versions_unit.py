"""Historische Foerderversionen: lesend, exakt und ohne private Profilwerte."""

from collections.abc import Coroutine
from datetime import UTC, date, datetime
from types import SimpleNamespace
from typing import Any, TypeVar, cast
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.assistant.tools import projects
from app.assistant.tools.base import ToolContext, ToolRejected
from app.schemas.funding import FundingProgramVersionDetail, FundingProgramVersionRef
from app.services import funding_catalog_service, household_document_queries

T = TypeVar("T")
NOW = datetime(2026, 11, 29, tzinfo=UTC)


def _run_now(coro: Coroutine[Any, Any, T]) -> T:
    try:
        coro.send(None)
    except StopIteration as done:
        return cast(T, done.value)
    finally:
        coro.close()
    raise AssertionError("Unit-Test hat auf echte I/O gewartet")


def _context() -> ToolContext:
    return ToolContext(AsyncMock(), uuid4(), uuid4(), NOW.date())


def test_funding_history_lists_exact_version_references(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    program_id, old, new = uuid4(), uuid4(), uuid4()
    versions = [
        FundingProgramVersionRef(
            id=new, source_version="Stand 2", retrieved_at=NOW, valid_from=NOW.date(), valid_to=None
        ),
        FundingProgramVersionRef(
            id=old,
            source_version="Stand 1",
            retrieved_at=datetime(2026, 8, 1, tzinfo=UTC),
            valid_from=None,
            valid_to=date(2026, 11, 1),
        ),
    ]
    lookup = AsyncMock(return_value=versions)
    monkeypatch.setattr(funding_catalog_service, "list_funding_program_versions", lookup)
    reply = _run_now(projects._funding_program_versions(ctx, {"program_id": str(program_id)}))
    lookup.assert_awaited_once_with(ctx.session, ctx.household_id, program_id)
    assert reply.table is not None
    assert [dict(zip(reply.table.columns, row, strict=True))["id"] for row in reply.table.rows] == [
        str(new),
        str(old),
    ]
    assert reply.links[1].path == f"/foerderungen?program_id={program_id}&version_id={old}"


def test_historical_detail_uses_exact_version_and_safe_document_scope(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    program_id, version_id, document_id = uuid4(), uuid4(), uuid4()
    version = FundingProgramVersionDetail(
        id=version_id,
        source_version="Historisch",
        valid_from=date(2026, 1, 1),
        valid_to=date(2026, 8, 31),
        published_at=NOW,
        retrieved_at=NOW,
        review_due_at=NOW,
        currency="EUR",
        benefit_type="information",
        applicant_types=[],
        project_types=[],
        criteria_json={"rule": {"input_value": "PRIVATES-PROFIL", "allowed": True}},
        benefit_json={},
        loan_terms_json={},
        combination_rules_json={},
        manual_checks_json=[],
        source_url="https://example.invalid?private=QUELL_TOKEN",
        license_name="Testlizenz",
        license_url=None,
        attribution="Katalogquelle",
        normalization_status="rules_partial",
    )
    lookup = AsyncMock(return_value=version)
    monkeypatch.setattr(funding_catalog_service, "get_funding_program_version", lookup)
    documents = AsyncMock(
        return_value=SimpleNamespace(
            items=[
                SimpleNamespace(
                    id=document_id,
                    title="Merkblatt",
                    doc_type="other",
                    document_date=None,
                    status="ready",
                )
            ],
            total=1,
        )
    )
    monkeypatch.setattr(household_document_queries, "list_documents", documents)
    reply = _run_now(
        projects._funding_program_versions(
            ctx,
            {
                "program_id": str(program_id),
                "version_id": str(version_id),
            },
        )
    )
    lookup.assert_awaited_once_with(ctx.session, ctx.household_id, program_id, version_id)
    documents.assert_awaited_once_with(
        ctx.session,
        ctx.household_id,
        entity_type="funding_program_version",
        entity_id=version_id,
        limit=50,
        offset=0,
    )
    assert reply.summary is not None
    assert reply.summary["stored_version"]["valid_to"] == "2026-08-31"
    assert reply.summary["stored_version"]["criteria_json"] == {"rule": {"allowed": True}}
    assert "PRIVATES-PROFIL" not in repr(reply)
    assert "QUELL_TOKEN" not in repr(reply)
    assert reply.summary["linked_documents_total"] == 1
    assert reply.links[0].path == f"/foerderungen?program_id={program_id}&version_id={version_id}"
    assert reply.links[1].path == f"/dokumente?document_id={document_id}"


def test_invisible_or_mismatched_version_is_rejected_without_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    lookup = AsyncMock(side_effect=HTTPException(status_code=404))
    monkeypatch.setattr(funding_catalog_service, "get_funding_program_version", lookup)
    documents = AsyncMock()
    monkeypatch.setattr(household_document_queries, "list_documents", documents)
    with pytest.raises(ToolRejected):
        _run_now(
            projects._funding_program_versions(
                ctx,
                {
                    "program_id": str(uuid4()),
                    "version_id": str(uuid4()),
                },
            )
        )
    documents.assert_not_awaited()
