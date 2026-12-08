"""Gemeinsame seitenbezogene Wissenssuche für Web und Thea.

Volltext liefert direkt Seiten statt einer Dokumentliste. Optionale lokale
Embeddings werden ausdrücklich, in kleinen Editor-Stapeln pro Seite erstellt.
Die Suche liest ausschließlich den durch RLS sichtbaren Haushaltsbestand:
Gesundheitsbelege findet die Volltextsuche nur mit Gesundheitsfreigabe. Der
Embedding-Index bleibt ohne Gesundheitsbelege und offene Vorschläge.
Seiten-ID und Textdigest verhindern veraltete Fundstellen nach neuer OCR.
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.document_passages import (
    DocumentEmbeddingIndexResult,
    DocumentEmbeddingStatus,
    DocumentPassageHit,
    DocumentPassageResults,
    PassageMode,
    PassageSource,
)
from app.services import document_local_embeddings as local
from app.services import household_document_collection_service as collections
from app.services.household_document_queries import GENERAL_ONLY, restrict_to_general_documents

MAX_QUERY = 300
MAX_RESULTS = 30
MAX_OFFSET = 2_000
MAX_SNIPPET = 1_500
MAX_INDEX_PAGES = 4
MAX_PAGE_CHARS = 20_000
CHUNK_CHARS = 1_500
CHUNK_OVERLAP = 200
# Begrenzter exakter Vektorscan ohne pgvector. Bei größeren Beständen
# ausdrücklich als unvollständig gekennzeichnet; Volltext bleibt vollständig.
MAX_VECTOR_SCAN = 2_000

_QUERY = "websearch_to_tsquery('german', :q)"
_VECTOR = "to_tsvector('german', p.text)"
_HEADLINE = "StartSel=«, StopSel=», MaxFragments=2, MaxWords=42, MinWords=14, FragmentDelimiter= … "
_DOCUMENT_JOIN = (
    "join household_documents d on d.id = p.document_id and d.household_id = p.household_id"
)
_JOIN = f"household_document_pages p {_DOCUMENT_JOIN}"
_SUPERSEDED = (
    "exists (select 1 from household_documents newer where newer.household_id = d.household_id "
    "and newer.supersedes_id = d.id) as is_superseded"
)
_OUTPUT = f"d.id as document_id, d.title, p.page_number as page, d.document_date, {_SUPERSEDED}"
_VALID_INDEX_PAGE = "char_length(p.text) <= :max_page_chars"
_INDEXED = (
    "exists (select 1 from household_document_passage_embeddings e "
    "where e.household_id = p.household_id and e.document_id = p.document_id "
    "and e.page_id = p.id and e.model_key = :model_key and e.page_digest = md5(p.text))"
)


async def _scope(
    session: AsyncSession,
    household_id: UUID,
    collection_id: UUID | None,
    *,
    general_only: bool = True,
) -> tuple[str, dict[str, Any]]:
    # Doppelte explizite Haushaltseinschränkung zusätzlich zu den
    # RLS-Policies der Seitentabelle, Dokumente und Sammlungen.
    conditions = (
        "p.household_id = :household_id and d.household_id = :household_id "
        "and d.status = 'ready' and p.text ~ '\\S'"
    )
    params: dict[str, Any] = {"household_id": str(household_id)}
    if collection_id is not None:
        # Ein fremder oder gelöschter Ordner ist ein Fehler, kein Fallback
        # auf den gesamten Haushalt.
        await collections.require_collection(session, household_id, collection_id)
        # Eine Akte umfasst ihre Unterakten - wie die Dokumentliste.
        conditions += f" and {collections.subtree_membership_sql()}"
        params["collection_id"] = str(collection_id)
    if general_only:
        # Gesundheitsbelege und offene Vorschlaege gehen nie zum
        # Embedding-Modell: fuer den Rest der Transaktion per RLS ausgeblendet,
        # zusaetzlich ausdruecklich in der Bedingung.
        await restrict_to_general_documents(session)
        conditions += f" and {GENERAL_ONLY}"
    return conditions, params


def _hit(row: Any, source: PassageSource) -> DocumentPassageHit:
    return DocumentPassageHit(
        document_id=row.document_id,
        title=row.title,
        page=row.page,
        snippet=row.snippet,
        document_date=row.document_date,
        is_superseded=row.is_superseded,
        source=source,
    )


async def _lexical_hits(
    session: AsyncSession,
    where: str,
    params: dict[str, Any],
    q: str,
    limit: int,
    offset: int,
) -> tuple[list[DocumentPassageHit], bool]:
    # Der GIN-Ausdruck entspricht exakt dem Index im Schema. Headline wird
    # erst für die kleine Trefferseite erzeugt, niemals für den ganzen Bestand.
    rows = (
        await session.execute(
            text(
                "with ranked as materialized ("
                f"select p.id, ts_rank_cd({_VECTOR}, {_QUERY}) as rank from {_JOIN} "
                f"where {where} and {_VECTOR} @@ {_QUERY} "
                "order by rank desc, p.id limit :fetch_limit offset :offset"
                f") select {_OUTPUT}, "
                f"left(ts_headline('german', p.text, {_QUERY}, :headline), :max_snippet) "
                "as snippet "
                "from ranked r join household_document_pages p on p.id = r.id "
                f"{_DOCUMENT_JOIN} "
                "order by r.rank desc, p.id"
            ),
            {
                **params,
                "q": q,
                "fetch_limit": limit + 1,
                "offset": offset,
                "headline": _HEADLINE,
                "max_snippet": MAX_SNIPPET,
            },
        )
    ).all()
    return [_hit(row, "lexical") for row in rows[:limit]], len(rows) > limit


def text_chunks(content: str) -> list[tuple[int, int, str]]:
    """Originalausschnitte mit überlappenden Zeichenpositionen, nie Text erfinden."""
    if len(content) > MAX_PAGE_CHARS:
        return []
    chunks: list[tuple[int, int, str]] = []
    start = 0
    while start < len(content):
        end = min(len(content), start + CHUNK_CHARS)
        value = content[start:end]
        if value.strip():
            chunks.append((start, end, value))
        if end == len(content):
            break
        start = end - CHUNK_OVERLAP
    return chunks


async def embedding_status(
    session: AsyncSession, household_id: UUID, collection_id: UUID | None
) -> DocumentEmbeddingStatus:
    where, params = await _scope(session, household_id, collection_id)
    config = local.configured_local_embedding()
    if not config:
        return DocumentEmbeddingStatus(configured=False)
    row = (
        await session.execute(
            text(
                f"select count(*) filter (where {_VALID_INDEX_PAGE}) as eligible_pages, "
                f"count(*) filter (where {_VALID_INDEX_PAGE} and {_INDEXED}) as indexed_pages, "
                f"count(*) filter (where not ({_VALID_INDEX_PAGE})) as oversized_pages "
                f"from {_JOIN} where {where}"
            ),
            {**params, "max_page_chars": MAX_PAGE_CHARS, "model_key": config.model_key},
        )
    ).one()
    return DocumentEmbeddingStatus(
        configured=True,
        eligible_pages=row.eligible_pages,
        indexed_pages=row.indexed_pages,
        oversized_pages=row.oversized_pages,
    )


async def index_next_pages(
    session: AsyncSession,
    household_id: UUID,
    collection_id: UUID | None,
    pages: int,
) -> DocumentEmbeddingIndexResult:
    if not 1 <= pages <= MAX_INDEX_PAGES:
        raise HTTPException(422, detail="document_embedding_batch_invalid")
    where, params = await _scope(session, household_id, collection_id)
    config = local.configured_local_embedding()
    if not config:
        raise HTTPException(409, detail="document_embeddings_not_configured")
    params = {**params, "max_page_chars": MAX_PAGE_CHARS, "model_key": config.model_key}
    rows = (
        await session.execute(
            text(
                "select p.id, p.document_id, p.text as content, md5(p.text) as digest "
                f"from {_JOIN} where {where} and {_VALID_INDEX_PAGE} and not ({_INDEXED}) "
                "order by d.created_at, p.page_number, p.id limit :batch"
            ),
            {**params, "batch": pages + 1},
        )
    ).all()
    selected = rows[:pages]
    had_more = len(rows) > pages
    chunks_by_page = [text_chunks(row.content) for row in selected]
    flat = [chunk[2] for chunks in chunks_by_page for chunk in chunks]
    if not flat:
        return DocumentEmbeddingIndexResult(indexed_pages=0, indexed_passages=0, has_more=had_more)
    try:
        vectors = await local.embed(config, flat)
    except local.LocalEmbeddingError:
        raise HTTPException(503, detail="document_embeddings_unavailable") from None

    # Erst jetzt sperren, nicht während des Modellaufrufs. Jeder Indexstapel
    # ist atomar und wird bei geändertem OCR-Text ausgelassen.
    indexed_pages = indexed_passages = skipped = 0
    position = 0
    work = []
    for row, chunks in zip(selected, chunks_by_page, strict=True):
        work.append((row, chunks, vectors[position : position + len(chunks)]))
        position += len(chunks)
    # Deterministische Sperrreihenfolge für parallele Editor-Aufrufe.
    for row, chunks, page_vectors in sorted(work, key=lambda item: str(item[0].id)):
        if not chunks:
            continue
        locked = (
            await session.execute(
                text(
                    f"select p.id from {_JOIN} where {where} "
                    "and p.id = :page_id and md5(p.text) = :digest for update of p"
                ),
                {**params, "page_id": str(row.id), "digest": row.digest},
            )
        ).first()
        if locked is None:
            skipped += 1
            continue
        local_params = {
            "household_id": str(household_id),
            "document_id": str(row.document_id),
            "page_id": str(row.id),
            "digest": row.digest,
            "model_key": config.model_key,
        }
        # Ersetze nur diesen abgeleiteten Index, niemals Dokumente/Originale.
        await session.execute(
            text(
                "delete from household_document_passage_embeddings "
                "where household_id = :household_id and page_id = :page_id "
                "and model_key = :model_key"
            ),
            local_params,
        )
        await session.execute(
            text(
                "insert into household_document_passage_embeddings "
                "(household_id, document_id, page_id, page_digest, model_key, "
                "chunk_start, chunk_end, embedding) values "
                "(:household_id, :document_id, :page_id, :digest, :model_key, "
                ":chunk_start, :chunk_end, cast(:embedding as real[]))"
            ),
            [
                {
                    **local_params,
                    "chunk_start": start,
                    "chunk_end": end,
                    "embedding": embedding,
                }
                for (start, end, _), embedding in zip(chunks, page_vectors, strict=True)
            ],
        )
        indexed_pages += 1
        indexed_passages += len(chunks)
    return DocumentEmbeddingIndexResult(
        indexed_pages=indexed_pages,
        indexed_passages=indexed_passages,
        skipped_changed_pages=skipped,
        has_more=had_more or skipped > 0,
    )


async def clear_index(
    session: AsyncSession, household_id: UUID, collection_id: UUID | None
) -> None:
    """Nur abgeleitete Vektoren des angegebenen Bereichs zurücksetzen."""
    # Ohne Sperre: liegen noch Vektoren eines spaeteren Gesundheitsbelegs
    # vor, gehen sie hier mit weg (Loeschen gibt keinen Inhalt heraus).
    where, params = await _scope(session, household_id, collection_id, general_only=False)
    await session.execute(
        text(
            "delete from household_document_passage_embeddings e "
            "using household_document_pages p, household_documents d "
            "where e.household_id = p.household_id and e.document_id = p.document_id "
            "and e.page_id = p.id and d.id = p.document_id "
            f"and d.household_id = p.household_id and {where}"
        ),
        params,
    )


async def _semantic_hits(
    session: AsyncSession,
    where: str,
    params: dict[str, Any],
    config: local.LocalEmbeddingConfig,
    query: list[float],
    limit: int,
) -> tuple[list[DocumentPassageHit], bool]:
    # Weder pgvector noch ein Cloud-Dienst ist Voraussetzung. Ein begrenzter
    # exakter Cosinusvergleich normalisierter Vektoren liefert die beste
    # Passage pro Seite. Ältere oder anders dimensionierte Indizes zählen
    # nicht; bei großen Beständen sichtbar auf aktuelle Kandidaten begrenzt.
    rows = (
        await session.execute(
            text(
                "with candidates as materialized (select e.id, e.page_id, "
                "e.chunk_start, e.chunk_end, e.embedding "
                "from household_document_passage_embeddings e join household_document_pages p "
                "on e.page_id = p.id and e.document_id = p.document_id "
                f"and e.household_id = p.household_id {_DOCUMENT_JOIN} "
                f"where {where} and e.model_key = :model_key and e.page_digest = md5(p.text) "
                "and cardinality(e.embedding) = :dim and e.chunk_end <= char_length(p.text) "
                "order by e.created_at desc, e.id limit :scan_limit"
                "), scored as materialized (select c.id, c.page_id, c.chunk_start, c.chunk_end, "
                "(select sum(v.x::double precision * v.y::double precision) "
                "from unnest(c.embedding, cast(:query as real[])) as v(x,y)) as score "
                "from candidates c), best as (select distinct on (page_id) * from scored "
                "where score between -1.01 and 1.01 order by page_id, score desc, id), "
                "ranked as (select * from best order by score desc, id limit :limit) "
                f"select {_OUTPUT}, "
                "left(substring(p.text from r.chunk_start + 1 for r.chunk_end - r.chunk_start), "
                ":max_snippet) as snippet, (select count(*) from candidates) as scanned "
                "from ranked r join household_document_pages p on p.id = r.page_id "
                f"{_DOCUMENT_JOIN} order by r.score desc, r.id"
            ),
            {
                **params,
                "model_key": config.model_key,
                "query": query,
                "dim": len(query),
                "scan_limit": MAX_VECTOR_SCAN + 1,
                "limit": limit,
                "max_snippet": MAX_SNIPPET,
            },
        )
    ).all()
    return [_hit(row, "semantic") for row in rows], bool(rows and rows[0].scanned > MAX_VECTOR_SCAN)


def fusion(
    lexical: list[DocumentPassageHit],
    semantic: list[DocumentPassageHit],
    limit: int,
) -> list[DocumentPassageHit]:
    # Reciprocal Rank Fusion: FTS- und Modell-Scores sind nicht vergleichbar.
    ranks: dict[tuple[UUID, int], float] = {}
    chosen: dict[tuple[UUID, int], DocumentPassageHit] = {}
    for items in (lexical, semantic):
        for index, item in enumerate(items, start=1):
            key = (item.document_id, item.page)
            ranks[key] = ranks.get(key, 0.0) + 1.0 / (60 + index)
            if key in chosen:
                chosen[key] = chosen[key].model_copy(update={"source": "both"})
            else:
                chosen[key] = item
    ordered = sorted(ranks, key=lambda key: (-ranks[key], str(key[0]), key[1]))
    return [chosen[key] for key in ordered[:limit]]


async def search_passages(
    session: AsyncSession,
    household_id: UUID,
    q: str,
    *,
    collection_id: UUID | None = None,
    mode: PassageMode = "lexical",
    limit: int = 12,
    offset: int = 0,
) -> DocumentPassageResults:
    query = q.strip()
    if (
        not query
        or len(query) > MAX_QUERY
        or not 1 <= limit <= MAX_RESULTS
        or not 0 <= offset <= MAX_OFFSET
        or (mode == "hybrid" and offset != 0)
    ):
        raise HTTPException(422, detail="document_passage_query_invalid")
    # Volltext unter RLS (Gesundheitsbelege mit Freigabe); semantisch nur der
    # allgemeine Index - Gesundheitsbelege haben keine Embeddings.
    where, params = await _scope(session, household_id, collection_id, general_only=False)
    semantic_where = f"{where} and {GENERAL_ONLY}"
    hits, more = await _lexical_hits(session, where, params, query, limit, offset)
    result = DocumentPassageResults(
        items=hits, mode=mode, semantic_status="not_requested", offset=offset, has_more=more
    )
    if mode == "lexical":
        return result
    # Hybridsuche gibt bewusst eine begrenzte Top-Liste zurück, keine
    # irreführende Vollständigkeitsgarantie oder Offset-Paginierung.
    result.has_more = False
    config = local.configured_local_embedding()
    if not config:
        result.semantic_status = "not_configured"
        return result
    # Ohne Index muss die Suchfrage auch nicht zum lokalen Modell gehen.
    available = (
        await session.execute(
            text(f"select 1 from {_JOIN} where {semantic_where} and {_INDEXED} limit 1"),
            {**params, "model_key": config.model_key},
        )
    ).first()
    if available is None:
        result.semantic_status = "empty"
        return result
    try:
        vector = (await local.embed(config, [query], timeout=8.0))[0]
    except local.LocalEmbeddingError:
        result.semantic_status = "unavailable"
        return result
    semantic, capped = await _semantic_hits(
        session, semantic_where, params, config, vector, limit
    )
    if semantic:
        result.items = fusion(hits, semantic, limit)
        result.semantic_status = "used"
    else:
        result.semantic_status = "empty"
    result.scan_capped = capped
    return result
