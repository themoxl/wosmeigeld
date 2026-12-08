"""Erstattungs-Altbestand in das eine Ordnersystem umziehen.

Installationen von vor dem gemeinsamen DMS haben zweierlei Altbestand:

C1 Belege mit eigener Datei in der Gesundheitsablage (reimbursement_documents
   ohne household_document_id). Liegt dieselbe Datei schon als DMS-Dokument
   derselben Person vor (Ergebnis duplicate der Erkennung), wird es
   uebernommen; sonst entsteht ein privates, abgelegtes DMS-Dokument dieser
   Person. Die Facette zeigt danach auf das DMS-Dokument; ihr alter
   Schluessel steht in dms_migration. Die Altdatei bleibt liegen.

C2 Die eigenen Ordner der Erstattungen (reimbursement_document_folders).
   Sie werden Akten: eine allgemeine Wurzel "Erstattungen" als Quellakte, je
   Person eine private Akte darunter, und jeder alte Ordner eine private
   Unterakte MIT DERSELBEN ID (alte Links mit folder_id fuehren so weiter).
   Kostentraegerordner werden private intelligente Akten mit payer_name.
   Ein Haushalt wartet, bis alle Belege seiner Ordner umgezogen sind.

Idempotent und ohne RLS (jede Abfrage nennt den Haushalt); eine Transaktion
je Beleg bzw. je Haushalt. Ein Fehler steht im Eintrag und haelt den Rest
nicht auf.
"""

from __future__ import annotations

import hashlib
import json
import logging
import mimetypes
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import PurePath
from typing import Any
from uuid import UUID

from app.core.config import get_settings
from app.services import health_document_adoption as adoption
from app.services import household_document_organize as organize
from app.services.health_document_storage import HealthDocumentStorage
from app.services.household_document_service import store_document
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger(__name__)

MIGRATION_VERSION = 1
ROOT_NAME = "Erstattungen"
_NAME_LIMIT = 120


@dataclass(frozen=True)
class _LegacyFile:
    """Pruefergebnis eines Altbelegs: er wurde beim Hochladen schon geprueft."""

    filename: str
    mime_type: str
    extension: str
    page_count: int | None


@dataclass
class MigrationResult:
    files: int = 0
    reused: int = 0
    failed: int = 0
    households: int = 0
    folders: int = 0
    # Neue DMS-Dokumente: der Aufrufer reiht sie zum Lesen ein.
    process: list[UUID] = field(default_factory=list)


def _h(household_id: UUID) -> dict[str, str]:
    return {"household_id": str(household_id)}


def _extension(filename: str, mime_type: str) -> str:
    suffix = PurePath(filename).suffix.lower()
    if suffix:
        return suffix
    return mimetypes.guess_extension(mime_type) or ""


def _marker(legacy_key: str, *, reused: bool) -> str:
    return json.dumps(
        {
            "v": MIGRATION_VERSION,
            "legacy_key": legacy_key,
            "migrated_at": datetime.now(UTC).isoformat(timespec="seconds"),
            "reused": reused,
        }
    )


async def _record_error(
    session: AsyncSession, household_id: UUID, facet_id: UUID, code: str
) -> None:
    await session.execute(
        text(
            "update reimbursement_documents set dms_migration = cast(:value as jsonb) "
            "where household_id = :household_id and id = :id and household_document_id is null"
        ),
        {
            **_h(household_id),
            "id": str(facet_id),
            "value": json.dumps({"v": MIGRATION_VERSION, "error": code}),
        },
    )


async def _migrate_file(
    session: AsyncSession, household_id: UUID, facet_id: UUID, result: MigrationResult
) -> None:
    facet = (
        await session.execute(
            text(
                "select id, insured_person_id, document_type, original_filename, object_key, "
                "sha256, mime_type, page_count, created_by from reimbursement_documents "
                "where household_id = :household_id and id = :id "
                "and household_document_id is null for update skip locked"
            ),
            {**_h(household_id), "id": str(facet_id)},
        )
    ).first()
    if facet is None:
        return
    person_id = UUID(str(facet.insured_person_id))
    reuse = (
        await session.execute(
            text(
                "select d.id from household_documents d "
                "where d.household_id = :household_id and d.sha256 = :sha256 "
                "and d.health_person_id = :person_id and not exists ("
                "  select 1 from reimbursement_documents x "
                "  where x.household_id = d.household_id and x.household_document_id = d.id) "
                "order by (coalesce(d.health_detection->>'outcome', '') = 'duplicate') desc, "
                "d.created_at, d.id limit 1 for update"
            ),
            {**_h(household_id), "sha256": facet.sha256, "person_id": str(person_id)},
        )
    ).first()
    detection = adoption.detection_payload(
        "adopted",
        by="migration",
        document_type=str(facet.document_type) if facet.document_type else None,
        person_id=person_id,
    )
    if reuse is not None:
        document_id = UUID(str(reuse.id))
        await session.execute(
            text(
                "update household_documents set health_detection = "
                "(coalesce(health_detection, '{}'::jsonb) - 'duplicate_of') "
                "|| cast(:detection as jsonb), filed_at = coalesce(filed_at, now()) "
                "where household_id = :household_id and id = :id"
            ),
            {**_h(household_id), "id": str(document_id), "detection": json.dumps(detection)},
        )
        result.reused += 1
    else:
        content = await HealthDocumentStorage(get_settings()).get(str(facet.object_key))
        filename = str(facet.original_filename)
        document_id = await store_document(
            session,
            household_id,
            UUID(str(facet.created_by)) if facet.created_by else None,
            validated=_LegacyFile(
                filename=filename,
                mime_type=str(facet.mime_type),
                extension=_extension(filename, str(facet.mime_type)),
                page_count=int(facet.page_count) if facet.page_count else None,
            ),
            content=content,
            sha256=hashlib.sha256(content).hexdigest(),
            health_person_id=person_id,
            health_detection=detection,
            filed=True,
        )
        result.process.append(document_id)
    storage_key = await session.scalar(
        text("select storage_key from household_documents where household_id = :household_id "
             "and id = :id"),
        {**_h(household_id), "id": str(document_id)},
    )
    await session.execute(
        text(
            "update reimbursement_documents set household_document_id = :document_id, "
            "object_key = :storage_key, dms_migration = cast(:marker as jsonb), "
            "updated_at = now() where household_id = :household_id and id = :id"
        ),
        {
            **_h(household_id),
            "id": str(facet_id),
            "document_id": str(document_id),
            "storage_key": storage_key,
            "marker": _marker(str(facet.object_key), reused=reuse is not None),
        },
    )
    result.files += 1


async def migrate_files(session: AsyncSession, *, limit: int = 200) -> MigrationResult:
    """C1: Altbelege mit eigener Datei ins DMS."""
    result = MigrationResult()
    rows = (
        await session.execute(
            text(
                "select id, household_id from reimbursement_documents "
                "where household_document_id is null "
                "and coalesce(dms_migration->>'error', '') = '' "
                "order by created_at, id limit :limit"
            ),
            {"limit": limit},
        )
    ).all()
    await session.commit()
    for row in rows:
        facet_id, household_id = UUID(str(row.id)), UUID(str(row.household_id))
        try:
            await _migrate_file(session, household_id, facet_id, result)
            await session.commit()
        except FileNotFoundError:
            await session.rollback()
            await _record_error(session, household_id, facet_id, "file_missing")
            await session.commit()
            result.failed += 1
        except Exception:
            await session.rollback()
            logger.warning("Altbeleg %s nicht umgezogen", facet_id, exc_info=True)
            await _record_error(session, household_id, facet_id, "migration_failed")
            await session.commit()
            result.failed += 1
    return result


async def _insert_folder(
    session: AsyncSession, household_id: UUID, values: dict[str, Any]
) -> UUID:
    value = await session.scalar(
        text(
            "insert into household_document_collections (household_id, name, kind, parent_id, "
            "health_person_id, reimbursement_source, origin) values (:household_id, :name, "
            "'manual', :parent_id, :person_id, :source, 'migration') returning id"
        ),
        {**_h(household_id), **values},
    )
    return UUID(str(value))


async def _ensure_root(session: AsyncSession, household_id: UUID) -> UUID:
    rows = (
        await session.execute(
            text(
                "select id, name, reimbursement_source from household_document_collections "
                "where household_id = :household_id and kind = 'manual' and parent_id is null "
                "and health_person_id is null order by created_at, id"
            ),
            _h(household_id),
        )
    ).all()
    wanted = organize.normalize_name(ROOT_NAME)
    for row in rows:
        if organize.normalize_name(str(row.name)) == wanted:
            if not row.reimbursement_source:
                await session.execute(
                    text(
                        "update household_document_collections set reimbursement_source = true, "
                        "updated_at = now() where household_id = :household_id and id = :id"
                    ),
                    {**_h(household_id), "id": str(row.id)},
                )
            return UUID(str(row.id))
    return await _insert_folder(
        session,
        household_id,
        {"name": ROOT_NAME, "parent_id": None, "person_id": None, "source": True},
    )


async def _person_folder(
    session: AsyncSession, household_id: UUID, root_id: UUID, person_id: UUID
) -> UUID:
    found = await session.scalar(
        text(
            "select id from household_document_collections where household_id = :household_id "
            "and parent_id = :root_id and health_person_id = :person_id and kind = 'manual' "
            "order by created_at, id limit 1"
        ),
        {**_h(household_id), "root_id": str(root_id), "person_id": str(person_id)},
    )
    if found is not None:
        return UUID(str(found))
    name = await session.scalar(
        text(
            "select display_name from health_insured_persons "
            "where household_id = :household_id and id = :person_id"
        ),
        {**_h(household_id), "person_id": str(person_id)},
    )
    return await _insert_folder(
        session,
        household_id,
        {
            "name": " ".join(str(name or "Person").split())[:_NAME_LIMIT],
            "parent_id": str(root_id),
            "person_id": str(person_id),
            "source": False,
        },
    )


async def _migrate_folders(session: AsyncSession, household_id: UUID) -> int:
    await organize.lock_tree(session, household_id)
    folders = (
        await session.execute(
            text(
                "select id, insured_person_id, name, kind, payer_name "
                "from reimbursement_document_folders where household_id = :household_id "
                "and migrated_collection_id is null order by insured_person_id, created_at, id "
                "for update"
            ),
            _h(household_id),
        )
    ).all()
    if not folders:
        return 0
    waiting = await session.scalar(
        text(
            "select exists (select 1 from reimbursement_document_folder_members m "
            "join reimbursement_documents f on f.household_id = m.household_id "
            " and f.id = m.document_id "
            "where m.household_id = :household_id and m.folder_id = any(cast(:ids as uuid[])) "
            "and f.household_document_id is null "
            "and coalesce(f.dms_migration->>'error', '') = '')"
        ),
        {**_h(household_id), "ids": [str(row.id) for row in folders]},
    )
    if waiting:
        return 0
    root_id = await _ensure_root(session, household_id)
    person_folders: dict[UUID, UUID] = {}
    for folder in folders:
        person_id = UUID(str(folder.insured_person_id))
        if person_id not in person_folders:
            person_folders[person_id] = await _person_folder(
                session, household_id, root_id, person_id
            )
        exists = await session.scalar(
            text(
                "select exists (select 1 from household_document_collections "
                "where household_id = :household_id and id = :id)"
            ),
            {**_h(household_id), "id": str(folder.id)},
        )
        if not exists:
            await session.execute(
                text(
                    "insert into household_document_collections (id, household_id, name, kind, "
                    "payer_name, parent_id, health_person_id, origin) values (:id, "
                    ":household_id, :name, :kind, :payer_name, :parent_id, :person_id, "
                    "'migration')"
                ),
                {
                    **_h(household_id),
                    "id": str(folder.id),
                    "name": str(folder.name),
                    "kind": str(folder.kind),
                    "payer_name": folder.payer_name if folder.kind == "smart" else None,
                    "parent_id": str(person_folders[person_id]),
                    "person_id": str(person_id),
                },
            )
        if folder.kind == "manual":
            await session.execute(
                text(
                    "insert into household_document_collection_members (household_id, "
                    "collection_id, document_id, origin) select m.household_id, m.folder_id, "
                    "f.household_document_id, 'migration' "
                    "from reimbursement_document_folder_members m "
                    "join reimbursement_documents f on f.household_id = m.household_id "
                    " and f.id = m.document_id "
                    "where m.household_id = :household_id and m.folder_id = :id "
                    "and f.household_document_id is not null "
                    "on conflict (collection_id, document_id) do nothing"
                ),
                {**_h(household_id), "id": str(folder.id)},
            )
        await session.execute(
            text(
                "update reimbursement_document_folders set migrated_collection_id = :id "
                "where household_id = :household_id and id = :id"
            ),
            {**_h(household_id), "id": str(folder.id)},
        )
    return len(folders)


async def migrate_folders(session: AsyncSession) -> MigrationResult:
    """C2: alte Erstattungsordner werden Akten (dieselbe ID)."""
    result = MigrationResult()
    households = (
        await session.scalars(
            text(
                "select distinct household_id from reimbursement_document_folders "
                "where migrated_collection_id is null order by household_id"
            )
        )
    ).all()
    await session.commit()
    for value in households:
        household_id = UUID(str(value))
        try:
            moved = await _migrate_folders(session, household_id)
            await session.commit()
        except Exception:
            await session.rollback()
            logger.warning(
                "Erstattungsordner des Haushalts %s nicht umgezogen", household_id, exc_info=True
            )
            continue
        if moved:
            result.households += 1
            result.folders += moved
    return result


async def migrate(session: AsyncSession) -> MigrationResult:
    """Erst die Belege, dann die Ordner (die auf deren DMS-Dokumente zeigen)."""
    files = await migrate_files(session)
    folders = await migrate_folders(session)
    files.households, files.folders = folders.households, folders.folders
    return files
