"""Text-PDF, Quellenvalidierung und Zuordnung ohne echte Datenbank pruefen."""

from collections.abc import Coroutine
from datetime import UTC, date, datetime
from types import SimpleNamespace
from typing import Any, TypeVar, cast
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pymupdf
import pytest
from fastapi import BackgroundTasks, HTTPException
from pydantic import ValidationError

from app.api.v1.routes import document_knowledge as route
from app.auth.jwt import AuthenticatedUser
from app.core.config import get_settings
from app.schemas.document_knowledge import KnowledgeDocumentCreate, KnowledgeDocumentResult
from app.schemas.household_document import HouseholdDocumentDetail
from app.services import document_knowledge_service as service
from app.services.household_document_security import validate_household_document

T = TypeVar("T")
TODAY = date(2026, 11, 29)


def _run_now(coro: Coroutine[Any, Any, T]) -> T:
    """Fuehrt nur sofort aufgeloeste Awaitables aus, kein Eventloop noetig."""
    try:
        coro.send(None)
    except StopIteration as done:
        return cast(T, done.value)
    finally:
        coro.close()
    raise AssertionError("Unit-Test hat auf echte I/O gewartet")


def _document() -> HouseholdDocumentDetail:
    now = datetime.now(UTC)
    return HouseholdDocumentDetail(
        id=uuid4(),
        title="Notiz",
        doc_type="other",
        doc_type_source="user",
        original_filename="Wissensnotiz.pdf",
        mime_type="application/pdf",
        size_bytes=100,
        sha256="a" * 64,
        page_count=1,
        status="pending",
        error=None,
        document_date=TODAY,
        notes=None,
        supersedes_id=None,
        uploaded_by=None,
        processed_at=None,
        created_at=now,
        updated_at=now,
    )


@pytest.mark.parametrize(
    "url",
    [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "data:text/html,foo",
        "https://user:pass@example.invalid/path",
        "https://",
        "https://example.invalid/path\nfoo",
        "https://example.invalid:99999/",
    ],
)
def test_source_url_is_http_metadata_only(url: str) -> None:
    with pytest.raises(ValidationError):
        KnowledgeDocumentCreate(title="Notiz", text="Inhalt", source_url=url)


def test_pdf_contains_unicode_source_date_and_literal_markup_without_active_content() -> None:
    payload = KnowledgeDocumentCreate(
        title="Förderung – Übersicht",
        text="Größe: 12,25 €\n„Maßnahme“\n<script>alert(5)</script>",
        source_url="https://example.invalid/foerderung?stand=3",
        source_date=date(2026, 10, 20),
    )
    content = service.render_knowledge_pdf(payload, TODAY, max_pages=250)
    validated = validate_household_document(content, "Wissensquelle.pdf", get_settings())
    assert validated.mime_type == "application/pdf" and validated.page_count == 1
    with pymupdf.open(stream=content, filetype="pdf") as document:
        extracted = document[0].get_text()
        assert isinstance(extracted, str)
        assert "Förderung – Übersicht" in extracted
        assert "Größe: 12,25 €" in extracted
        assert "„Maßnahme“" in extracted
        assert "<script>alert(5)</script>" in extracted
        assert "https://example.invalid/foerderung?stand=3" in extracted
        assert "2026-10-20" in extracted and "2026-11-29" in extracted
        assert not document[0].get_links()


def test_duplicate_pdf_same_capture_day_has_identical_bytes_and_long_text_not_truncated() -> None:
    token = "R" * 10_000
    payload = KnowledgeDocumentCreate(title="Textquelle", text=token + "\nENDE-WISSENSQUELLE")
    content = service.render_knowledge_pdf(payload, TODAY, max_pages=250)
    assert content == service.render_knowledge_pdf(payload, TODAY, max_pages=250)
    with pymupdf.open(stream=content, filetype="pdf") as document:
        assert len(document) > 1
        extracted = "".join(cast(str, page.get_text()) for page in document)
        assert extracted.replace("\n", "").count(token) == 1
        assert "ENDE-WISSENSQUELLE" in extracted


def test_bounded_input_and_unsupported_characters_rejected_without_silent_truncation() -> None:
    with pytest.raises(ValidationError):
        KnowledgeDocumentCreate(title="Leere Notiz", text="   \n\t  ")
    with pytest.raises(ValidationError):
        KnowledgeDocumentCreate(title="Leere Notiz", text="a" * 40_001)
    with pytest.raises(HTTPException) as exc:
        service.render_knowledge_pdf(
            KnowledgeDocumentCreate(title="Notiz", text="Text\U0001f600"), TODAY, max_pages=1
        )
    assert exc.value.detail == "knowledge_document_unsupported_characters"
    with pytest.raises(HTTPException) as exc:
        service.render_knowledge_pdf(
            KnowledgeDocumentCreate(title="Notiz", text="Absatz\n" * 100), TODAY, max_pages=1
        )
    assert exc.value.detail == "knowledge_document_page_limit"


def test_reuses_previous_document_and_adds_only_selected_collection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    household_id, user_id, collection_id = uuid4(), uuid4(), uuid4()
    document = _document()
    db = AsyncMock()
    monkeypatch.setattr(service.asyncio, "to_thread", AsyncMock(return_value=b"%PDF-knowledge"))
    require = AsyncMock(return_value=SimpleNamespace(kind="manual"))
    monkeypatch.setattr(service.collections, "require_collection", require)
    membership = AsyncMock()
    monkeypatch.setattr(service.collections, "set_membership", membership)
    monkeypatch.setattr(service.queries, "duplicates_of", AsyncMock(return_value=[document]))
    monkeypatch.setattr(service.queries, "get_document_detail", AsyncMock(return_value=document))
    upload = AsyncMock()
    monkeypatch.setattr(service.documents, "upload_document", upload)

    result = _run_now(
        service.capture_knowledge_document(
            db,
            household_id,
            user_id,
            KnowledgeDocumentCreate(title="Quelle", text="Inhalt", collection_id=collection_id),
        )
    )
    assert result.reused and result.document.id == document.id
    upload.assert_not_awaited()
    require.assert_awaited_once_with(db, household_id, collection_id, lock=True)
    membership.assert_awaited_once_with(db, household_id, collection_id, document.id, member=True)
    assert str(household_id) in db.execute.call_args.args[1]["key"]


def test_new_document_has_source_metadata_and_membership(monkeypatch: pytest.MonkeyPatch) -> None:
    household_id, user_id, collection_id = uuid4(), uuid4(), uuid4()
    document = _document()
    db = MagicMock()
    db.execute = AsyncMock()
    db.begin_nested.return_value.__aenter__.return_value = db
    monkeypatch.setattr(service.asyncio, "to_thread", AsyncMock(return_value=b"%PDF-knowledge"))
    monkeypatch.setattr(
        service.collections,
        "require_collection",
        AsyncMock(return_value=SimpleNamespace(kind="manual")),
    )
    monkeypatch.setattr(service.queries, "duplicates_of", AsyncMock(return_value=[]))
    upload = AsyncMock(return_value=SimpleNamespace(document=document))
    update = AsyncMock(return_value=document)
    membership = AsyncMock()
    monkeypatch.setattr(service.documents, "upload_document", upload)
    monkeypatch.setattr(service.documents, "update_document", update)
    monkeypatch.setattr(service.collections, "set_membership", membership)
    payload = KnowledgeDocumentCreate(
        title="Quelle",
        text="Inhalt",
        source_date=date(2026, 10, 22),
        source_url="https://example.invalid/",
        collection_id=collection_id,
    )

    result = _run_now(service.capture_knowledge_document(db, household_id, user_id, payload))
    assert not result.reused
    upload.assert_awaited_once_with(
        db,
        household_id,
        user_id,
        filename="Wissensquelle.pdf",
        content=b"%PDF-knowledge",
        title="Quelle",
        doc_type="other",
    )
    patch = update.call_args.args[3]
    assert patch.tags == ["Wissensquelle"] and patch.document_date == payload.source_date
    assert patch.notes and "https://example.invalid/" in patch.notes
    membership.assert_awaited_once_with(db, household_id, collection_id, document.id, member=True)


@pytest.mark.parametrize("reused", [False, True])
def test_route_queues_processing_only_for_new_files(
    monkeypatch: pytest.MonkeyPatch, reused: bool
) -> None:
    document = _document()
    result = KnowledgeDocumentResult(document=document, reused=reused)
    service_call = AsyncMock(return_value=result)
    monkeypatch.setattr(service, "capture_knowledge_document", service_call)
    db, household, user = AsyncMock(), uuid4(), AuthenticatedUser(id=uuid4())
    background = BackgroundTasks()
    payload = KnowledgeDocumentCreate(title="Quelle", text="Inhalt")
    assert (
        _run_now(route.capture_knowledge_document(payload, (db, household), user, background))
        is result
    )
    service_call.assert_awaited_once_with(db, household, user.id, payload)
    assert len(background.tasks) == int(not reused)
