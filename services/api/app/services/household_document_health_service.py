"""Gesundheitsbelege im DMS zuordnen, Zuordnung aufheben, Vorschlag ablehnen.

Die Erkennung im Worker ordnet sichere Treffer selbst zu und schlaegt den
Rest vor (worker/household_documents/health_bridge.py). Hier entscheidet der
Nutzer: ein Dokument einer Person zuordnen (es wird damit privat und in
Erstattungen gefuehrt), die Zuordnung wieder aufheben oder sagen, dass es kein
Gesundheitsbeleg ist. Alles laeuft unter RLS; die Policies pruefen die
Gesundheitsfreigabe zusaetzlich zu den Pruefungen hier.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.schemas.household_document import HouseholdDocumentDetail
from app.services import health_document_adoption as adoption
from app.services import household_document_queries as queries
from app.services import household_document_service as documents


@dataclass(frozen=True)
class HealthAssignment:
    document: HouseholdDocumentDetail
    # Eingereihte PKV-Auslese; die Route weckt dann die KI-Warteschlange.
    task_id: UUID | None


async def _document_state(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> Any:
    row = (
        await session.execute(
            text(
                "select id, health_person_id, health_detection from household_documents "
                "where household_id = :household_id and id = :document_id"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        raise queries.not_found()
    return row


async def assign_health_person(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    document_id: UUID,
    person_id: UUID,
) -> HealthAssignment:
    """Ordnet das Dokument einer versicherten Person zu und fuehrt es in
    Erstattungen. Idempotent: ist es schon zugeordnet, bleibt alles, wie es ist."""
    person = (
        await session.execute(
            text(
                "select id, coalesce(health_can_manage_person(id), false) as can_manage "
                "from health_insured_persons where household_id = :household_id "
                "and id = :person_id and is_active"
            ),
            {"household_id": str(household_id), "person_id": str(person_id)},
        )
    ).first()
    if person is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="insured_person_not_found"
        )
    if not person.can_manage:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="health_person_not_manageable"
        )
    await documents.require_editable(session, household_id, [document_id])
    state = await _document_state(session, household_id, document_id)
    previous = state.health_detection or {}
    detection = adoption.detection_payload(
        "adopted",
        by="user",
        person_id=person_id,
        document_type=previous.get("document_type"),
    )
    try:
        result = await adoption.adopt(
            session,
            household_id=household_id,
            document_id=document_id,
            person_id=person_id,
            detection=detection,
            actor_id=user_id,
            max_pages=get_settings().health_document_max_pages,
        )
    except adoption.AdoptionError as exc:
        code = {
            "household_document_not_found": status.HTTP_404_NOT_FOUND,
            "health_document_page_limit": status.HTTP_422_UNPROCESSABLE_ENTITY,
        }.get(exc.code, status.HTTP_409_CONFLICT)
        raise HTTPException(status_code=code, detail=exc.code) from exc
    detail = await queries.get_document_detail(session, household_id, document_id)
    return HealthAssignment(document=detail, task_id=result.task_id)


async def unassign_health_person(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> HouseholdDocumentDetail:
    """Macht einen Gesundheitsbeleg wieder zum allgemeinen Dokument.

    Nur, solange er nicht in Erstattungen gefuehrt wird: sonst hingen Auslese
    und Vorgang an einem Dokument, das jeder im Haushalt sieht. Erst dort
    entfernen, dann aufheben.
    """
    await documents.require_editable(session, household_id, [document_id])
    state = await _document_state(session, household_id, document_id)
    if state.health_person_id is None:
        return await queries.get_document_detail(session, household_id, document_id)
    facet = (
        await session.execute(
            text(
                "select id from reimbursement_documents where household_id = :household_id "
                "and household_document_id = :document_id"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if facet is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="household_document_in_reimbursements",
        )
    await adoption.set_detection(
        session,
        household_id=household_id,
        document_id=document_id,
        detection=adoption.detection_payload("dismissed", by="user"),
        health_person_id=None,
    )
    return await queries.get_document_detail(session, household_id, document_id)


async def dismiss_health_suggestion(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> HouseholdDocumentDetail:
    """"Kein Gesundheitsbeleg": der Vorschlag verschwindet, das Dokument ist
    ein allgemeines Dokument, und die Erkennung schlaegt es nicht erneut vor."""
    await documents.require_editable(session, household_id, [document_id])
    state = await _document_state(session, household_id, document_id)
    outcome = (state.health_detection or {}).get("outcome")
    if state.health_person_id is not None or outcome != "suggested":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="household_document_no_health_suggestion",
        )
    await adoption.set_detection(
        session,
        household_id=household_id,
        document_id=document_id,
        detection=adoption.detection_payload("dismissed", by="user"),
    )
    return await queries.get_document_detail(session, household_id, document_id)
