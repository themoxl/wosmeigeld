"""Wissenssuche: Logik und SQL-/Modellgrenzen ohne DB oder Modellserver."""

from collections.abc import Coroutine
from types import SimpleNamespace
from typing import Any, TypeVar, cast
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.schemas.document_passages import DocumentPassageHit
from app.services import document_local_embeddings as local
from app.services import document_passage_service as service

T = TypeVar("T")


def run_now(coro: Coroutine[Any, Any, T]) -> T:
    try:
        coro.send(None)
    except StopIteration as done:
        return cast(T, done.value)
    finally:
        coro.close()
    raise AssertionError("Unexpected live I/O")


def result_rows(*rows: Any) -> Any:
    return SimpleNamespace(all=lambda: list(rows), first=lambda: rows[0] if rows else None)


def assert_general_only(session: AsyncMock) -> None:
    """Erster Aufruf: Gesundheitsbelege fuer die Transaktion ausblenden."""
    first = str(session.execute.await_args_list[0].args[0])
    assert "set_config('app.general_documents_only', 'on', true)" in first


def assert_rls_only(session: AsyncMock) -> None:
    """Volltext unter RLS: keine zusaetzliche Sperre der Transaktion."""
    for call in session.execute.await_args_list:
        assert "app.general_documents_only" not in str(call.args[0])


def hit_row(*, document_id: Any = None, page: int = 1, snippet: str = "Quelle") -> Any:
    return SimpleNamespace(
        document_id=document_id or uuid4(),
        page=page,
        title="Beleg",
        snippet=snippet,
        document_date=None,
        is_superseded=False,
        scanned=1,
    )


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:1234/v1",
        "http://host.docker.internal:1234/v1",
        "http://ollama:11434/v1",
        "http://192.168.0.30:8080/v1",
    ],
)
def test_embedding_endpoint_accepts_only_operator_configured_local_urls(url: str) -> None:
    config = local.local_embedding_config(url, "embedding-model")
    assert config and config.endpoint == f"{url}/embeddings"
    assert len(config.model_key) == 64
    changed = local.local_embedding_config(url, "another-model")
    assert changed and changed.model_key != config.model_key


@pytest.mark.parametrize(
    "url",
    [
        "",
        "https://api.openai.com/v1",
        "http://8.8.8.8/v1",
        "http://169.254.169.254/v1",
        "http://0.0.0.0/v1",
        "https://localhost.example/v1",
        "http://user:pwd@localhost/v1",
        "http://localhost/v1?target=x",
        "http://localhost/v1/other",
        "ftp://localhost/v1",
        "http://localhost:0/v1",
    ],
)
def test_invalid_or_nonlocal_embedding_url_disables_semantics(url: str) -> None:
    assert local.local_embedding_config(url, "model") is None


def test_embeddings_are_real_normalized_and_ordered_model_values() -> None:
    vectors = local.parse_embeddings(
        {
            "data": [
                {"index": 1, "embedding": [0.0, 3.0, 4.0, 0, 0, 0, 0, 0]},
                {"index": 0, "embedding": [2.0, 0, 0, 0, 0, 0, 0, 0]},
            ]
        },
        2,
    )
    assert vectors[0] == [1.0, 0, 0, 0, 0, 0, 0, 0]
    assert vectors[1][:3] == pytest.approx([0.0, 0.6, 0.8])


@pytest.mark.parametrize(
    "response",
    [
        {},
        {"data": []},
        {"data": [{"index": 1, "embedding": [1] * 8}]},
        {"data": [{"index": 0, "embedding": [0] * 8}]},
        {"data": [{"index": 0, "embedding": [float("nan")] * 8}]},
        {"data": [{"index": 0, "embedding": [True] * 8}]},
        {"data": [{"index": 0, "embedding": [1, 2]}]},
    ],
)
def test_embeddings_never_invent_or_repair_invalid_vectors(response: object) -> None:
    with pytest.raises(local.LocalEmbeddingError):
        local.parse_embeddings(response, 1)


def test_chunks_are_bounded_exact_original_overlapping_passages() -> None:
    content = "Förderung Haus\n" * 300
    chunks = service.text_chunks(content)
    assert chunks and chunks[0][0] == 0 and chunks[-1][1] == len(content)
    for start, end, chunk in chunks:
        assert chunk == content[start:end]
        assert len(chunk) <= service.CHUNK_CHARS
    assert all(
        left[1] - right[0] == service.CHUNK_OVERLAP
        for left, right in zip(chunks, chunks[1:], strict=False)
    )
    assert not service.text_chunks(" " * 100)
    assert not service.text_chunks("x" * (service.MAX_PAGE_CHARS + 1))
    assert len(service.text_chunks("x" * service.MAX_PAGE_CHARS)) * 4 <= local.MAX_EMBEDDING_INPUTS


def test_lexical_scope_and_bounded_pages(monkeypatch: pytest.MonkeyPatch) -> None:
    household, collection = uuid4(), uuid4()
    require = AsyncMock()
    monkeypatch.setattr(service.collections, "require_collection", require)
    session = AsyncMock()
    row_a, row_b = hit_row(page=4), hit_row(page=2)
    session.execute.return_value = result_rows(row_a, row_b)
    found = run_now(
        service.search_passages(session, household, "KfW", collection_id=collection, limit=1)
    )
    assert found.has_more and len(found.items) == 1 and found.items[0].page == 4
    require.assert_awaited_once_with(session, household, collection)
    assert_rls_only(session)
    statement, params = session.execute.await_args.args
    sql = str(statement)
    assert "p.household_id = :household_id" in sql
    assert "d.household_id = :household_id" in sql
    # Gesundheitsbelege findet der Volltext, soweit RLS sie zeigt.
    assert service.GENERAL_ONLY not in sql
    assert "c.id = :collection_id" in sql and "household_document_collection_members" in sql
    assert "to_tsvector('german', p.text)" in sql and "ts_headline" in sql
    assert params["fetch_limit"] == 2 and params["q"] == "KfW"
    assert params["collection_id"] == str(collection)
    assert "KfW" not in sql
    assert set(statement.compile().params) <= params.keys()


def test_foreign_collection_rejected_never_falls_back(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        service.collections, "require_collection", AsyncMock(side_effect=HTTPException(404))
    )
    session = AsyncMock()
    with pytest.raises(HTTPException) as exc:
        run_now(service.search_passages(session, uuid4(), "Text", collection_id=uuid4()))
    assert exc.value.status_code == 404
    session.execute.assert_not_awaited()


def test_hybrid_falls_back_without_configuration(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(local, "configured_local_embedding", lambda: None)
    embed = AsyncMock()
    monkeypatch.setattr(local, "embed", embed)
    session = AsyncMock()
    session.execute.return_value = result_rows(hit_row())
    found = run_now(service.search_passages(session, uuid4(), "Text", mode="hybrid"))
    assert found.semantic_status == "not_configured" and found.items[0].source == "lexical"
    assert not found.has_more
    embed.assert_not_awaited()
    assert session.execute.await_count == 1
    assert_rls_only(session)


def test_hybrid_fuses_semantics_by_page_and_discloses_scan_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config = local.local_embedding_config("http://localhost/v1", "model")
    assert config
    monkeypatch.setattr(local, "configured_local_embedding", lambda: config)
    embed = AsyncMock(return_value=[[1.0] + [0.0] * 7])
    monkeypatch.setattr(local, "embed", embed)
    session = AsyncMock()
    shared = uuid4()
    lex = hit_row(document_id=shared, page=3, snippet="Original")
    sem = hit_row(document_id=shared, page=3, snippet="Ausschnitt")
    sem.scanned = service.MAX_VECTOR_SCAN + 1
    only = hit_row(page=7)
    session.execute.side_effect = [
        result_rows(lex),
        result_rows(1),
        result_rows(sem, only),
    ]
    found = run_now(service.search_passages(session, uuid4(), "Frage", mode="hybrid"))
    assert found.semantic_status == "used" and found.scan_capped
    assert [item.source for item in found.items] == ["both", "semantic"]
    assert found.items[0].document_id == shared and found.items[0].snippet == "Original"
    embed.assert_awaited_once_with(config, ["Frage"], timeout=8.0)
    statement, params = session.execute.await_args.args
    # Der Embedding-Index bleibt ohne Gesundheitsbelege.
    assert service.GENERAL_ONLY in str(statement)
    assert "e.page_digest = md5(p.text)" in str(statement)
    assert "cardinality(e.embedding) = :dim" in str(statement)
    assert params["scan_limit"] == service.MAX_VECTOR_SCAN + 1
    assert set(statement.compile().params) <= params.keys()


def test_indexer_embeds_only_selected_pages_and_skips_stale_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config = local.local_embedding_config("http://localhost/v1", "model")
    assert config
    monkeypatch.setattr(local, "configured_local_embedding", lambda: config)
    stale = SimpleNamespace(id=uuid4(), document_id=uuid4(), content="Quelle", digest="digest")
    session = AsyncMock()
    session.execute.side_effect = [result_rows(), result_rows(stale), result_rows()]
    embed = AsyncMock(return_value=[[1.0] + [0.0] * 7])
    monkeypatch.setattr(local, "embed", embed)
    found = run_now(service.index_next_pages(session, uuid4(), None, 1))
    assert found.indexed_pages == 0 and found.skipped_changed_pages == 1 and found.has_more
    embed.assert_awaited_once_with(config, ["Quelle"])
    assert session.execute.await_count == 3
    # Nur allgemeine Dokumente gehen zum Embedding-Modell.
    assert_general_only(session)
    assert service.GENERAL_ONLY in str(session.execute.await_args_list[1].args[0])
    assert "for update of p" in str(session.execute.await_args.args[0])


def test_rank_fusion_uses_exact_page_not_only_document_id() -> None:
    document_id = uuid4()
    first = DocumentPassageHit(
        document_id=document_id,
        title="Haus",
        page=1,
        snippet="A",
        document_date=None,
        is_superseded=False,
        source="lexical",
    )
    second = first.model_copy(update={"page": 2, "source": "semantic", "snippet": "B"})
    assert {hit.page for hit in service.fusion([first], [second], 2)} == {1, 2}
