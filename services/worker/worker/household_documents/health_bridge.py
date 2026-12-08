"""Vom DMS in die Erstattungen: Erkennung anwenden und Altbestand nachholen.

Der DMS-Worker liest jedes Dokument. Danach entscheidet die Erkennung
(health_detection.py), ob es ein Gesundheitsbeleg ist. Dieses Modul setzt das
Ergebnis um:

- sicherer Treffer, eindeutige Person und der Hochladende darf die Person
  verwalten: das Dokument wird als Erstattungsbeleg uebernommen
  (app.services.health_document_adoption.adopt) und die PKV-Auslese
  eingereiht;
- sonst ein Vorschlag (outcome=suggested), ueber den der Nutzer entscheidet;
- kein Gesundheitsbeleg: outcome=not_health.

Dokumente, die schon gelesen waren, bevor es die Erkennung gab (oder deren
Erkennung fehlt), holt detect_backlog nach - aus dem gespeicherten Seitentext,
ohne die Datei erneut zu lesen.

Quellakten: Liegt ein Dokument (von einem Nutzer oder dem Umzug abgelegt, nicht
von der KI-Ablage) in einer Quellakte fuer Erstattungen oder deren Unterakte,
gilt es als Gesundheitsbeleg (designated). Wer ein schon bewertetes Dokument
nachtraeglich dorthin legt, bekommt genau eine Nachpruefung; das Ergebnis
traegt designated=true. Entscheidungen des Nutzers (released, dismissed)
bleiben stehen.

Der Worker arbeitet ohne RLS; jede Anweisung filtert nach household_id.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any
from uuid import UUID

from app.core.config import get_settings
from app.services import health_document_adoption as adoption
from app.services import household_document_collection_service as collections
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from worker.household_documents import rules
from worker.household_documents.health_detection import (
    DETECTION_VERSION,
    HealthDetection,
    PersonRef,
    detect_health_document,
)

logger = logging.getLogger(__name__)

# Ergebnisse, die der Worker bei einer erneuten Verarbeitung neu bewerten darf.
# Alles andere ist eine Zuordnung oder eine Entscheidung des Nutzers.
_REDETECTABLE = frozenset({"not_health", "suggested"})


@dataclass(frozen=True)
class DetectionContext:
    persons: tuple[PersonRef, ...]
    payer_aliases: tuple[str, ...]


@dataclass(frozen=True)
class Applied:
    outcome: str
    # True, wenn eine PKV-Auslese eingereiht wurde: dann die KI-Warteschlange
    # des Haushalts wecken.
    task_enqueued: bool


def should_detect(
    health_person_id: Any, health_detection: Mapping[str, Any] | None
) -> bool:
    """Soll der Worker dieses Dokument (erneut) pruefen?"""
    if health_person_id is not None:
        return False
    if not health_detection:
        return True
    return str(health_detection.get("outcome") or "") in _REDETECTABLE


async def load_context(session: AsyncSession, household_id: UUID) -> DetectionContext:
    """Aktive versicherte Personen und Namen der Versicherer des Haushalts."""
    persons = (
        await session.execute(
            text(
                "select id, display_name, birth_date from health_insured_persons "
                "where household_id = :household_id and is_active order by created_at, id"
            ),
            {"household_id": str(household_id)},
        )
    ).all()
    aliases = (
        await session.execute(
            text(
                "select unnest(match_patterns) as alias from contract_provider_templates "
                "where is_active and default_category_key = 'health_insurance' "
                "union select lower(name) from reimbursement_payers "
                "where household_id = :household_id and is_active"
            ),
            {"household_id": str(household_id)},
        )
    ).all()
    return DetectionContext(
        persons=tuple(
            PersonRef(UUID(str(row.id)), str(row.display_name), row.birth_date)
            for row in persons
        ),
        payer_aliases=tuple(str(row.alias) for row in aliases if row.alias),
    )


async def in_source_folder(session: AsyncSession, household_id: UUID, document_id: UUID) -> bool:
    """Liegt das Dokument in einer Quellakte fuer Erstattungen?"""
    return bool(
        await session.scalar(
            text(
                "select " + collections.in_source_tree_sql("d") + " from household_documents d "
                "where d.household_id = :household_id and d.id = :document_id"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    )


def detect(
    pages: Sequence[str],
    context: DetectionContext,
    *,
    filename: str,
    title: str,
    page_count: int | None,
    user_doc_type: str | None,
    designated: bool = False,
) -> HealthDetection:
    guess = rules.classify("\n\n".join(pages))
    return detect_health_document(
        pages,
        filename=filename,
        title=title,
        persons=context.persons,
        payer_aliases=context.payer_aliases,
        page_count=page_count,
        max_pages=get_settings().health_document_max_pages,
        user_doc_type=user_doc_type,
        dms_type=guess.doc_type,
        dms_type_confident=guess.confident,
        designated=designated,
    )


def _payload(outcome: str, detection: HealthDetection, **extra: Any) -> dict[str, Any]:
    payload = adoption.detection_payload(
        outcome,
        by="worker",
        document_type=detection.document_type,
        person_id=detection.person_id,
        candidates=detection.candidate_person_ids,
        reason=extra.pop("reason", None) or detection.reason,
        signals=detection.signals,
    )
    payload["v"] = DETECTION_VERSION
    if "designated" in detection.signals:
        payload["designated"] = True
    return payload


async def apply(
    session: AsyncSession,
    *,
    household_id: UUID,
    document_id: UUID,
    uploaded_by: UUID | None,
    detection: HealthDetection,
) -> Applied:
    """Setzt das Ergebnis der Erkennung um. Der Aufrufer committet."""
    if not detection.is_health:
        await adoption.set_detection(
            session,
            household_id=household_id,
            document_id=document_id,
            detection=_payload("not_health", detection),
        )
        return Applied("not_health", False)

    reason: str | None = None
    person_id = detection.person_id
    if detection.certain and person_id is not None:
        if await adoption.uploader_can_manage(session, household_id, uploaded_by, person_id):
            try:
                async with session.begin_nested():
                    result = await adoption.adopt(
                        session,
                        household_id=household_id,
                        document_id=document_id,
                        person_id=person_id,
                        detection=_payload("adopted", detection),
                        actor_id=uploaded_by,
                        max_pages=get_settings().health_document_max_pages,
                    )
                return Applied(result.outcome, result.task_id is not None)
            except adoption.AdoptionError as exc:
                reason = exc.code
            except SQLAlchemyError:
                # Kein Dokumentinhalt im Log. Das Dokument bleibt lesbar; der
                # Nutzer entscheidet ueber den Vorschlag.
                logger.warning(
                    "Gesundheitsbeleg %s nicht automatisch uebernommen", document_id,
                    exc_info=True,
                )
                reason = "adoption_failed"
        else:
            reason = "uploader_cannot_manage"

    await adoption.set_detection(
        session,
        household_id=household_id,
        document_id=document_id,
        detection=_payload("suggested", detection, reason=reason),
    )
    return Applied("suggested", False)


async def _page_texts(session: AsyncSession, household_id: UUID, document_id: UUID) -> list[str]:
    rows = (
        await session.execute(
            text(
                "select text from household_document_pages where household_id = :household_id "
                "and document_id = :document_id order by page_number"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).all()
    return [str(row.text or "") for row in rows]


# Schon bewertet, aber noch nicht als Inhalt einer Quellakte nachgeprueft.
_SWEEP = (
    "d.status = 'ready' and d.health_person_id is null "
    "and coalesce(d.health_detection->>'outcome', '') in ('not_health', 'suggested') "
    "and coalesce(d.health_detection->>'designated', '') <> 'true'"
)


async def _sweep_candidates(
    session: AsyncSession, batch: int, skipped: set[UUID]
) -> list[tuple[UUID, UUID]]:
    households = (
        await session.scalars(
            text(
                "select distinct household_id from household_document_collections "
                "where reimbursement_source and kind = 'manual' order by household_id"
            )
        )
    ).all()
    found: list[tuple[UUID, UUID]] = []
    for household in households:
        rows = (
            await session.execute(
                text(
                    "select d.id from household_documents d "
                    f"where d.household_id = :household_id and {_SWEEP} "
                    f"and {collections.in_source_tree_sql('d')} "
                    "and not (d.id = any(cast(:skipped as uuid[]))) "
                    "order by d.created_at, d.id limit :batch"
                ),
                {
                    "household_id": str(household),
                    "batch": batch,
                    "skipped": [str(item) for item in skipped],
                },
            )
        ).all()
        found += [(UUID(str(row.id)), UUID(str(household))) for row in rows]
    return found


async def detect_backlog(session: AsyncSession, *, batch: int = 50, limit: int = 500) -> set[UUID]:
    """Prueft gelesene Dokumente ohne Erkennungsergebnis - und einmal die
    schon bewerteten, die inzwischen in einer Quellakte liegen.

    Arbeitet in Stapeln, jedes Dokument in einer eigenen Transaktion: ein
    Fehler bei einem Dokument haelt die anderen nicht auf. Liefert die
    Haushalte, in denen eine PKV-Auslese eingereiht wurde.
    """
    wake: set[UUID] = set()
    contexts: dict[UUID, DetectionContext] = {}
    done = 0
    skipped: set[UUID] = set()
    sweep = False
    while done < limit:
        if not sweep:
            rows = (
                await session.execute(
                    text(
                        "select id, household_id from household_documents "
                        "where status = 'ready' and health_detection is null "
                        "and health_person_id is null "
                        "and not (id = any(cast(:skipped as uuid[]))) "
                        "order by created_at, id limit :batch"
                    ),
                    {"batch": batch, "skipped": [str(item) for item in skipped]},
                )
            ).all()
            candidates = [(UUID(str(row.id)), UUID(str(row.household_id))) for row in rows]
        else:
            candidates = await _sweep_candidates(session, batch, skipped)
        await session.commit()
        if not candidates:
            if sweep:
                break
            sweep = True
            continue
        for document_id, household_id in candidates:
            done += 1
            try:
                applied = await _detect_one(
                    session, household_id, document_id, contexts, sweep=sweep
                )
                await session.commit()
            except Exception:
                await session.rollback()
                skipped.add(document_id)
                logger.warning(
                    "Erkennung fuer Dokument %s fehlgeschlagen", document_id, exc_info=True
                )
                continue
            if applied is None:
                # Gesperrt oder inzwischen anders bewertet: beim naechsten Lauf.
                skipped.add(document_id)
            elif applied.task_enqueued:
                wake.add(household_id)
    return wake


async def _detect_one(
    session: AsyncSession,
    household_id: UUID,
    document_id: UUID,
    contexts: dict[UUID, DetectionContext],
    *,
    sweep: bool = False,
) -> Applied | None:
    open_state = (
        _SWEEP if sweep else
        "d.status = 'ready' and d.health_detection is null and d.health_person_id is null"
    )
    row = (
        await session.execute(
            text(
                "select d.id, d.uploaded_by, d.original_filename, d.title, d.page_count, "
                "d.doc_type, d.doc_type_source from household_documents d "
                "where d.id = :document_id and d.household_id = :household_id "
                f"and {open_state} for update skip locked"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        return None
    designated = await in_source_folder(session, household_id, document_id)
    if sweep and not designated:
        return None
    if household_id not in contexts:
        contexts[household_id] = await load_context(session, household_id)
    pages = await _page_texts(session, household_id, document_id)
    detection = detect(
        pages,
        contexts[household_id],
        filename=str(row.original_filename or ""),
        title=str(row.title or ""),
        page_count=row.page_count,
        user_doc_type=str(row.doc_type) if row.doc_type_source == "user" else None,
        designated=designated,
    )
    if sweep and not detection.is_health:
        # Vertragspost bleibt allgemein; die Nachpruefung ist trotzdem erledigt.
        detection = replace(detection, signals=(*detection.signals, "designated"))
    return await apply(
        session,
        household_id=household_id,
        document_id=document_id,
        uploaded_by=UUID(str(row.uploaded_by)) if row.uploaded_by else None,
        detection=detection,
    )
