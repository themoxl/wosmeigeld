"""Portable DMS archive checks without a live database or storage service."""

import hashlib
import json
import tempfile
import zipfile
from datetime import UTC, date, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from fastapi.responses import FileResponse

from app.api.v1.routes.document_export import TemporaryZipResponse, router
from app.auth.dependencies import require_household_editor
from app.schemas.document_export import DocumentExportInfo
from app.schemas.household_document import HouseholdDocument
from app.services import document_export_service as service
from app.services.household_document_storage import storage_key_for


def run_now(coro: Any) -> Any:
    """Alle Abhaengigkeiten sind synchron erfuellbare Mocks."""
    try:
        coro.send(None)
    except StopIteration as complete:
        return complete.value
    finally:
        coro.close()
    raise AssertionError("Unexpected blocking coroutine in unit test")


def fixture_doc(household_id: UUID, content: bytes) -> service.SelectedDocument:
    document_id = uuid4()
    document = HouseholdDocument(
        id=document_id,
        title="Rechnung – Test",
        doc_type="invoice",
        doc_type_source="user",
        original_filename="../../untrusted.pdf",
        mime_type="application/pdf",
        size_bytes=len(content),
        sha256=hashlib.sha256(content).hexdigest(),
        page_count=1,
        status="ready",
        error=None,
        document_date=date(2026, 1, 1),
        notes="Ablagehinweis",
        tags=["Wohnen"],
        supersedes_id=None,
        uploaded_by=uuid4(),
        processed_at=datetime.now(UTC),
        filed_at=None,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    return service.SelectedDocument(document, storage_key_for(household_id, document_id, ".pdf"))


def fixture_selection(documents: tuple[service.SelectedDocument, ...]) -> service.ExportSelection:
    total_bytes = sum(d.metadata.size_bytes for d in documents)
    return service.ExportSelection(
        DocumentExportInfo(
            total_documents=len(documents),
            total_size_bytes=total_bytes,
            offset=0,
            limit=100,
            batch_documents=len(documents),
            batch_size_bytes=total_bytes,
            max_size_bytes=service.MAX_ORIGINAL_BYTES,
            exportable=bool(documents),
            selection="a" * 64,
        ),
        documents,
    )


def rows(items: list[dict[str, Any]]) -> SimpleNamespace:
    return SimpleNamespace(all=lambda: [SimpleNamespace(_mapping=item) for item in items])


def test_preview_scopes_collection_and_fingerprints_current_selection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    household_id, collection_id = uuid4(), uuid4()
    document = fixture_doc(household_id, b"file")
    require_collection = AsyncMock()
    monkeypatch.setattr(service.collections, "require_collection", require_collection)
    data = {**document.metadata.model_dump(), "storage_key": document.storage_key}
    session = SimpleNamespace(
        execute=AsyncMock(
            side_effect=[
                SimpleNamespace(one=lambda: SimpleNamespace(_mapping={"count": 1, "bytes": 4})),
                SimpleNamespace(
                    all=lambda: [SimpleNamespace(storage_key=document.storage_key, _mapping=data)]
                ),
            ]
        )
    )
    selection = run_now(
        service.select_documents(
            session, household_id, collection_id=collection_id, offset=0, limit=1
        )
    )
    require_collection.assert_awaited_once_with(session, household_id, collection_id)
    assert selection.documents == (document,)
    assert selection.info.exportable
    assert selection.info.batch_size_bytes == 4
    for call in session.execute.await_args_list:
        statement, params = call.args
        sql = str(statement)
        assert "household_documents" in sql
        assert "household_id = :household_id" in sql
        assert "household_document_collections" in sql
        assert params["household_id"] == str(household_id)
        assert params["collection_id"] == str(collection_id)
        # Gesundheitsbelege und offene Vorschlaege gehoeren nicht in den Export.
        assert service.GENERAL_ONLY in sql
    assert len(selection.info.selection) == 64
    assert selection.info.selection != service._fingerprint(
        selection.documents,
        household_id=uuid4(),
        collection_id=collection_id,
        total=1,
        offset=0,
        limit=1,
    )


def test_export_contains_verified_original_and_relationships(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    household_id = uuid4()
    content = b"original PDF bytes"
    document = fixture_doc(household_id, content)
    selection = fixture_selection((document,))
    monkeypatch.setattr(service, "select_documents", AsyncMock(return_value=selection))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    accessed: list[tuple[str, int]] = []

    class Storage:
        def __init__(self, _settings: Any) -> None:
            pass

        async def iter_bytes(self, key: str, *, max_bytes: int):
            accessed.append((key, max_bytes))
            yield content[:5]
            yield content[5:]

    monkeypatch.setattr(service, "HouseholdDocumentStorage", Storage)
    link = {
        "id": uuid4(),
        "document_id": document.metadata.id,
        "entity_type": "transaction",
        "entity_id": uuid4(),
        "role": "invoice",
        "created_at": datetime.now(UTC),
    }
    collection = {
        "id": uuid4(),
        "name": "Rechnungen",
        "kind": "smart",
        "tag": "Wohnen",
        "document_ids": [document.metadata.id],
    }
    session = SimpleNamespace(execute=AsyncMock(side_effect=[rows([link]), rows([collection])]))
    path = run_now(
        service.create_archive(
            session,
            household_id,
            collection_id=None,
            offset=0,
            limit=100,
            expected_selection=selection.info.selection,
        )
    )
    assert accessed == [(document.storage_key, len(content))]
    with zipfile.ZipFile(path) as archive:
        assert set(archive.namelist()) == {"manifest.json", document.archive_path}
        assert archive.read(document.archive_path) == content
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["format"] == service.FORMAT
        assert manifest["documents"][0]["metadata"]["sha256"] == hashlib.sha256(content).hexdigest()
        assert manifest["documents"][0]["metadata"]["original_filename"] == "../../untrusted.pdf"
        assert "storage_key" not in manifest["documents"][0]["metadata"]
        assert "uploaded_by" not in manifest["documents"][0]["metadata"]
        assert manifest["links"][0]["entity_id"] == str(link["entity_id"])
        assert manifest["collections"][0]["document_ids"] == [str(document.metadata.id)]
    path.unlink()


@pytest.mark.parametrize("failure", ["mismatch", "missing", "foreign-key", "changed"])
def test_failed_export_never_leaves_partial_archive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    household_id = uuid4()
    document = fixture_doc(household_id, b"file")
    if failure == "foreign-key":
        document = service.SelectedDocument(
            document.metadata, storage_key_for(uuid4(), document.metadata.id, ".pdf")
        )
    selection = fixture_selection((document,))
    monkeypatch.setattr(service, "select_documents", AsyncMock(return_value=selection))
    monkeypatch.setattr(service, "_manifest", AsyncMock(return_value=b"{}"))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    read_count = 0

    class Storage:
        def __init__(self, _settings: Any) -> None:
            pass

        async def iter_bytes(self, key: str, *, max_bytes: int):
            nonlocal read_count
            read_count += 1
            if failure == "missing":
                raise FileNotFoundError(key)
            yield b"BAD!"

    monkeypatch.setattr(service, "HouseholdDocumentStorage", Storage)
    with pytest.raises(HTTPException) as raised:
        run_now(
            service.create_archive(
                SimpleNamespace(),
                household_id,
                collection_id=None,
                offset=0,
                limit=100,
                expected_selection="b" * 64 if failure == "changed" else selection.info.selection,
            )
        )
    assert raised.value.status_code in {409, 410}
    assert not list(tmp_path.glob("*.zip"))
    if failure in {"foreign-key", "changed"}:
        assert read_count == 0


def test_export_requires_editor_and_temp_response_cleans_on_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    endpoints = [route for route in router.routes if route.path.startswith("/documents/export")]
    assert len(endpoints) == 2
    assert all(
        any(
            dependency.call is require_household_editor
            for dependency in route.dependant.dependencies
        )
        for route in endpoints
    )
    path = tmp_path / "archive.zip"
    path.write_bytes(b"archive")
    monkeypatch.setattr(FileResponse, "__call__", AsyncMock(side_effect=RuntimeError("aborted")))
    response = TemporaryZipResponse(path)
    with pytest.raises(RuntimeError):
        run_now(response({}, None, None))
    assert not path.exists()
