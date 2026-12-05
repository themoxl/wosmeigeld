"""Haushaltsnotizen: kurze Merkzettel ohne Buchung oder Dokument.

Kommen aus der Web-App oder aus Home Assistant (Sprachbefehl, Knopf), siehe
app/services/ha_action_service.py. Lesen darf jedes Mitglied, schreiben
owner und editor - wie bei allen Haushaltsdaten.
"""

from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    get_current_user,
    get_household_session,
    require_household_editor,
)
from app.auth.jwt import AuthenticatedUser
from app.schemas.note import Note, NoteCreate, NoteList, NoteUpdate

router = APIRouter(prefix="/notes", tags=["notes"])

HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]
HouseholdEditorSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]
CurrentUser = Annotated[AuthenticatedUser, Depends(get_current_user)]

# Name des Verfassers: eigenes Profil oder verknuepfte Haushaltsperson
# (fremde Profile sind per RLS nicht lesbar).
_SELECT = (
    "select n.id, n.body, n.source, n.created_by, n.done_at, n.created_at, n.updated_at, "
    "  coalesce(nullif(btrim(p.display_name), ''), "
    "    (select hp.name from household_people hp where hp.household_id = n.household_id "
    "       and hp.member_user_id = n.created_by and hp.is_active "
    "     order by hp.sort_order limit 1)) as created_by_label "
    "from household_notes n left join profiles p on p.user_id = n.created_by "
)


def _note(row: Any) -> Note:
    return Note(
        id=row.id,
        body=row.body,
        source=row.source,
        created_by=row.created_by,
        created_by_label=row.created_by_label,
        done_at=row.done_at,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


async def _load(session: AsyncSession, household_id: UUID, note_id: UUID) -> Note:
    row = (
        await session.execute(
            text(_SELECT + "where n.id = :id and n.household_id = :household_id"),
            {"id": str(note_id), "household_id": str(household_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="note_not_found")
    return _note(row)


@router.get("", response_model=NoteList)
async def list_notes(
    ctx: HouseholdSession,
    include_done: bool = False,
    limit: Annotated[int, Query(ge=1, le=200)] = 100,
) -> NoteList:
    session, household_id = ctx
    where = "where n.household_id = :household_id"
    if not include_done:
        where += " and n.done_at is null"
    rows = await session.execute(
        text(_SELECT + where + " order by n.done_at nulls first, n.created_at desc limit :limit"),
        {"household_id": str(household_id), "limit": limit},
    )
    open_count = (
        await session.execute(
            text(
                "select count(*) from household_notes "
                "where household_id = :household_id and done_at is null"
            ),
            {"household_id": str(household_id)},
        )
    ).scalar_one()
    return NoteList(items=[_note(row) for row in rows], open_count=int(open_count))


@router.post("", response_model=Note, status_code=status.HTTP_201_CREATED)
async def create_note(payload: NoteCreate, ctx: HouseholdEditorSession, user: CurrentUser) -> Note:
    session, household_id = ctx
    note_id = (
        await session.execute(
            text(
                "insert into household_notes (household_id, body, source, created_by) "
                "values (:household_id, :body, 'web', :user_id) returning id"
            ),
            {"household_id": str(household_id), "body": payload.body, "user_id": str(user.id)},
        )
    ).scalar_one()
    return await _load(session, household_id, UUID(str(note_id)))


@router.patch("/{note_id}", response_model=Note)
async def update_note(
    note_id: UUID, payload: NoteUpdate, ctx: HouseholdEditorSession, user: CurrentUser
) -> Note:
    session, household_id = ctx
    await _load(session, household_id, note_id)
    assignments = ["updated_at = now()"]
    params: dict[str, Any] = {"id": str(note_id), "household_id": str(household_id)}
    if payload.body is not None:
        assignments.append("body = :body")
        params["body"] = payload.body
    if payload.done is True:
        assignments += [
            "done_at = coalesce(done_at, now())",
            "done_by = coalesce(done_by, :user_id)",
        ]
        params["user_id"] = str(user.id)
    elif payload.done is False:
        assignments += ["done_at = null", "done_by = null"]
    await session.execute(
        text(
            f"update household_notes set {', '.join(assignments)} "
            "where id = :id and household_id = :household_id"
        ),
        params,
    )
    return await _load(session, household_id, note_id)


@router.delete("/{note_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_note(note_id: UUID, ctx: HouseholdEditorSession) -> Response:
    session, household_id = ctx
    await _load(session, household_id, note_id)
    await session.execute(
        text("delete from household_notes where id = :id and household_id = :household_id"),
        {"id": str(note_id), "household_id": str(household_id)},
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
