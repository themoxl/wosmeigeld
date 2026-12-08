"""Portabler Export des Haushalts-DMS mit bitgenau geprueften Originalen.

Die Auswahl laeuft unter der normalen Haushaltssitzung (RLS), nie mit einem
Adminzugriff auf Metadaten. Nur fuer diese Zeilen wird der private Dateispeicher
gelesen. Gesundheitsbelege gehoeren bewusst nicht zu diesem Format.

Der Export ist ein Download/Lesearchiv, kein Datenbank-Restore. Enthalten sind
Dokumentmetadaten, Originale, fachliche Verknuepfungen und die zugehoerigen Akten
einschliesslich Regeln intelligenter Akten. OCR/Extraktionen sind neu erzeugbar.
"""

from __future__ import annotations

import hashlib
import json
import tempfile
import zipfile
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final
from uuid import UUID

from fastapi import HTTPException, status
from fastapi.encoders import jsonable_encoder
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.schemas.document_export import DocumentExportInfo
from app.schemas.household_document import HouseholdDocument
from app.services import household_document_collection_service as collections
from app.services.household_document_queries import DOCUMENT_COLUMNS, GENERAL_ONLY
from app.services.household_document_storage import (
    HouseholdDocumentStorage,
    HouseholdDocumentStorageError,
    storage_key_for,
)

FORMAT: Final = "wosmeigeld-dms-export"
VERSION: Final = 1
MAX_DOCUMENTS: Final = 200
MAX_ORIGINAL_BYTES: Final = 128 * 1024 * 1024
MAX_MANIFEST_BYTES: Final = 16 * 1024 * 1024
MAX_LINKS: Final = 10_000
MAX_COLLECTIONS: Final = 1_000
_EXTENSIONS: Final = {"application/pdf": ".pdf", "image/jpeg": ".jpg", "image/png": ".png"}


@dataclass(frozen=True)
class SelectedDocument:
    metadata: HouseholdDocument
    storage_key: str

    @property
    def archive_path(self) -> str:
        extension = _EXTENSIONS.get(self.metadata.mime_type)
        if extension is None:
            raise _error("document_export_invalid_storage_reference")
        return f"originals/{self.metadata.id}{extension}"


@dataclass(frozen=True)
class ExportSelection:
    info: DocumentExportInfo
    documents: tuple[SelectedDocument, ...]


def _error(detail: str, code: int = status.HTTP_409_CONFLICT) -> HTTPException:
    return HTTPException(status_code=code, detail=detail)


def _fingerprint(
    documents: tuple[SelectedDocument, ...],
    *,
    household_id: UUID,
    collection_id: UUID | None,
    total: int,
    offset: int,
    limit: int,
) -> str:
    # UUID und Zeitstempel sind nicht frei formatierbare Benutzereingaben.
    terms = [str(household_id), str(collection_id), str(total), str(offset), str(limit)]
    terms.extend(
        f"{d.metadata.id}:{d.metadata.sha256}:{d.metadata.size_bytes}:{d.metadata.updated_at.isoformat()}"
        for d in documents
    )
    return hashlib.sha256("\n".join(terms).encode()).hexdigest()


async def select_documents(
    session: AsyncSession,
    household_id: UUID,
    *,
    collection_id: UUID | None,
    offset: int,
    limit: int,
) -> ExportSelection:
    if offset < 0 or not 1 <= limit <= MAX_DOCUMENTS:
        raise _error("document_export_invalid_batch", status.HTTP_422_UNPROCESSABLE_ENTITY)
    # Gesundheitsbelege und offene Vorschlaege gehoeren nicht in dieses Format
    # (Moduldoc) - ausdruecklich, nicht nur ueber die RLS des Nutzers.
    where = f"d.household_id = :household_id and {GENERAL_ONLY}"
    params: dict[str, Any] = {"household_id": str(household_id)}
    if collection_id is not None:
        await collections.require_collection(session, household_id, collection_id)
        params["collection_id"] = str(collection_id)
        where += (
            " and exists (select 1 from household_document_collections c "
            "where c.household_id = d.household_id and c.id = :collection_id "
            f"and {collections.membership_sql()})"
        )

    totals = (
        await session.execute(
            text(
                "select count(*)::bigint as count, coalesce(sum(d.size_bytes), 0)::bigint as bytes "
                f"from household_documents d where {where}"
            ),
            params,
        )
    ).one()
    rows = (
        await session.execute(
            text(
                f"select {DOCUMENT_COLUMNS}, d.storage_key from household_documents d "
                f"where {where} order by d.created_at, d.id limit :limit offset :offset"
            ),
            {**params, "limit": limit, "offset": offset},
        )
    ).all()
    documents = tuple(
        SelectedDocument(HouseholdDocument.model_validate(dict(row._mapping)), row.storage_key)
        for row in rows
    )
    total = int(totals._mapping["count"])
    batch_bytes = sum(document.metadata.size_bytes for document in documents)
    info = DocumentExportInfo(
        total_documents=total,
        total_size_bytes=int(totals._mapping["bytes"]),
        offset=offset,
        limit=limit,
        batch_documents=len(documents),
        batch_size_bytes=batch_bytes,
        max_size_bytes=MAX_ORIGINAL_BYTES,
        exportable=bool(documents) and batch_bytes <= MAX_ORIGINAL_BYTES,
        selection=_fingerprint(
            documents,
            household_id=household_id,
            collection_id=collection_id,
            total=total,
            offset=offset,
            limit=limit,
        ),
    )
    return ExportSelection(info, documents)


async def _manifest(
    session: AsyncSession,
    household_id: UUID,
    collection_id: UUID | None,
    selection: ExportSelection,
) -> bytes:
    params = {
        "household_id": str(household_id),
        "document_ids": [str(document.metadata.id) for document in selection.documents],
    }
    links = (
        await session.execute(
            text(
                "select id, document_id, entity_type, entity_id, role, created_at "
                "from household_document_links where household_id = :household_id "
                "and document_id = any(cast(:document_ids as uuid[])) "
                "order by document_id, created_at, id limit :max_links"
            ),
            {**params, "max_links": MAX_LINKS + 1},
        )
    ).all()
    if len(links) > MAX_LINKS:
        raise _error("document_export_metadata_limit", status.HTTP_413_REQUEST_ENTITY_TOO_LARGE)

    # Bei einem Teilausschnitt nur Akten exportieren, die mindestens eines der
    # ausgewaehlten Dokumente enthalten. Bei Smart-Akten wird die Mitgliedschaft
    # zum Exportzeitpunkt dokumentiert (die Filterregel bleibt separat erhalten).
    folders = (
        await session.execute(
            text(
                "select c.id, c.name, c.description, c.kind, c.tag, c.doc_type, c.query, "
                "c.created_at, c.updated_at, "
                "array_agg(d.id order by d.created_at,d.id) as document_ids "
                "from household_document_collections c join household_documents d "
                "on d.household_id = c.household_id "
                "where c.household_id = :household_id "
                "and d.id = any(cast(:document_ids as uuid[])) "
                f"and {collections.membership_sql()} "
                "group by c.id order by lower(c.name), c.id limit :max_collections"
            ),
            {**params, "max_collections": MAX_COLLECTIONS + 1},
        )
    ).all()
    if len(folders) > MAX_COLLECTIONS:
        raise _error("document_export_metadata_limit", status.HTTP_413_REQUEST_ENTITY_TOO_LARGE)

    manifest = {
        "format": FORMAT,
        "version": VERSION,
        "created_at": datetime.now(UTC).isoformat(),
        "scope": {"household_id": household_id, "collection_id": collection_id},
        "batch": selection.info.model_dump(),
        "documents": [
            {
                "archive_path": item.archive_path,
                "metadata": item.metadata.model_dump(mode="json", exclude={"uploaded_by", "error"}),
            }
            for item in selection.documents
        ],
        "links": [dict(row._mapping) for row in links],
        "collections": [dict(row._mapping) for row in folders],
    }
    data = json.dumps(jsonable_encoder(manifest), ensure_ascii=False, indent=2).encode("utf-8")
    if len(data) > MAX_MANIFEST_BYTES:
        raise _error("document_export_metadata_limit", status.HTTP_413_REQUEST_ENTITY_TOO_LARGE)
    return data


async def _write_original(
    archive: zipfile.ZipFile,
    storage: HouseholdDocumentStorage,
    household_id: UUID,
    document: SelectedDocument,
) -> None:
    metadata = document.metadata
    extension = _EXTENSIONS.get(metadata.mime_type)
    # Auch eine versehentlich verfaelschte Speicherreferenz darf nie zum Lesen
    # einer fremden Datei fuehren. Pfad und Dateiname im ZIP sind serverseitig.
    if extension is None or document.storage_key != storage_key_for(
        household_id, metadata.id, extension
    ):
        raise _error("document_export_invalid_storage_reference")
    checksum = hashlib.sha256()
    consumed = 0
    try:
        with archive.open(document.archive_path, "w") as writer:
            async for chunk in storage.iter_bytes(
                document.storage_key, max_bytes=metadata.size_bytes
            ):
                consumed += len(chunk)
                if consumed > metadata.size_bytes:
                    raise _error("document_export_original_mismatch")
                checksum.update(chunk)
                writer.write(chunk)
    except FileNotFoundError as exc:
        raise _error("document_export_original_missing", status.HTTP_410_GONE) from exc
    except HouseholdDocumentStorageError as exc:
        raise _error("document_export_storage_error", status.HTTP_503_SERVICE_UNAVAILABLE) from exc
    if consumed != metadata.size_bytes or checksum.hexdigest() != metadata.sha256:
        raise _error("document_export_original_mismatch")


async def create_archive(
    session: AsyncSession,
    household_id: UUID,
    *,
    collection_id: UUID | None,
    offset: int,
    limit: int,
    expected_selection: str,
) -> Path:
    """Datei im privaten Temporaerbereich; der HTTP-Handler entfernt sie immer.

    Alle Originale muessen mit den registrierten Hashes und Groessen
    uebereinstimmen. Bei Fehlern gibt es kein irrefuehrendes Teilarchiv.
    """
    selection = await select_documents(
        session, household_id, collection_id=collection_id, offset=offset, limit=limit
    )
    if selection.info.selection != expected_selection:
        raise _error("document_export_selection_changed")
    if not selection.documents:
        raise _error("document_export_empty")
    if not selection.info.exportable:
        raise _error("document_export_batch_too_large", status.HTTP_413_REQUEST_ENTITY_TOO_LARGE)

    manifest = await _manifest(session, household_id, collection_id, selection)
    storage = HouseholdDocumentStorage(get_settings())
    with tempfile.NamedTemporaryFile(
        prefix="wosmeigeld-dms-", suffix=".zip", delete=False
    ) as output:
        path = Path(output.name)
    success = False
    try:
        # PDF/JPEG/PNG sind bereits komprimiert. STORED haelt die Archivierung
        # schnell und verringert CPU-Last; nur das Textmanifest komprimieren.
        with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_STORED) as archive:
            archive.writestr("manifest.json", manifest, compress_type=zipfile.ZIP_DEFLATED)
            for document in selection.documents:
                await _write_original(archive, storage, household_id, document)
        success = True
        return path
    finally:
        if not success:
            path.unlink(missing_ok=True)
