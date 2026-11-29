"""Haushalts-DMS: Vorschlaege und bestaetigte Erinnerungen."""

from datetime import date
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_household_session, require_household_editor
from app.schemas.document_reminder import (
    DocumentReminder,
    DocumentReminderConfirm,
    DocumentReminderCreate,
    DocumentReminderList,
    DocumentReminderProposals,
    DocumentReminderUpdate,
    ReminderStatus,
)
from app.services import document_reminder_service as service

router = APIRouter(prefix="/documents/reminders", tags=["documents"])

HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]
HouseholdEditorSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]


@router.get("", response_model=DocumentReminderList)
async def list_reminders(
    session_ctx: HouseholdSession,
    document_id: UUID | None = None,
    status_filter: Annotated[ReminderStatus | None, Query(alias="status")] = None,
    until: date | None = None,
    limit: Annotated[int, Query(ge=1, le=service.MAX_REMINDER_LIST)] = 50,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> DocumentReminderList:
    session, household_id = session_ctx
    return await service.list_reminders(
        session,
        household_id,
        today=date.today(),
        document_id=document_id,
        status_filter=status_filter,
        until=until,
        limit=limit,
        offset=offset,
    )


@router.get("/proposals/{document_id}", response_model=DocumentReminderProposals)
async def suggest_reminders(
    document_id: UUID, session_ctx: HouseholdSession
) -> DocumentReminderProposals:
    session, household_id = session_ctx
    return await service.suggest_reminders(session, household_id, document_id)


@router.post("", response_model=DocumentReminder, status_code=status.HTTP_201_CREATED)
async def create_reminder(
    payload: DocumentReminderCreate, session_ctx: HouseholdEditorSession
) -> DocumentReminder:
    session, household_id = session_ctx
    return await service.create_manual_reminder(session, household_id, payload)


@router.post("/confirm", response_model=DocumentReminder)
async def confirm_reminder(
    payload: DocumentReminderConfirm, session_ctx: HouseholdEditorSession
) -> DocumentReminder:
    session, household_id = session_ctx
    return await service.confirm_reminder(session, household_id, payload)


@router.patch("/{reminder_id}", response_model=DocumentReminder)
async def update_reminder(
    reminder_id: UUID, payload: DocumentReminderUpdate, session_ctx: HouseholdEditorSession
) -> DocumentReminder:
    session, household_id = session_ctx
    return await service.update_reminder(session, household_id, reminder_id, payload)
