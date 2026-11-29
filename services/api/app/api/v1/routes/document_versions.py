"""Read-only proposals for document versions and OCR page comparison."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_household_session
from app.schemas.document_versions import DocumentVersionComparison, DocumentVersionSuggestions
from app.services import document_version_service as service

router = APIRouter(prefix="/documents/versions", tags=["document-versions"])
HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]


@router.get("/compare", response_model=DocumentVersionComparison)
async def compare_versions(
    session_ctx: HouseholdSession,
    older_id: UUID,
    newer_id: UUID,
    older_page: Annotated[int, Query(ge=1, le=10000)] = 1,
    newer_page: Annotated[int, Query(ge=1, le=10000)] = 1,
) -> DocumentVersionComparison:
    db, household_id = session_ctx
    return await service.compare_versions(
        db, household_id, older_id, newer_id, older_page, newer_page
    )


@router.get("/{document_id}/suggestions", response_model=DocumentVersionSuggestions)
async def suggest_versions(
    session_ctx: HouseholdSession, document_id: UUID
) -> DocumentVersionSuggestions:
    db, household_id = session_ctx
    return await service.suggest_versions(db, household_id, document_id)
