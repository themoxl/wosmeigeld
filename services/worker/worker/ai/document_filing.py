"""KI-Ablage im Worker: Hintergrund-KI-Task document_filing.

Ein Task arbeitet Dokument fuer Dokument ab - zuerst die angefragten
(Auswahl, Akte, Eingang, "Mit KI aufraeumen"), dann bei eingeschalteter
Ablage die automatischen (Umfang new: ab dem Einschalten hochgeladen; all:
auch der Bestand). Reihenfolge: Bereich (allgemein, dann je Person), Typ,
Datum - so legt das erste Dokument einer Art die Akte an, und die folgenden
finden sie unter "neu in diesem Lauf".

Je Dokument drei Schritte:
  1. Lesen (eine Transaktion): Schnappschuss, Inhaltsfingerabdruck fuer den
     Altbestand nachholen, deterministische Duplikatpruefung, Kontext.
     Ein Duplikat ohne Investition wird markiert - ohne Modellaufruf.
  2. Modellaufruf ohne offene Transaktion.
  3. Anwenden (eigene Transaktion) ueber den gemeinsamen Baustein
     app/services/household_document_organize.py.

Abbrechen wirkt zwischen zwei Dokumenten. Wartet ein anderer
Hintergrund-Task oder ist die Zeitscheibe um, gibt der Task ab und reiht
sich neu ein. Ein Grund, der den Zustand von Server oder Modell beschreibt
(answers.ends_run), beendet den Task, ohne das Dokument als gescheitert zu
markieren; gleichartige Fehler einzelner Antworten in Folge loesen den
Notaus aus.

Laeuft ohne RLS: jede Abfrage nennt den Haushalt.
"""

from __future__ import annotations

import json
import math
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from typing import Any, Literal
from uuid import UUID

from app.llm import answers
from app.services import ai_answers
from app.services import ai_document_filing_service as filing_ai
from app.services import household_document_duplicates as duplicates
from app.services import household_document_filing_context as context
from app.services import household_document_filing_runs as runs
from app.services import household_document_organize as organize
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

# Laenger arbeitet ein Task nicht am Stueck: danach gibt er ab und reiht sich
# neu ein, damit andere Hintergrund-Tasks nicht stundenlang warten.
_TIME_SLICE_SECONDS = 20 * 60
# So viele gleichartige Fehler einzelner Antworten in Folge beenden den Task
# (wie der Notaus der Klassifizierung).
_CONSECUTIVE_ERROR_LIMIT = 2
# Der erste neue Pfad eines Laufs darf Ober- und Unterakte haben; danach
# waechst das Kontingent mit dem Anteil neuer Akten je Dokument.
_FIRST_PATH_FOLDERS = 2
# Wartezeit nach gescheiterten Tasks: verdoppelt sich je Fehlschlag in Folge.
_RETRY_BASE = timedelta(minutes=5)
_RETRY_MAX = timedelta(hours=6)

Ending = Literal["completed", "failed", "cancelled", "yielded"]


@dataclass
class FilingTaskResult:
    ending: Ending = "completed"
    processed: int = 0
    applied: int = 0
    no_change: int = 0
    skipped: int = 0
    failed: int = 0
    duplicates: int = 0
    folders_created: int = 0
    total: int = 0
    model_name: str | None = None
    reason_code: str | None = None
    error_message: str | None = None
    run_ids: set[UUID] = field(default_factory=set)

    def summary(self) -> dict[str, Any]:
        return {
            "processed": self.processed,
            "applied": self.applied,
            "no_change": self.no_change,
            "skipped": self.skipped,
            "failed": self.failed,
            "duplicates": self.duplicates,
            "folders_created": self.folders_created,
            "run_ids": sorted(str(run_id) for run_id in self.run_ids),
        }


@dataclass(frozen=True)
class _Settings:
    enabled: bool
    scope: str
    enabled_at: datetime | None
    new_folder_share: float


def _h(household_id: UUID) -> dict[str, str]:
    return {"household_id": str(household_id)}


async def _load_settings(session: AsyncSession, household_id: UUID) -> _Settings:
    row = (
        await session.execute(
            text(
                "select enabled, scope, enabled_at, new_folder_share "
                "from household_document_filing_settings where household_id = :household_id"
            ),
            _h(household_id),
        )
    ).first()
    if row is None:
        return _Settings(False, "new", None, 0.0)
    return _Settings(
        bool(row.enabled), str(row.scope), row.enabled_at, float(row.new_folder_share)
    )


def _candidate_sql(*, retry_failed: bool) -> str:
    """Angefragte Dokumente oder - bei eingeschalteter Ablage - Dokumente im
    Umfang ohne Ablagestand (und gescheiterte mit anderem Modell/Prompt)."""
    retry = (
        "or (a.outcome = 'failed' and (a.model_name is distinct from :model "
        "or a.prompt_version is distinct from :prompt_version))"
        if retry_failed
        else ""
    )
    return (
        "from household_documents d left join household_document_ai_filing a "
        "on a.household_id = d.household_id and a.document_id = d.id "
        f"where d.household_id = :household_id and {runs.ELIGIBLE} "
        "and (a.outcome = 'requested' or (cast(:enabled as boolean) and "
        f"{runs.IN_SCOPE} and (a.document_id is null {retry})))"
    )


def _candidate_params(
    household_id: UUID, settings: _Settings, model: str | None
) -> dict[str, Any]:
    return {
        **_h(household_id),
        "enabled": settings.enabled,
        "scope": settings.scope,
        "enabled_at": settings.enabled_at,
        "model": model,
        "prompt_version": filing_ai.PROMPT_VERSION,
    }


async def pending_total(
    session: AsyncSession, household_id: UUID, settings: _Settings, model: str | None
) -> int:
    value = await session.scalar(
        text("select count(*) " + _candidate_sql(retry_failed=True)),
        _candidate_params(household_id, settings, model),
    )
    return int(value or 0)


async def _next_document(
    session: AsyncSession,
    household_id: UUID,
    settings: _Settings,
    model: str | None,
    seen: set[UUID],
) -> tuple[UUID, UUID | None] | None:
    row = (
        await session.execute(
            text(
                "select d.id, case when a.outcome = 'requested' then a.run_id end as run_id "
                + _candidate_sql(retry_failed=True)
                + " and not (d.id = any(cast(:seen as uuid[]))) "
                "order by (a.outcome = 'requested') desc nulls last, "
                "d.health_person_id nulls first, d.doc_type nulls last, "
                "d.document_date nulls last, d.created_at, d.id limit 1"
            ),
            {
                **_candidate_params(household_id, settings, model),
                "seen": [str(item) for item in seen],
            },
        )
    ).first()
    if row is None:
        return None
    return UUID(str(row.id)), UUID(str(row.run_id)) if row.run_id else None


async def _auto_run(
    session: AsyncSession, household_id: UUID, task_id: UUID, model: str | None
) -> UUID:
    """Ein automatischer Lauf je Tag (ein Rueckgaengig fuer den Tag), solange
    er nicht zurueckgenommen ist."""
    existing = await session.scalar(
        text(
            "update household_document_ai_runs set status = 'open', completed_at = null "
            "where id = (select id from household_document_ai_runs "
            "  where household_id = :household_id and origin = 'auto' "
            "  and status in ('open', 'completed') and created_at >= date_trunc('day', now()) "
            "  order by created_at desc limit 1) "
            "returning id"
        ),
        _h(household_id),
    )
    if existing is not None:
        return UUID(str(existing))
    return await organize.begin_run(
        session,
        household_id,
        origin="auto",
        ai_task_id=task_id,
        model_name=model,
        prompt_version=filing_ai.PROMPT_VERSION,
    )


async def _bump(
    session: AsyncSession,
    household_id: UUID,
    run_id: UUID,
    deltas: dict[str, int],
    model: str | None,
) -> None:
    await session.execute(
        text(
            "update household_document_ai_runs r set counts = ("
            "  select coalesce(jsonb_object_agg(key, total), '{}'::jsonb) from ("
            "    select key, sum(value)::int as total from ("
            "      select key, value::int as value from jsonb_each_text(r.counts) "
            "      union all "
            "      select key, value::int from jsonb_each_text(cast(:deltas as jsonb))"
            "    ) parts group by key"
            "  ) merged"
            "), model_name = coalesce(r.model_name, :model), "
            "prompt_version = coalesce(r.prompt_version, :prompt_version) "
            "where r.household_id = :household_id and r.id = :run_id"
        ),
        {
            **_h(household_id),
            "run_id": str(run_id),
            "deltas": json.dumps(deltas),
            "model": model,
            "prompt_version": filing_ai.PROMPT_VERSION,
        },
    )


async def _allowance(
    session: AsyncSession, household_id: UUID, run_id: UUID, share: float
) -> int:
    """Wie viele neue Akten darf die naechste Antwort anlegen?"""
    if share <= 0:
        return 0
    row = (
        await session.execute(
            text(
                "select coalesce((r.counts->>'processed')::int, 0) as processed, "
                "(select count(*) from household_document_collections c "
                " where c.household_id = r.household_id and c.origin = 'ai' "
                " and c.ai_run_id = r.id) as created "
                "from household_document_ai_runs r "
                "where r.household_id = :household_id and r.id = :run_id"
            ),
            {**_h(household_id), "run_id": str(run_id)},
        )
    ).first()
    processed = int(row.processed) if row is not None else 0
    created = int(row.created) if row is not None else 0
    allowed = math.ceil(share * (processed + 1)) + _FIRST_PATH_FOLDERS - 1
    return max(0, allowed - created)


async def _backfill_digest(
    session: AsyncSession, household_id: UUID, document_id: UUID, pages: tuple[str, ...]
) -> None:
    """Altbestand: Inhaltsfingerabdruck aus dem gespeicherten Seitentext."""
    digest = duplicates.content_digest(pages)
    if digest is None:
        return
    await session.execute(
        text(
            "update household_documents set content_digest = :digest "
            "where household_id = :household_id and id = :document_id "
            "and content_digest is null"
        ),
        {**_h(household_id), "document_id": str(document_id), "digest": digest},
    )


async def _other_task_waiting(session: AsyncSession, household_id: UUID) -> bool:
    return bool(
        await session.scalar(
            text(
                "select exists (select 1 from ai_tasks where household_id = :household_id "
                "and status = 'queued' and not cancel_requested "
                "and task_type not in ('assistant_chat', :task_type))"
            ),
            {**_h(household_id), "task_type": runs.TASK_TYPE},
        )
    )


async def _close_runs(session: AsyncSession, household_id: UUID, run_ids: set[UUID]) -> None:
    """Laeufe ohne offene Anfragen gelten als abgeschlossen."""
    if not run_ids:
        return
    await session.execute(
        text(
            "update household_document_ai_runs r set status = 'completed', completed_at = now() "
            "where r.household_id = :household_id and r.id = any(cast(:ids as uuid[])) "
            "and r.status = 'open' and not exists (select 1 from household_document_ai_filing a "
            "  where a.household_id = r.household_id and a.run_id = r.id "
            "  and a.outcome = 'requested')"
        ),
        {**_h(household_id), "ids": [str(item) for item in run_ids]},
    )


async def run_document_filing(
    session: AsyncSession,
    household_id: UUID,
    task_id: UUID,
    report_progress: Callable[[int, int, str], Awaitable[None]],
    is_cancelled: Callable[[], Awaitable[bool]],
) -> FilingTaskResult:
    """Arbeitet die Ablage ab, bis nichts mehr ansteht, abgebrochen wird,
    abgegeben wird oder ein Fehler den Task beendet."""
    result = FilingTaskResult()
    settings = await _load_settings(session, household_id)
    if await pending_total(session, household_id, settings, None) == 0:
        await session.commit()
        return result

    prepared = await ai_answers.prepare(
        session, household_id, stage=filing_ai.STAGE, prompt_version=filing_ai.PROMPT_VERSION
    )
    await session.commit()
    if isinstance(prepared, ai_answers.Refused):
        result.ending = "failed"
        result.reason_code = prepared.reason_code
        result.error_message = prepared.message
        result.model_name = prepared.model
        return result
    ready = prepared
    model = ready.target.model
    result.model_name = model
    result.total = await pending_total(session, household_id, settings, model)
    await session.commit()

    started = time.monotonic()
    seen: set[UUID] = set()
    auto_run: UUID | None = None
    streak_code: str | None = None
    streak = 0

    try:
        while True:
            if await is_cancelled():
                result.ending = "cancelled"
                break
            if result.processed and (
                time.monotonic() - started >= _TIME_SLICE_SECONDS
                or await _other_task_waiting(session, household_id)
            ):
                result.ending = "yielded"
                break

            picked = await _next_document(session, household_id, settings, model, seen)
            if picked is None:
                break
            document_id, requested_run = picked
            seen.add(document_id)
            if requested_run is None:
                if auto_run is None:
                    auto_run = await _auto_run(session, household_id, task_id, model)
                run_id = auto_run
            else:
                run_id = requested_run
            result.run_ids.add(run_id)
            await report_progress(
                result.processed + 1,
                max(result.total, result.processed + 1),
                f"Dokument {result.processed + 1} von {max(result.total, result.processed + 1)}",
            )

            # 1. Lesen
            document = await context.load_document(session, household_id, document_id)
            if document is None:
                await session.commit()
                continue
            snapshot = document.snapshot
            await _backfill_digest(
                session, household_id, document_id, tuple(page for _, page in document.pages)
            )
            verdict = await duplicates.find(session, household_id, document_id)
            if verdict is not None and verdict.mark:
                marked = await organize.mark_duplicate(
                    session, household_id, document_id, verdict.original_id, run_id=run_id
                )
                if marked:
                    result.processed += 1
                    result.duplicates += 1
                    await _bump(
                        session, household_id, run_id,
                        {"processed": 1, "duplicates": 1}, model,
                    )
                    await session.commit()
                    continue
            person_id = snapshot.health_person_id
            entries = await context.load_scope_tree(
                session, household_id, person_id, run_id=run_id
            )
            tree = [entry for entry in entries if not entry.created_in_run]
            new_in_run = [entry for entry in entries if entry.created_in_run]
            vocabulary = await context.tag_vocabulary(session, household_id, person_id)
            allowance = await _allowance(
                session, household_id, run_id, settings.new_folder_share
            )
            await session.commit()

            # 2. Modellaufruf - ohne offene Transaktion
            data = filing_ai.FilingInput(
                document=document,
                tree=tree,
                new_in_run=new_in_run,
                vocabulary=vocabulary,
                new_folder_allowance=allowance,
            )
            call_ready = replace(
                ready,
                scope=replace(
                    ready.scope,
                    ai_task_id=task_id,
                    # Bei Gesundheitsbelegen kein Providertext im Protokoll.
                    log_error_details=person_id is None,
                ),
            )
            answer = await filing_ai.propose(
                call_ready, data, context.rank_folders(tree, document)
            )

            # 3. Anwenden
            if not answer.ok or answer.value is None:
                code = answer.reason_code or "model_output_unusable"
                await session.commit()  # Protokollzeile des Kerns
                if answers.ends_run(code):
                    result.ending = "failed"
                    result.reason_code = code
                    result.error_message = answer.message
                    break
                await organize.set_filing_state(
                    session, household_id, document_id, "failed", run_id=run_id,
                    reason=code, model_name=model, prompt_version=filing_ai.PROMPT_VERSION,
                )
                result.processed += 1
                result.failed += 1
                await _bump(session, household_id, run_id, {"processed": 1, "failed": 1}, model)
                await session.commit()
                streak = streak + 1 if code == streak_code else 1
                streak_code = code
                if streak >= _CONSECUTIVE_ERROR_LIMIT:
                    result.ending = "failed"
                    result.reason_code = code
                    result.error_message = answer.message
                    break
                continue

            streak, streak_code = 0, None
            applied = await organize.apply_document_plan(
                session,
                household_id,
                document_id,
                answer.value.plan,
                snapshot,
                run_id=run_id,
                model_name=model,
                prompt_version=filing_ai.PROMPT_VERSION,
                possible_duplicate_of=verdict.original_id if verdict is not None else None,
            )
            result.processed += 1
            result.folders_created += len(applied.created_collections)
            deltas = {"processed": 1, applied.outcome: 1}
            if applied.created_collections:
                deltas["folders_created"] = len(applied.created_collections)
            if applied.outcome == "applied":
                result.applied += 1
            elif applied.outcome == "no_change":
                result.no_change += 1
            else:
                result.skipped += 1
            await _bump(session, household_id, run_id, deltas, model)
            await session.commit()
    finally:
        await session.rollback()
        await _close_runs(session, household_id, result.run_ids)
        await session.commit()
    return result


# ---------------------------------------------------------------- Einreihen


async def _has_work(
    session: AsyncSession, household_id: UUID, settings: _Settings, since: datetime | None
) -> bool:
    """Steht etwas an? Nach einem Abbruch zaehlt nur, was danach kam: neue
    Anfragen oder neu hochgeladene Dokumente."""
    after = (
        " and (case when a.outcome = 'requested' then a.checked_at else d.created_at end) "
        "> cast(:since as timestamptz)"
        if since is not None
        else ""
    )
    return bool(
        await session.scalar(
            text(
                "select exists (select 1 " + _candidate_sql(retry_failed=False) + after + ")"
            ),
            {**_candidate_params(household_id, settings, None), "since": since},
        )
    )


async def _due_after_failures(
    session: AsyncSession, household_id: UUID
) -> tuple[bool, datetime | None]:
    """(darf eingereiht werden, Abbruchzeit): gescheiterte Tasks in Folge
    verlaengern die Wartezeit; nach einem Abbruch zaehlt nur Neues."""
    rows = (
        await session.execute(
            text(
                "select status, completed_at from ai_tasks "
                "where household_id = :household_id and task_type = :task_type "
                "and status in ('completed', 'failed', 'cancelled') "
                "order by queue_order desc limit 12"
            ),
            {**_h(household_id), "task_type": runs.TASK_TYPE},
        )
    ).all()
    if not rows:
        return True, None
    last = rows[0]
    if last.status == "cancelled":
        return True, last.completed_at
    streak = 0
    for row in rows:
        if row.status != "failed":
            break
        streak += 1
    if streak == 0 or last.completed_at is None:
        return True, None
    wait = min(_RETRY_BASE * (2 ** (streak - 1)), _RETRY_MAX)
    now = await session.scalar(text("select now()"))
    return bool(now - last.completed_at >= wait), None


async def enqueue_due(session: AsyncSession) -> list[UUID]:
    """Periodisch: einen Ablage-Task je Haushalt einreihen, wenn Anfragen offen
    sind oder die Ablage an ist und Dokumente im Umfang warten - nicht bei
    ausgeschalteter KI und nicht, solange schon ein Task offen ist. Liefert
    die Haushalte, deren Warteschlange geweckt werden soll."""
    households = (
        await session.scalars(
            text(
                "select h.id from households h "
                "join ai_household_settings s on s.household_id = h.id and s.is_enabled "
                "where (exists (select 1 from household_document_filing_settings f "
                "    where f.household_id = h.id and f.enabled) "
                "  or exists (select 1 from household_document_ai_filing a "
                "    where a.household_id = h.id and a.outcome = 'requested')) "
                "and not exists (select 1 from ai_tasks t where t.household_id = h.id "
                "  and t.task_type = :task_type and t.status in ('queued', 'running')) "
                "order by h.id"
            ),
            {"task_type": runs.TASK_TYPE},
        )
    ).all()
    woken: list[UUID] = []
    for value in households:
        household_id = UUID(str(value))
        due, since = await _due_after_failures(session, household_id)
        if not due:
            continue
        settings = await _load_settings(session, household_id)
        if not await _has_work(session, household_id, settings, since):
            continue
        await runs.ensure_task(session, household_id, None)
        await session.commit()
        woken.append(household_id)
    await session.commit()
    return woken
