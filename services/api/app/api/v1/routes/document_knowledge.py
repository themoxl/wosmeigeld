"""Manuell eingefuegte Wissensnotizen/Webquellen zum DMS hinzufuegen."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_current_user, require_household_editor
from app.auth.jwt import AuthenticatedUser
from app.schemas.document_knowledge import KnowledgeDocumentCreate, KnowledgeDocumentResult
from app.services import document_knowledge_service as service
from app.services import household_document_dispatch as dispatch

router = APIRouter(prefix="/documents/knowledge", tags=["documents"])

HouseholdEditorSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]
CurrentUser = Annotated[AuthenticatedUser, Depends(get_current_user)]


@router.post("", response_model=KnowledgeDocumentResult, status_code=status.HTTP_201_CREATED)
async def capture_knowledge_document(
    payload: KnowledgeDocumentCreate,
    session_ctx: HouseholdEditorSession,
    user: CurrentUser,
    background: BackgroundTasks,
) -> KnowledgeDocumentResult:
    session, household_id = session_ctx
    result = await service.capture_knowledge_document(session, household_id, user.id, payload)
    if not result.reused:
        background.add_task(dispatch.enqueue_processing, result.document.id)
    return result
