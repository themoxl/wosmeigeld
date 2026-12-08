"""DMS-Dokumente als Erstattungsbelege fuehren.

Es gibt eine Ablage fuer Dateien: das DMS (household_documents). Ein
Gesundheitsbeleg ist ein DMS-Dokument mit gesetzter health_person_id (der
"Marker"); damit sehen ihn nur Personen mit Gesundheitsfreigabe. Die Zeile in
reimbursement_documents ist die Facette dazu: Auslese, Vorgang, Bescheid. Sie
verweist ueber household_document_id auf das DMS-Dokument, und ein
zusammengesetzter Fremdschluessel haelt beide auf derselben Person.

Die Funktionen hier filtern den Haushalt selbst. Sie laufen deshalb gleich
unter RLS in der API (dann pruefen die Policies zusaetzlich die Freigabe) und
ohne RLS im Worker (dann prueft der Aufrufer vorher uploader_can_manage).

health_detection haelt fest, was mit einem Dokument geschehen ist. Es enthaelt
nur Schluesselwoerter und IDs, nie Text aus dem Dokument.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.services import health_document_service
from app.services import household_document_collection_service as collections

DETECTION_VERSION = 1

# Was health_detection.outcome bedeuten kann. Die Liste steht genauso im
# Check-Constraint der Spalte.
OUTCOMES = (
    "uploaded",  # in Erstattungen hochgeladen, Marker von Anfang an gesetzt
    "adopted",  # als Gesundheitsbeleg erkannt oder zugeordnet, Facette angelegt
    "duplicate",  # Gesundheitsbeleg, aber dieselbe Datei liegt schon in Erstattungen
    "suggested",  # vielleicht ein Gesundheitsbeleg, der Nutzer entscheidet
    "not_health",  # kein Gesundheitsbeleg
    "released",  # aus Erstattungen entfernt, bleibt aber privat
    "dismissed",  # der Nutzer hat gesagt: kein Gesundheitsbeleg
)


# Sentinel fuer set_detection: Marker unveraendert lassen.
KEEP = object()


class AdoptionError(Exception):
    """Fachlicher Grund, warum ein Dokument nicht uebernommen werden kann."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class AdoptionResult:
    # adopted: neue Facette. existing: das Dokument war schon uebernommen.
    # duplicate: dieselbe Datei liegt fuer diese Person schon in Erstattungen.
    outcome: str
    # Die Facette des Dokuments - neu angelegt, schon vorhanden oder das Duplikat.
    reimbursement_document_id: UUID
    task_id: UUID | None = None


def detection_payload(
    outcome: str,
    *,
    by: str,
    document_type: str | None = None,
    person_id: UUID | None = None,
    candidates: Sequence[UUID] = (),
    reason: str | None = None,
    signals: Sequence[str] = (),
    duplicate_of: UUID | None = None,
) -> dict[str, Any]:
    """Inhalt fuer household_documents.health_detection.

    `by` sagt, wer entschieden hat: upload, worker oder user.
    """
    if outcome not in OUTCOMES:
        raise ValueError(f"unbekanntes Ergebnis: {outcome}")
    payload: dict[str, Any] = {
        "v": DETECTION_VERSION,
        "outcome": outcome,
        "by": by,
        "checked_at": datetime.now(UTC).isoformat(timespec="seconds"),
    }
    if document_type:
        payload["document_type"] = document_type
    if person_id is not None:
        payload["person_id"] = str(person_id)
    if candidates:
        payload["candidates"] = [str(item) for item in list(candidates)[:10]]
    if reason:
        payload["reason"] = reason[:80]
    if signals:
        payload["signals"] = [str(item)[:40] for item in list(signals)[:20]]
    if duplicate_of is not None:
        payload["duplicate_of"] = str(duplicate_of)
    return payload


async def set_detection(
    session: AsyncSession,
    *,
    household_id: UUID,
    document_id: UUID,
    detection: dict[str, Any],
    health_person_id: UUID | None | object = KEEP,
) -> bool:
    """Schreibt das Ergebnis der Erkennung, ohne eine Facette anzulegen.

    health_person_id=KEEP laesst den Marker, wie er ist; None nimmt ihn weg.
    Liefert False, wenn das Dokument nicht (mehr) da ist.
    """
    assignments = ["health_detection = cast(:detection as jsonb)"]
    params: dict[str, Any] = {
        "household_id": str(household_id),
        "document_id": str(document_id),
        "detection": json.dumps(detection),
    }
    if health_person_id is not KEEP:
        assignments.append("health_person_id = cast(:person_id as uuid)")
        params["person_id"] = str(health_person_id) if health_person_id else None
    updated = await session.execute(
        text(
            "update household_documents set "
            + ", ".join(assignments)
            + " where id = :document_id and household_id = :household_id returning id"
        ),
        params,
    )
    return updated.first() is not None


async def _existing_facet(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> UUID | None:
    row = (
        await session.execute(
            text(
                "select id from reimbursement_documents where household_id = :household_id "
                "and household_document_id = :document_id"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    return UUID(str(row.id)) if row is not None else None


async def _same_file_facet(
    session: AsyncSession, household_id: UUID, person_id: UUID, sha256: str
) -> UUID | None:
    row = (
        await session.execute(
            text(
                "select id from reimbursement_documents where household_id = :household_id "
                "and insured_person_id = :person_id and sha256 = :sha256"
            ),
            {"household_id": str(household_id), "person_id": str(person_id), "sha256": sha256},
        )
    ).first()
    return UUID(str(row.id)) if row is not None else None


async def adopt(
    session: AsyncSession,
    *,
    household_id: UUID,
    document_id: UUID,
    person_id: UUID,
    detection: dict[str, Any],
    actor_id: UUID | None,
    max_pages: int,
    case_id: UUID | None = None,
) -> AdoptionResult:
    """Fuehrt ein DMS-Dokument als Erstattungsbeleg dieser Person.

    Setzt den Marker, legt die Facette an und reiht die PKV-Auslese ein. Das
    Ergebnis in `detection` wird auf adopted bzw. duplicate gesetzt. Der
    Aufrufer committet. Wirft AdoptionError bei fachlichen Hindernissen.
    """
    row = (
        await session.execute(
            text(
                "select id, original_filename, storage_key, sha256, mime_type, size_bytes, "
                "page_count, uploaded_by, health_person_id from household_documents "
                "where id = :document_id and household_id = :household_id for update"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).first()
    if row is None:
        raise AdoptionError("household_document_not_found")
    if row.health_person_id is not None and UUID(str(row.health_person_id)) != person_id:
        raise AdoptionError("household_document_health_person_conflict")

    existing = await _existing_facet(session, household_id, document_id)
    if existing is not None:
        return AdoptionResult("existing", existing)

    if row.page_count is not None and int(row.page_count) > max_pages:
        raise AdoptionError("health_document_page_limit")

    creator = actor_id or (UUID(str(row.uploaded_by)) if row.uploaded_by else None)

    async def mark_duplicate(of: UUID) -> AdoptionResult:
        await set_detection(
            session,
            household_id=household_id,
            document_id=document_id,
            detection={**detection, "outcome": "duplicate", "duplicate_of": str(of)},
            health_person_id=person_id,
        )
        await _mark_filed(session, household_id, document_id)
        return AdoptionResult("duplicate", of)

    same_file = await _same_file_facet(session, household_id, person_id, str(row.sha256))
    if same_file is not None:
        return await mark_duplicate(same_file)

    await set_detection(
        session,
        household_id=household_id,
        document_id=document_id,
        detection={
            **detection,
            # uploaded: aus Erstattungen hochgeladen; sonst gilt adopted.
            "outcome": "uploaded" if detection.get("outcome") == "uploaded" else "adopted",
        },
        health_person_id=person_id,
    )
    await _mark_filed(session, household_id, document_id)
    # Der Index der Wissenssuche darf keine Gesundheitsbelege enthalten. Was
    # vor der Zuordnung schon eingebettet war, faellt hier heraus.
    await session.execute(
        text(
            "delete from household_document_passage_embeddings "
            "where household_id = :household_id and document_id = :document_id"
        ),
        {"household_id": str(household_id), "document_id": str(document_id)},
    )

    facet_id = uuid4()
    try:
        async with session.begin_nested():
            await session.execute(
                text(
                    "insert into reimbursement_documents "
                    "(id, household_id, insured_person_id, case_id, original_filename, "
                    "object_key, sha256, mime_type, size_bytes, page_count, created_by, "
                    "household_document_id) "
                    "values (:id, :household_id, :person_id, :case_id, :filename, "
                    ":object_key, :sha256, :mime_type, :size_bytes, :page_count, :created_by, "
                    ":document_id)"
                ),
                {
                    "id": str(facet_id),
                    "household_id": str(household_id),
                    "person_id": str(person_id),
                    "case_id": str(case_id) if case_id else None,
                    "filename": row.original_filename,
                    "object_key": row.storage_key,
                    "sha256": row.sha256,
                    "mime_type": row.mime_type,
                    "size_bytes": row.size_bytes,
                    "page_count": row.page_count,
                    "created_by": str(creator) if creator else None,
                    "document_id": str(document_id),
                },
            )
    except IntegrityError:
        # Gleichzeitig hat jemand dieselbe Datei fuer diese Person abgelegt.
        same_file = await _same_file_facet(session, household_id, person_id, str(row.sha256))
        if same_file is None:
            raise
        return await mark_duplicate(same_file)

    task_id = await health_document_service.enqueue_extraction_task(
        session, household_id, creator, facet_id
    )
    return AdoptionResult("adopted", facet_id, task_id)


async def _mark_filed(session: AsyncSession, household_id: UUID, document_id: UUID) -> None:
    # Ein zugeordneter Gesundheitsbeleg ist abgelegt; er gehoert nicht mehr
    # in den Posteingang des DMS.
    await session.execute(
        text(
            "update household_documents set filed_at = coalesce(filed_at, now()) "
            "where id = :document_id and household_id = :household_id"
        ),
        {"household_id": str(household_id), "document_id": str(document_id)},
    )


async def release(
    session: AsyncSession,
    *,
    household_id: UUID,
    reimbursement_document_id: UUID,
) -> UUID | None:
    """Nimmt einen Beleg aus Erstattungen heraus, das DMS-Dokument bleibt.

    Auslese und Vorgangsbezug haengen an der Facette und fallen mit weg. Der
    Marker bleibt, damit das Dokument privat bleibt, und outcome=released
    verhindert, dass das Nachholen es wieder uebernimmt. Auch seine Ablage in
    Quellakten fuer Erstattungen faellt weg - sonst kaeme er ueber die Akte
    wieder. Liefert die ID des DMS-Dokuments (None beim Altbestand ohne
    DMS-Dokument).
    """
    deleted = (
        await session.execute(
            text(
                "delete from reimbursement_documents where household_id = :household_id "
                "and id = :document_id returning household_document_id"
            ),
            {"household_id": str(household_id), "document_id": str(reimbursement_document_id)},
        )
    ).first()
    if deleted is None:
        raise AdoptionError("health_document_not_found")
    if deleted.household_document_id is None:
        return None
    household_document_id = UUID(str(deleted.household_document_id))
    patch = {
        "outcome": "released",
        "by": "user",
        "checked_at": datetime.now(UTC).isoformat(timespec="seconds"),
    }
    await session.execute(
        text(
            "update household_documents set health_detection = "
            "coalesce(health_detection, '{}'::jsonb) || cast(:patch as jsonb) "
            "where id = :document_id and household_id = :household_id"
        ),
        {
            "household_id": str(household_id),
            "document_id": str(household_document_id),
            "patch": json.dumps(patch),
        },
    )
    await session.execute(
        text(
            "delete from household_document_collection_members "
            "where household_id = :household_id and document_id = :document_id "
            f"and collection_id in ({collections.source_tree_ids_sql()})"
        ),
        {"household_id": str(household_id), "document_id": str(household_document_id)},
    )
    return household_document_id


async def uploader_can_manage(
    session: AsyncSession, household_id: UUID, user_id: UUID | None, person_id: UUID
) -> bool:
    """Darf dieser Nutzer die Gesundheitsbelege der Person verwalten?

    Dieselbe Regel wie health_can_manage_person(), aber fuer einen beliebigen
    Nutzer statt fuer den angemeldeten: der Worker hat keine Sitzung, und die
    automatische Zuordnung soll nichts tun, was der Hochladende selbst nicht
    duerfte.
    """
    if user_id is None:
        return False
    row = (
        await session.execute(
            text(
                "select exists (select 1 from household_members m "
                "where m.household_id = :household_id and m.user_id = :user_id "
                "and m.status = 'active' and (m.role = 'owner' or exists ("
                "select 1 from health_access_grants g where g.household_id = m.household_id "
                "and g.insured_person_id = :person_id and g.user_id = m.user_id "
                "and g.permission = 'manage'))) as allowed"
            ),
            {
                "household_id": str(household_id),
                "user_id": str(user_id),
                "person_id": str(person_id),
            },
        )
    ).one()
    return bool(row.allowed)
