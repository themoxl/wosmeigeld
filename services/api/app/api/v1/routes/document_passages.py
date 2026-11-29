"""Wissenssuche und ausdrücklich gestarteter lokaler Embedding-Index."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_household_session, require_household_editor
from app.schemas.document_passages import (
    DocumentEmbeddingIndexRequest,
    DocumentEmbeddingIndexResult,
    DocumentEmbeddingStatus,
    DocumentPassageResults,
    PassageMode,
)
from app.services import document_passage_service as service

router = APIRouter(prefix="/documents/passages", tags=["documents"])
HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]
HouseholdEditorSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]


@router.get("", response_model=DocumentPassageResults)
async def search_passages(
    ctx: HouseholdSession,
    q: Annotated[str, Query(min_length=1, max_length=service.MAX_QUERY)],
    collection_id: UUID | None = None,
    mode: PassageMode = "lexical",
    limit: Annotated[int, Query(ge=1, le=service.MAX_RESULTS)] = 12,
    offset: Annotated[int, Query(ge=0, le=service.MAX_OFFSET)] = 0,
) -> DocumentPassageResults:
    db, household_id = ctx
    return await service.search_passages(
        db, household_id, q, collection_id=collection_id, mode=mode, limit=limit, offset=offset
    )


@router.get("/status", response_model=DocumentEmbeddingStatus)
async def embedding_status(
    ctx: HouseholdSession, collection_id: UUID | None = None
) -> DocumentEmbeddingStatus:
    db, household_id = ctx
    return await service.embedding_status(db, household_id, collection_id)


@router.post("/index", response_model=DocumentEmbeddingIndexResult)
async def index_passages(
    ctx: HouseholdEditorSession, request: DocumentEmbeddingIndexRequest
) -> DocumentEmbeddingIndexResult:
    db, household_id = ctx
    return await service.index_next_pages(db, household_id, request.collection_id, request.pages)


@router.delete("/index", status_code=status.HTTP_204_NO_CONTENT)
async def clear_index(ctx: HouseholdEditorSession, collection_id: UUID | None = None) -> Response:
    db, household_id = ctx
    await service.clear_index(db, household_id, collection_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
