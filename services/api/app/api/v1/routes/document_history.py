"""Haushalts-DMS: lesende Historie der Metadaten-Aenderungen."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_household_session
from app.schemas.document_history import DocumentHistoryList
from app.services.document_history_service import list_document_history

router = APIRouter(prefix="/documents/history", tags=["documents"])
HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]


@router.get("/{document_id}", response_model=DocumentHistoryList)
async def document_history(
    document_id: UUID,
    session_ctx: HouseholdSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> DocumentHistoryList:
    session, household_id = session_ctx
    return await list_document_history(
        session, household_id, document_id, limit=limit, offset=offset
    )
