"""Globale Objekt- und Dokumentsuche des aktuellen Haushalts."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_household_session
from app.schemas.global_search import GlobalSearchResult, SearchScope
from app.services import global_search_service as service

router = APIRouter(prefix="/search", tags=["search"])
HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]


@router.get("", response_model=GlobalSearchResult)
async def global_search(
    session_ctx: HouseholdSession,
    response: Response,
    q: Annotated[str, Query(min_length=2, max_length=100)],
    scope: SearchScope = "all",
    per_domain: Annotated[int, Query(ge=1, le=8)] = 5,
) -> GlobalSearchResult:
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    session, household_id = session_ctx
    return await service.search_global(session, household_id, q, scope=scope, per_domain=per_domain)
