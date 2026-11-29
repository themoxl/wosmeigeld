"""DB-free version proposal / page-diff tests: all waits resolve from mocks."""

from collections.abc import Coroutine
from datetime import UTC, date, datetime
from types import SimpleNamespace
from typing import Any, TypeVar, cast
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.schemas.household_document import HouseholdDocument
from app.services import document_version_service as versions

T = TypeVar("T")
NOW = datetime(2026, 11, 29, 12, tzinfo=UTC)


def run_now(coro: Coroutine[Any, Any, T]) -> T:
    try:
        coro.send(None)
    except StopIteration as done:
        return cast(T, done.value)
    finally:
        coro.close()
    raise AssertionError("Unexpected real I/O")


def _doc(**overrides: Any) -> HouseholdDocument:
    return HouseholdDocument.model_validate(
        {
            "id": uuid4(),
            "title": "Sanierung Haus",
            "doc_type": "other",
            "doc_type_source": "user",
            "original_filename": "scan.pdf",
            "mime_type": "application/pdf",
            "size_bytes": 123,
            "sha256": "a" * 64,
            "page_count": 2,
            "status": "ready",
            "error": None,
            "document_date": date(2026, 11, 29),
            "notes": None,
            "tags": [],
            "supersedes_id": None,
            "uploaded_by": None,
            "processed_at": NOW,
            "created_at": NOW,
            "updated_at": NOW,
            **overrides,
        }
    )


def _result(rows: list[dict[str, Any]]) -> Any:
    return SimpleNamespace(
        mappings=lambda: SimpleNamespace(first=lambda: rows[0] if rows else None, all=lambda: rows)
    )


def _candidate(doc: HouseholdDocument, extraction: dict[str, Any] | None = None) -> dict[str, Any]:
    extraction = extraction or {}
    return {
        **doc.model_dump(),
        "extraction_status": extraction.get("status"),
        "fields": extraction.get("fields"),
        "field_evidence": extraction.get("field_evidence"),
        "warnings": extraction.get("warnings"),
        "confirmed_fields": extraction.get("confirmed_fields"),
    }


def _extraction(provider: str = "Muster AG", number: str | None = "AB-12") -> dict[str, Any]:
    return {
        "status": "confirmed",
        "fields": {},
        "field_evidence": {},
        "warnings": [],
        "confirmed_fields": {"provider": provider, "contract_number": number},
    }


def test_identity_rejects_unverified_model_fields_and_partial_conflict() -> None:
    assert versions._identity(_extraction()) == ("muster ag", "ab-12")
    assert versions._identity(_extraction(number="X")) is None
    assert (
        versions._identity(
            {
                "status": "proposed",
                "fields": {"provider": "AG", "contract_number": "1234"},
                "field_evidence": {},
                "warnings": [],
            }
        )
        is None
    )
    assert versions._conflicting_fields(_extraction(number=None), _extraction("Andere AG", None))


def test_exact_set_title_type_and_earlier_date_required(monkeypatch: pytest.MonkeyPatch) -> None:
    current = _doc()
    older = _doc(document_date=date(2025, 11, 29), sha256="b" * 64)
    wrong_title = _doc(title="Sanierung Haus 2", document_date=older.document_date, sha256="c" * 64)
    duplicate = _doc(document_date=older.document_date, sha256=current.sha256)
    newer = _doc(document_date=date(2026, 11, 30), sha256="d" * 64)
    already_replaced = _doc(document_date=older.document_date, sha256="e" * 64, is_superseded=True)
    default_filename = _doc(
        document_date=older.document_date, sha256="f" * 64, original_filename="Sanierung Haus.pdf"
    )
    session = AsyncMock()
    session.execute.return_value = _result(
        [
            _candidate(item)
            for item in (older, wrong_title, duplicate, newer, already_replaced, default_filename)
        ]
    )
    monkeypatch.setattr(versions.queries, "get_document", AsyncMock(return_value=current))
    household = uuid4()
    found = run_now(versions.suggest_versions(session, household, current.id))
    assert [(item.id, item.reason) for item in found.candidates] == [(older.id, "same_title_type")]
    statement, params = session.execute.await_args.args
    assert "d.household_id = :household_id" in str(statement)
    assert "d.document_date < :document_date" in str(statement)
    assert params["household_id"] == str(household)
    assert params["max_candidates"] == versions.MAX_CANDIDATE_SCAN


def test_confirmed_number_provider_can_match_different_title(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    current = _doc(doc_type="contract", doc_type_source="model")
    older = _doc(
        doc_type="contract",
        doc_type_source="model",
        title="Frühere Fassung",
        document_date=date(2024, 2, 2),
        sha256="b" * 64,
    )
    session = AsyncMock()
    session.execute.side_effect = [
        _result([_extraction()]),
        _result([_candidate(older, _extraction())]),
    ]
    monkeypatch.setattr(versions.queries, "get_document", AsyncMock(return_value=current))
    found = run_now(versions.suggest_versions(session, uuid4(), current.id))
    assert [(item.id, item.reason) for item in found.candidates] == [
        (older.id, "verified_identity")
    ]


@pytest.mark.parametrize(
    "overrides",
    [
        {"supersedes_id": uuid4()},
        {"is_superseded": True},
        {"document_date": None},
        {"status": "pending"},
        {"title": "scan"},
        {"doc_type_source": "model"},
    ],
)
def test_no_proposal_for_existing_chain_or_uncertain_metadata(
    monkeypatch: pytest.MonkeyPatch, overrides: dict[str, Any]
) -> None:
    current = _doc(**overrides)
    session = AsyncMock()
    monkeypatch.setattr(versions.queries, "get_document", AsyncMock(return_value=current))
    assert run_now(versions.suggest_versions(session, uuid4(), current.id)).candidates == []
    session.execute.assert_not_awaited()


def test_page_comparison_scope_changes_and_original_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    older = _doc(title="Version A", document_date=date(2025, 10, 1))
    newer = _doc(title="Version B", sha256="b" * 64)
    household = uuid4()
    session = AsyncMock()
    load = AsyncMock(side_effect=[older, newer])
    monkeypatch.setattr(versions.queries, "get_document", load)
    session.execute.side_effect = [
        _result([{"page_text": "Vertrag\n100 EUR\nEnde", "clipped": False}]),
        _result([{"page_text": "Vertrag\n120 EUR\nFrist\nEnde", "clipped": False}]),
    ]
    result = run_now(versions.compare_versions(session, household, older.id, newer.id, 1, 2))
    assert result.older.document.id == older.id and result.newer.document.id == newer.id
    assert result.older.page_number == 1 and result.newer.page_number == 2
    assert result.unchanged_lines == 2
    assert result.changes[0].older_lines == ["100 EUR"]
    assert result.changes[0].newer_lines == ["120 EUR", "Frist"]
    assert not result.same_file_content and not result.compared_text_identical
    assert load.await_args_list[0].args == (session, household, older.id)
    assert load.await_args_list[1].args == (session, household, newer.id)
    for call, document, page in zip(
        session.execute.await_args_list, [older, newer], [1, 2], strict=True
    ):
        assert "household_id = :household_id" in str(call.args[0])
        assert call.args[1]["household_id"] == str(household)
        assert call.args[1]["document_id"] == str(document.id)
        assert call.args[1]["page"] == page


def test_bounded_diff_preserves_whitespace_and_reports_truncation() -> None:
    lines, clipped = versions.bounded_lines("a" * 900 + "\n" + "\n".join("b" for _ in range(300)))
    assert clipped and len(lines) == versions.MAX_PAGE_LINES
    assert len(lines[0]) == versions.MAX_LINE_CHARS
    changes, unchanged = versions.compare_lines(["a "], ["a"])
    assert unchanged == 0 and changes[0].kind == "changed"
    changes, unchanged = versions.compare_lines(["a", "b"], ["a"])
    assert unchanged == 1 and changes[0].kind == "removed"


def test_missing_page_not_reported_as_identical(monkeypatch: pytest.MonkeyPatch) -> None:
    older, newer = _doc(), _doc()
    session = AsyncMock()
    monkeypatch.setattr(versions.queries, "get_document", AsyncMock(side_effect=[older, newer]))
    session.execute.side_effect = [_result([]), _result([{"page_text": "", "clipped": True}])]
    result = run_now(versions.compare_versions(session, uuid4(), older.id, newer.id, 1, 1))
    assert not result.older.page_available and result.newer.truncated
    assert not result.compared_text_identical


def test_self_comparison_rejected_before_read(monkeypatch: pytest.MonkeyPatch) -> None:
    session = AsyncMock()
    load = AsyncMock()
    monkeypatch.setattr(versions.queries, "get_document", load)
    document = uuid4()
    with pytest.raises(HTTPException) as failure:
        run_now(versions.compare_versions(session, uuid4(), document, document, 1, 1))
    assert failure.value.status_code == 422
    load.assert_not_awaited()
