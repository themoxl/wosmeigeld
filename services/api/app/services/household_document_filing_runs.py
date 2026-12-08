"""KI-Ablage: Schalter, Anfragen, Laeufe und Rueckgaengig (API, unter RLS).

Die Ablage selbst laeuft als Hintergrund-KI-Task document_filing im Worker
(worker/ai/document_filing.py). Hier entstehen ihre Auftraege:

  * der Schalter pro Haushalt (nur der Owner: die Ablage liest im
    Hintergrund auch Gesundheitsbelege aller Personen); Umfang new = nur
    Dokumente ab dem Einschalten, all = auch der Bestand
  * "Mit KI aufraeumen": einschalten mit Umfang all und den ganzen Bestand
    als einen Lauf anfragen - ein Rueckgaengig fuer alles
  * Anfragen fuer eine Auswahl, eine Akte (samt Unterakten) oder den
    Eingang; nur, was der Nutzer verwalten darf

Laeufe, Journal und Rueckgaengig lesen nur, was RLS dem Nutzer zeigt.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.household_document_ai import (
    FILING_REQUEST_MAX_DOCUMENTS,
    DocumentAiChange,
    DocumentAiFilingState,
    DocumentAiRevertResult,
    DocumentAiRun,
    DocumentAiRunDetail,
    DocumentAiRunList,
    DocumentFilingRequest,
    DocumentFilingRequestResult,
    DocumentFilingSettings,
    DocumentFilingSettingsUpdate,
    DocumentMoveRequest,
    DocumentMoveResult,
    DocumentMoveSkip,
)
from app.services import household_document_collection_service as collections
from app.services import household_document_organize as organize

TASK_TYPE = "document_filing"
TASK_ROUTE = "/dokumente"

# Kommt ein Dokument fuer die Ablage infrage? Fertig gelesen, kein Duplikat,
# Gesundheitserkennung entschieden (kein offener Vorschlag) und keine
# PKV-Auslese mehr in Arbeit. Gilt in API und Worker (dort ohne RLS).
ELIGIBLE = (
    "d.status = 'ready' and d.duplicate_of_id is null "
    "and (d.health_detection is not null or d.health_person_id is not null) "
    "and coalesce(d.health_detection->>'outcome', '') <> 'suggested' "
    "and not exists (select 1 from reimbursement_documents f "
    "  where f.household_id = d.household_id and f.household_document_id = d.id "
    "  and f.processing_status in ('queued', 'extracting', 'needs_ocr'))"
)
REQUESTED = (
    "exists (select 1 from household_document_ai_filing a "
    "where a.household_id = d.household_id and a.document_id = d.id and a.outcome = 'requested')"
)
UNHANDLED = (
    "not exists (select 1 from household_document_ai_filing a "
    "where a.household_id = d.household_id and a.document_id = d.id)"
)
# Automatische Ablage: Umfang all oder ab dem Einschalten hochgeladen.
IN_SCOPE = "(cast(:scope as text) = 'all' or d.created_at >= cast(:enabled_at as timestamptz))"


def _h(household_id: UUID) -> dict[str, str]:
    return {"household_id": str(household_id)}


async def _is_owner(session: AsyncSession) -> bool:
    return bool(await session.scalar(text("select current_household_role() = 'owner'")))


async def _settings_row(session: AsyncSession, household_id: UUID) -> Any:
    return (
        await session.execute(
            text(
                "select enabled, scope, new_folder_share, enabled_at "
                "from household_document_filing_settings where household_id = :household_id"
            ),
            _h(household_id),
        )
    ).first()


async def open_task(session: AsyncSession, household_id: UUID) -> UUID | None:
    value = await session.scalar(
        text(
            "select id from ai_tasks where household_id = :household_id "
            "and task_type = :task_type and status in ('queued', 'running') "
            "order by queue_order limit 1"
        ),
        {**_h(household_id), "task_type": TASK_TYPE},
    )
    return UUID(str(value)) if value is not None else None


async def pending_count(session: AsyncSession, household_id: UUID, row: Any) -> int:
    auto = f"({UNHANDLED} and {IN_SCOPE})" if row is not None and row.enabled else "false"
    value = await session.scalar(
        text(
            "select count(*) from household_documents d where d.household_id = :household_id "
            f"and {ELIGIBLE} and ({REQUESTED} or {auto})"
        ),
        {
            **_h(household_id),
            "scope": row.scope if row is not None else "new",
            "enabled_at": row.enabled_at if row is not None else None,
        },
    )
    return int(value or 0)


async def get_settings(session: AsyncSession, household_id: UUID) -> DocumentFilingSettings:
    row = await _settings_row(session, household_id)
    return DocumentFilingSettings(
        enabled=bool(row.enabled) if row else False,
        scope=row.scope if row else "new",
        new_folder_share=float(row.new_folder_share) if row else 0.25,
        enabled_at=row.enabled_at if row else None,
        can_change=await _is_owner(session),
        pending=await pending_count(session, household_id, row),
        task_id=await open_task(session, household_id),
    )


async def update_settings(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    payload: DocumentFilingSettingsUpdate,
) -> DocumentFilingSettings:
    if not await _is_owner(session):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "document_filing_owner_only")
    provided = payload.model_fields_set
    await session.execute(
        text(
            "insert into household_document_filing_settings (household_id) "
            "values (:household_id) on conflict (household_id) do nothing"
        ),
        _h(household_id),
    )
    assignments = ["updated_at = now()"]
    params: dict[str, Any] = {**_h(household_id), "user_id": str(user_id)}
    if "enabled" in provided and payload.enabled is not None:
        # Einschaltzeit nur beim Wechsel von aus nach an: Umfang new zaehlt ab dort.
        assignments.append(
            "enabled_at = case when :enabled and not enabled then now() "
            "when :enabled then enabled_at else enabled_at end, "
            "enabled_by = case when :enabled and not enabled then cast(:user_id as uuid) "
            "else enabled_by end, enabled = :enabled"
        )
        params["enabled"] = payload.enabled
    if "scope" in provided and payload.scope is not None:
        assignments.append("scope = :scope")
        params["scope"] = payload.scope
    if "new_folder_share" in provided and payload.new_folder_share is not None:
        assignments.append("new_folder_share = :share")
        params["share"] = payload.new_folder_share
    await session.execute(
        text(
            f"update household_document_filing_settings set {', '.join(assignments)} "
            "where household_id = :household_id"
        ),
        params,
    )
    return await get_settings(session, household_id)


async def ensure_task(session: AsyncSession, household_id: UUID, user_id: UUID | None) -> UUID:
    """Ein offener Ablage-Task je Haushalt; ein laufender greift neue Anfragen
    zuerst auf."""
    # Derselbe Schluessel wie beim Einreihen der PKV-Auslese: das Einreihen
    # und das "Warteschlange leer" des Workers laufen nicht aneinander vorbei.
    await session.execute(
        text("select pg_advisory_xact_lock(hashtextextended(:household_id, 0))"),
        _h(household_id),
    )
    existing = await open_task(session, household_id)
    if existing is not None:
        return existing
    task_id = UUID(
        str(
            await session.scalar(
                text(
                    "insert into ai_tasks (household_id, task_type, input, route_path, "
                    "created_by, status_message) values (:household_id, :task_type, "
                    "'{}'::jsonb, :route, :created_by, 'Wartet auf die KI-Ablage') returning id"
                ),
                {
                    **_h(household_id),
                    "task_type": TASK_TYPE,
                    "route": TASK_ROUTE,
                    "created_by": str(user_id) if user_id else None,
                },
            )
        )
    )
    await session.execute(
        text("update ai_tasks set route_path = :route where id = :task_id"),
        {"task_id": str(task_id), "route": f"{TASK_ROUTE}?ai_task={task_id}"},
    )
    await session.execute(
        text(
            "insert into ai_task_events (task_id, household_id, stage, message) "
            "values (:task_id, :household_id, 'queued', "
            "'KI-Ablage wurde in die Warteschlange aufgenommen.')"
        ),
        {"task_id": str(task_id), **_h(household_id)},
    )
    return task_id


def _requestable(selection: str) -> str:
    # Nur, was der Nutzer verwalten darf (RLS der Ablagetabelle verlangt das).
    return (
        f"d.household_id = :household_id and {ELIGIBLE} and {selection} "
        "and household_document_visible(d.id, true)"
    )


async def _request(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    selection: str,
    params: dict[str, Any],
    *,
    limit: int | None,
) -> DocumentFilingRequestResult:
    where = _requestable(selection)
    ids = [
        str(value)
        for value in (
            await session.scalars(
                text(
                    f"select d.id from household_documents d where {where} "
                    "order by d.created_at, d.id" + (" limit :limit" if limit else "")
                ),
                {**_h(household_id), **params, "limit": limit},
            )
        ).all()
    ]
    if not ids:
        return DocumentFilingRequestResult(
            requested=0, task_id=await open_task(session, household_id)
        )
    run_id = await organize.begin_run(
        session, household_id, origin="request", requested_by=user_id
    )
    await session.execute(
        text(
            "insert into household_document_ai_filing (document_id, household_id, outcome, "
            "run_id, checked_at) select d.id, d.household_id, 'requested', :run_id, now() "
            "from household_documents d where d.household_id = :household_id "
            "and d.id = any(cast(:ids as uuid[])) "
            "on conflict (document_id) do update set outcome = 'requested', "
            "run_id = excluded.run_id, reason = null, possible_duplicate_of = null, "
            "checked_at = excluded.checked_at"
        ),
        {**_h(household_id), "run_id": str(run_id), "ids": ids},
    )
    await session.execute(
        text(
            "update household_document_ai_runs set counts = cast(:counts as jsonb) "
            "where household_id = :household_id and id = :run_id"
        ),
        {**_h(household_id), "run_id": str(run_id), "counts": json.dumps({"requested": len(ids)})},
    )
    task_id = await ensure_task(session, household_id, user_id)
    return DocumentFilingRequestResult(run_id=run_id, requested=len(ids), task_id=task_id)


async def _selection(
    session: AsyncSession, household_id: UUID, payload: DocumentFilingRequest
) -> tuple[str, dict[str, Any]]:
    params: dict[str, Any] = {}
    if payload.document_ids:
        selection = "d.id = any(cast(:ids as uuid[]))"
        params["ids"] = [str(item) for item in payload.document_ids]
    elif payload.collection_id is not None:
        await collections.require_collection(session, household_id, payload.collection_id)
        params["collection_id"] = str(payload.collection_id)
        selection = (
            collections.subtree_membership_sql("d")
            if payload.include_subfolders
            else (
                "exists (select 1 from household_document_collections c "
                "where c.household_id = d.household_id and c.id = :collection_id "
                f"and {collections.membership_sql('d', 'c')})"
            )
        )
    else:
        selection = "d.filed_at is null"
    return selection, params


@dataclass(frozen=True)
class RequestableCount:
    documents: int
    health_documents: int


async def count_requestable(
    session: AsyncSession, household_id: UUID, payload: DocumentFilingRequest
) -> RequestableCount:
    """Wie viele Dokumente request_filing mit dieser Auswahl anfragen wuerde
    (ohne Obergrenze) - fuer die Thea-Karte, dieselbe Regel wie der Endpunkt."""
    selection, params = await _selection(session, household_id, payload)
    row = (
        await session.execute(
            text(
                "select count(*) as documents, "
                "count(*) filter (where d.health_person_id is not null) as health_documents "
                f"from household_documents d where {_requestable(selection)}"
            ),
            {**_h(household_id), **params},
        )
    ).one()
    return RequestableCount(int(row.documents), int(row.health_documents))


async def request_filing(
    session: AsyncSession, household_id: UUID, user_id: UUID, payload: DocumentFilingRequest
) -> DocumentFilingRequestResult:
    selection, params = await _selection(session, household_id, payload)
    return await _request(
        session, household_id, user_id, selection, params, limit=FILING_REQUEST_MAX_DOCUMENTS
    )


async def cleanup(
    session: AsyncSession, household_id: UUID, user_id: UUID
) -> DocumentFilingRequestResult:
    """Einschalten (Umfang all) und den ganzen Bestand als einen Lauf anfragen.
    Zurueckgenommene Dokumente bleiben, wie sie sind."""
    await update_settings(
        session,
        household_id,
        user_id,
        DocumentFilingSettingsUpdate(enabled=True, scope="all"),
    )
    selection = (
        "not exists (select 1 from household_document_ai_filing a "
        "where a.household_id = d.household_id and a.document_id = d.id "
        "and a.outcome in ('requested', 'applied', 'no_change', 'reverted'))"
    )
    return await _request(session, household_id, user_id, selection, {}, limit=None)


# ---------------------------------------------------------------- Lesen

_CHANGE_SELECT = (
    "select c.id, c.run_id, c.seq, c.kind, c.document_id, c.collection_id, c.before, c.after, "
    "c.created_at, c.revert_status, c.reverts_change_id, "
    "(select r.revert_status from household_document_ai_changes r "
    " where r.household_id = c.household_id and r.reverts_change_id = c.id) as reverted, "
    "(select d.title from household_documents d "
    " where d.household_id = c.household_id and d.id = c.document_id) as document_title, "
    "(select k.name from household_document_collections k "
    " where k.household_id = c.household_id and k.id = c.collection_id) as collection_name "
    "from household_document_ai_changes c where c.household_id = :household_id "
)
_RUN_SELECT = (
    "select r.id, r.origin, r.status, r.model_name, r.prompt_version, r.counts, r.created_at, "
    "r.completed_at, r.reverted_at, "
    "(select count(*) from household_document_ai_changes c where c.household_id = r.household_id "
    " and c.run_id = r.id and c.kind <> 'revert') as change_count, "
    "(select count(*) from household_document_ai_changes c where c.household_id = r.household_id "
    " and c.run_id = r.id and c.kind <> 'revert' and not exists ("
    "   select 1 from household_document_ai_changes x "
    "   where x.household_id = c.household_id and x.reverts_change_id = c.id)) "
    " as open_change_count, "
    "(select count(distinct c.document_id) from household_document_ai_changes c "
    " where c.household_id = r.household_id and c.run_id = r.id "
    " and c.document_id is not null) as document_count "
    "from household_document_ai_runs r where r.household_id = :household_id "
)


def _change(row: Any) -> DocumentAiChange:
    return DocumentAiChange.model_validate(dict(row._mapping))


def _run(row: Any) -> dict[str, Any]:
    data = dict(row._mapping)
    data["counts"] = {
        str(key): int(value)
        for key, value in (data.get("counts") or {}).items()
        if isinstance(value, int)
    }
    return data


async def list_runs(session: AsyncSession, household_id: UUID, *, limit: int) -> DocumentAiRunList:
    rows = (
        await session.execute(
            text(_RUN_SELECT + "order by r.created_at desc, r.id limit :limit"),
            {**_h(household_id), "limit": limit},
        )
    ).all()
    return DocumentAiRunList(runs=[DocumentAiRun.model_validate(_run(row)) for row in rows])


async def get_run(session: AsyncSession, household_id: UUID, run_id: UUID) -> DocumentAiRunDetail:
    row = (
        await session.execute(
            text(_RUN_SELECT + "and r.id = :run_id"), {**_h(household_id), "run_id": str(run_id)}
        )
    ).first()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "document_ai_run_not_found")
    changes = (
        await session.execute(
            text(_CHANGE_SELECT + "and c.run_id = :run_id and c.kind <> 'revert' order by c.seq"),
            {**_h(household_id), "run_id": str(run_id)},
        )
    ).all()
    return DocumentAiRunDetail.model_validate(
        {**_run(row), "changes": [_change(change) for change in changes]}
    )


async def document_state(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> DocumentAiFilingState:
    exists = await session.scalar(
        text(
            "select exists (select 1 from household_documents "
            "where household_id = :household_id and id = :document_id)"
        ),
        {**_h(household_id), "document_id": str(document_id)},
    )
    if not exists:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "household_document_not_found")
    row = (
        await session.execute(
            text(
                "select a.outcome, a.reason, a.run_id, a.possible_duplicate_of, a.checked_at, "
                "(select d.title from household_documents d where d.household_id = a.household_id "
                " and d.id = a.possible_duplicate_of) as possible_duplicate_title "
                "from household_document_ai_filing a "
                "where a.household_id = :household_id and a.document_id = :document_id"
            ),
            {**_h(household_id), "document_id": str(document_id)},
        )
    ).first()
    changes = [
        _change(change)
        for change in (
            await session.execute(
                text(
                    _CHANGE_SELECT
                    + "and c.document_id = :document_id and c.kind <> 'revert' order by c.seq"
                ),
                {**_h(household_id), "document_id": str(document_id)},
            )
        ).all()
    ]
    state = DocumentAiFilingState(
        changes=changes,
        can_revert=any(change.reverted is None for change in changes),
    )
    if row is not None:
        state = state.model_copy(update=dict(row._mapping))
    return state


# ---------------------------------------------------------------- Rueckgaengig


def _revert_result(result: organize.RevertResult) -> DocumentAiRevertResult:
    return DocumentAiRevertResult(**result.summary())


async def revert_run(
    session: AsyncSession, household_id: UUID, user_id: UUID, run_id: UUID
) -> DocumentAiRevertResult:
    await get_run(session, household_id, run_id)
    return _revert_result(
        await organize.revert(session, household_id, run_id=run_id, user_id=user_id)
    )


async def revert_document(
    session: AsyncSession, household_id: UUID, user_id: UUID, document_id: UUID
) -> DocumentAiRevertResult:
    await document_state(session, household_id, document_id)
    return _revert_result(
        await organize.revert(session, household_id, document_id=document_id, user_id=user_id)
    )


async def not_duplicate(
    session: AsyncSession, household_id: UUID, user_id: UUID, document_id: UUID
) -> DocumentAiRevertResult:
    """Nimmt die Duplikat-Markierung zurueck. Das Paar wird nie wieder
    markiert (die Ruecknahme steht im Journal); das Dokument kommt danach
    wie ein neues in die automatische Ablage."""
    row = (
        await session.execute(
            text(
                "select d.duplicate_of_id, (select c.run_id from household_document_ai_changes c "
                "  where c.household_id = d.household_id and c.document_id = d.id "
                "  and c.kind = 'duplicate_marked' and not exists ("
                "    select 1 from household_document_ai_changes r "
                "    where r.household_id = c.household_id and r.reverts_change_id = c.id) "
                "  order by c.seq desc limit 1) as run_id "
                "from household_documents d where d.household_id = :household_id "
                "and d.id = :document_id for update"
            ),
            {**_h(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "household_document_not_found")
    if row.duplicate_of_id is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "household_document_not_duplicate")
    if row.run_id is None:
        # Ohne Journal (etwa aus einer Sicherung): nur die Markierung loesen.
        await session.execute(
            text(
                "update household_documents set duplicate_of_id = null "
                "where household_id = :household_id and id = :document_id"
            ),
            {**_h(household_id), "document_id": str(document_id)},
        )
        result = DocumentAiRevertResult(applied=1, conflicts=0, skipped=0)
    else:
        result = _revert_result(
            await organize.revert(
                session,
                household_id,
                run_id=UUID(str(row.run_id)),
                document_id=document_id,
                kinds=("duplicate_marked", "filed"),
                user_id=user_id,
                not_duplicate=True,
            )
        )
    await session.execute(
        text(
            "delete from household_document_ai_filing "
            "where household_id = :household_id and document_id = :document_id"
        ),
        {**_h(household_id), "document_id": str(document_id)},
    )
    return result


# ---------------------------------------------------------------- Verschieben


async def move_documents(
    session: AsyncSession, household_id: UUID, payload: DocumentMoveRequest
) -> DocumentMoveResult:
    """Legt Dokumente in eine vorhandene manuelle Akte (Nutzerentscheidung,
    etwa ueber eine Thea-Karte) und nimmt sie aus dem Eingang; optional
    zugleich aus einer anderen Akte heraus."""
    target = await collections.require_collection(session, household_id, payload.collection_id)
    if target.kind != "manual":
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_collection_smart_membership"
        )
    if payload.from_collection_id is not None:
        await collections.require_collection(session, household_id, payload.from_collection_id)
    moved = unchanged = 0
    skipped: list[DocumentMoveSkip] = []
    for document_id in sorted(dict.fromkeys(payload.document_ids), key=str):
        try:
            async with session.begin_nested():
                added = await collections.set_membership(
                    session, household_id, payload.collection_id, document_id, member=True
                )
                if (
                    payload.from_collection_id is not None
                    and payload.from_collection_id != payload.collection_id
                ):
                    await collections.set_membership(
                        session,
                        household_id,
                        payload.from_collection_id,
                        document_id,
                        member=False,
                    )
                await session.execute(
                    text(
                        "update household_documents set filed_at = now() "
                        "where household_id = :household_id and id = :document_id "
                        "and filed_at is null"
                    ),
                    {**_h(household_id), "document_id": str(document_id)},
                )
        except HTTPException as exc:
            skipped.append(DocumentMoveSkip(document_id=document_id, reason=str(exc.detail)))
            continue
        if added:
            moved += 1
        else:
            unchanged += 1
    return DocumentMoveResult(moved=moved, unchanged=unchanged, skipped=skipped)
