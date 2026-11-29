"""Haushalts-DMS: explizite Ablageregeln und bestätigte Stapelverarbeitung."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_household_session, require_household_editor
from app.schemas.household_document_automation import (
    AutomationApply,
    AutomationApplyResult,
    AutomationPreview,
    AutomationRule,
    AutomationRuleInput,
    AutomationRuleUpdate,
)
from app.services import household_document_automation_service as service

router = APIRouter(prefix="/documents/automation", tags=["documents"])
HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]
HouseholdEditorSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]


@router.get("", response_model=list[AutomationRule])
async def list_rules(session_ctx: HouseholdSession) -> list[AutomationRule]:
    db, household_id = session_ctx
    return await service.list_rules(db, household_id)


@router.post("", response_model=AutomationRule, status_code=status.HTTP_201_CREATED)
async def create_rule(
    payload: AutomationRuleInput, session_ctx: HouseholdEditorSession
) -> AutomationRule:
    db, household_id = session_ctx
    return await service.create_rule(db, household_id, payload)


@router.put("/{rule_id}", response_model=AutomationRule)
async def update_rule(
    rule_id: UUID, payload: AutomationRuleUpdate, session_ctx: HouseholdEditorSession
) -> AutomationRule:
    db, household_id = session_ctx
    return await service.update_rule(db, household_id, rule_id, payload)


@router.delete("/{rule_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_rule(rule_id: UUID, session_ctx: HouseholdEditorSession) -> Response:
    db, household_id = session_ctx
    await service.delete_rule(db, household_id, rule_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{rule_id}/preview", response_model=AutomationPreview)
async def preview_rule(rule_id: UUID, session_ctx: HouseholdSession) -> AutomationPreview:
    db, household_id = session_ctx
    return await service.preview_rule(db, household_id, rule_id)


@router.post("/{rule_id}/apply", response_model=AutomationApplyResult)
async def apply_rule(
    rule_id: UUID, payload: AutomationApply, session_ctx: HouseholdEditorSession
) -> AutomationApplyResult:
    db, household_id = session_ctx
    return await service.apply_rule(db, household_id, rule_id, payload)
