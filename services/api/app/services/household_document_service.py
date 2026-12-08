"""Lebenszyklus der Haushaltsdokumente: hochladen, aendern, verknuepfen,
bestaetigen, neu verarbeiten, loeschen.

Gegenstueck zu app/services/health_document_service.py, aber ohne Personenbezug:
ein Haushaltsdokument gehoert dem ganzen Haushalt (RLS ueber Mitgliedschaft,
Schreiben ueber can_edit_household). Lesen steht in
household_document_queries.py; das Einreihen beim Worker und das Loeschen der
Datei laufen erst nach dem Commit (household_document_dispatch.py).
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
from dataclasses import dataclass
from typing import Any, Protocol
from uuid import UUID, uuid4

from fastapi import HTTPException, status
from PIL import Image, ImageOps
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.schemas.household_document import (
    CONTRACT_FIELD_KEYS,
    DOCUMENT_TAG_LIMIT,
    FIELD_DOC_TYPES,
    HouseholdDocument,
    HouseholdDocumentDetail,
    HouseholdDocumentExtraction,
    HouseholdDocumentExtractionConfirm,
    HouseholdDocumentLink,
    HouseholdDocumentLinkCreate,
    HouseholdDocumentReviewItem,
    HouseholdDocumentReviewRequest,
    HouseholdDocumentReviewResult,
    HouseholdDocumentUpdate,
    HouseholdDocumentUpload,
    normalize_document_tags,
)
from app.services import household_document_collection_service as collections
from app.services import household_document_queries as queries
from app.services.household_document_security import PDF_MIME, validate_household_document
from app.services.household_document_storage import HouseholdDocumentStorage, storage_key_for

# Zieltabelle je Verknuepfungsart. Der Name kommt nie aus der Anfrage, sondern
# aus dieser Tabelle - die Anfrage waehlt nur den Schluessel (Literal im Schema).
ENTITY_TABLES: dict[str, str] = {
    "contract": "contracts",
    "transaction": "transactions",
    "insurance_policy": "insurance_policies",
    "insurance_claim": "insurance_claims",
    "asset": "assets_and_debts",
    "project": "major_projects",
    "debt": "debt_plans",
    "dish": "dishes",
    "funding_program_version": "funding_program_versions",
}
# Seitenbild fuer die Anzeige: gross genug zum Lesen, klein genug fuer das Netz.
_PAGE_IMAGE_EDGE = 2000


@dataclass(frozen=True)
class AuthorizedContent:
    document: HouseholdDocument
    content: bytes


@dataclass(frozen=True)
class DeletedDocument:
    storage_key: str


def _http(code: int, detail: str) -> HTTPException:
    return HTTPException(status_code=code, detail=detail)


async def require_editable(
    session: AsyncSession, household_id: UUID, document_ids: list[UUID]
) -> None:
    """404, wenn ein Dokument fehlt; 403, wenn es nur lesbar ist.

    Ein Schreibzugriff auf einen Gesundheitsbeleg ohne Verwaltungsfreigabe
    trifft per RLS 0 Zeilen. Die Aufrufer fragen deshalb erst nach, wenn ihr
    Sperren, Aendern oder Loeschen nichts getroffen hat, und melden dann 403
    statt "nicht gefunden" oder einer stillen Nullwirkung. Dieselbe Regel wie
    die Schreib-Policy, siehe household_document_queries.DOCUMENT_COLUMNS
    (can_edit).
    """
    rows = (
        await session.execute(
            text(
                "select d.id, case when d.health_person_id is null "
                "then coalesce(can_edit_household(), false) "
                "else coalesce(health_can_manage_person(d.health_person_id), false) end "
                "as can_edit from household_documents d "
                "where d.household_id = :household_id and d.id = any(cast(:ids as uuid[]))"
            ),
            {"household_id": str(household_id), "ids": [str(item) for item in document_ids]},
        )
    ).all()
    if len(rows) != len(set(document_ids)):
        raise queries.not_found()
    if not all(row.can_edit for row in rows):
        raise _http(status.HTTP_403_FORBIDDEN, "household_document_read_only")


async def _lock_document(session: AsyncSession, household_id: UUID, document_id: UUID) -> None:
    """Gleiche Sperr-Reihenfolge wie review_documents bei Aenderungen an Links/Feldern."""
    found = (
        await session.execute(
            text(
                "select id from household_documents "
                "where household_id = :household_id and id = :id for update"
            ),
            {"household_id": str(household_id), "id": str(document_id)},
        )
    ).first()
    if found is None:
        # FOR UPDATE liefert unter RLS nur aenderbare Zeilen.
        await require_editable(session, household_id, [document_id])
        raise queries.not_found()


async def _touch_document(session: AsyncSession, household_id: UUID, document_id: UUID) -> None:
    # Auch bestaetigte Felder und Verknuepfungen sind Teil der Grundlage fuer
    # Ablagevorschlaege. Ihre Aenderung macht einen aelteren Entwurf ungueltig.
    await session.execute(
        text(
            "update household_documents set updated_at = now() "
            "where household_id = :household_id and id = :id"
        ),
        {"household_id": str(household_id), "id": str(document_id)},
    )


async def require_entity(
    session: AsyncSession, household_id: UUID, entity_type: str, entity_id: UUID
) -> None:
    """Das Ziel einer Verknuepfung muss im Haushalt existieren und fuer den
    Nutzer sichtbar sein (gelesen unter RLS)."""
    table = ENTITY_TABLES.get(entity_type)
    if table is None:
        raise _http(status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_entity_type_invalid")
    if entity_type == "funding_program_version":
        # Eine Katalogversion kann global (NULL) oder haushaltseigen sein.
        # Version UND uebergeordnetes Programm muessen unter RLS sichtbar
        # sein und demselben Geltungsbereich angehoeren.
        funding = await queries.funding_version_link_target(session, household_id, entity_id)
        found = funding is not None
    else:
        found = (
            await session.execute(
                text(f"select 1 from {table} where id = :id and household_id = :household_id"),
                {"id": str(entity_id), "household_id": str(household_id)},
            )
        ).first() is not None
    if not found:
        raise _http(status.HTTP_404_NOT_FOUND, "household_document_link_target_not_found")


async def _require_superseded(
    session: AsyncSession, household_id: UUID, supersedes_id: UUID, document_id: UUID | None
) -> None:
    if document_id is not None and supersedes_id == document_id:
        raise _http(status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_supersedes_self")
    await queries.get_document(session, household_id, supersedes_id)


async def _insert_link(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    document_id: UUID,
    payload: HouseholdDocumentLinkCreate,
) -> tuple[UUID, bool]:
    """Legt die Verknuepfung an. Gibt (ID, neu angelegt) zurueck; eine schon
    bestehende Verknuepfung ist kein Fehler."""
    row = (
        await session.execute(
            text(
                "insert into household_document_links "
                "(household_id, document_id, entity_type, entity_id, role, created_by) "
                "values (:household_id, :document_id, :entity_type, :entity_id, :role, :user_id) "
                "on conflict (document_id, entity_type, entity_id) do nothing returning id"
            ),
            {
                "household_id": str(household_id),
                "document_id": str(document_id),
                "entity_type": payload.entity_type,
                "entity_id": str(payload.entity_id),
                # Nur Leerzeichen = keine Rolle (sonst verletzt "" den DB-Check -> 500)
                "role": (payload.role or "").strip() or None,
                "user_id": str(user_id),
            },
        )
    ).first()
    if row is not None:
        return UUID(str(row.id)), True
    existing = (
        await session.execute(
            text(
                "select id from household_document_links where household_id = :household_id "
                "and document_id = :document_id and entity_type = :entity_type "
                "and entity_id = :entity_id"
            ),
            {
                "household_id": str(household_id),
                "document_id": str(document_id),
                "entity_type": payload.entity_type,
                "entity_id": str(payload.entity_id),
            },
        )
    ).one()
    return UUID(str(existing.id)), False


def _default_title(filename: str) -> str:
    stem = filename.rsplit(".", 1)[0].strip() if "." in filename else filename.strip()
    return (stem or "Dokument")[:200]


async def upload_document(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    *,
    filename: str | None,
    content: bytes,
    title: str | None = None,
    doc_type: str | None = None,
    link: HouseholdDocumentLinkCreate | None = None,
    supersedes_id: UUID | None = None,
) -> HouseholdDocumentUpload:
    settings = get_settings()
    validated = validate_household_document(content, filename, settings)
    if link is not None:
        await require_entity(session, household_id, link.entity_type, link.entity_id)
    if supersedes_id is not None:
        await _require_superseded(session, household_id, supersedes_id, None)
    sha256 = hashlib.sha256(content).hexdigest()
    duplicates = await queries.duplicates_of(session, household_id, sha256)
    document_id = await store_document(
        session,
        household_id,
        user_id,
        validated=validated,
        content=content,
        sha256=sha256,
        title=title,
        doc_type=doc_type,
        link=link,
        supersedes_id=supersedes_id,
    )
    return HouseholdDocumentUpload(
        document=await queries.get_document_detail(session, household_id, document_id),
        duplicate=bool(duplicates),
        duplicates=duplicates,
    )


class _ValidatedFile(Protocol):
    # Nur lesend: die Pruefergebnisse beider Ablagen sind eingefrorene Dataclasses.
    @property
    def filename(self) -> str: ...
    @property
    def mime_type(self) -> str: ...
    @property
    def extension(self) -> str: ...
    @property
    def page_count(self) -> int | None: ...


async def store_document(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID | None,
    *,
    validated: _ValidatedFile,
    content: bytes,
    sha256: str,
    title: str | None = None,
    doc_type: str | None = None,
    link: HouseholdDocumentLinkCreate | None = None,
    supersedes_id: UUID | None = None,
    health_person_id: UUID | None = None,
    health_detection: dict[str, Any] | None = None,
    filed: bool = False,
) -> UUID:
    """Datei ablegen und Zeile anlegen; bei einem Fehler verschwindet die Datei.

    Ein Gesundheitsbeleg (health_person_id) entsteht direkt mit Person, nie
    erst haushaltsweit sichtbar und danach eingeschraenkt. Verarbeitung und
    Einreihen beim Worker sind Sache des Aufrufers (nach dem Commit).
    """
    document_id = uuid4()
    storage_key = storage_key_for(household_id, document_id, validated.extension)
    storage = HouseholdDocumentStorage(get_settings())
    await storage.put(storage_key, content, validated.mime_type)
    try:
        async with session.begin_nested():
            await session.execute(
                text(
                    "insert into household_documents (id, household_id, uploaded_by, title, "
                    "title_source, doc_type, doc_type_source, original_filename, mime_type, "
                    "size_bytes, sha256, storage_key, page_count, supersedes_id, "
                    "health_person_id, health_detection, filed_at) values (:id, "
                    ":household_id, :user_id, :title, :title_source, :doc_type, "
                    ":doc_type_source, :filename, :mime_type, :size_bytes, :sha256, "
                    ":storage_key, :page_count, :supersedes_id, :health_person_id, "
                    "cast(:health_detection as jsonb), case when :filed then now() end)"
                ),
                {
                    "id": str(document_id),
                    "household_id": str(household_id),
                    "user_id": str(user_id) if user_id else None,
                    "title": (title or "").strip() or _default_title(validated.filename),
                    "title_source": "user" if (title or "").strip() else "file",
                    "doc_type": doc_type,
                    "doc_type_source": "user" if doc_type else None,
                    "filename": validated.filename,
                    "mime_type": validated.mime_type,
                    "size_bytes": len(content),
                    "sha256": sha256,
                    "storage_key": storage_key,
                    "page_count": validated.page_count,
                    "supersedes_id": str(supersedes_id) if supersedes_id else None,
                    "health_person_id": str(health_person_id) if health_person_id else None,
                    "health_detection": (
                        json.dumps(health_detection) if health_detection is not None else None
                    ),
                    "filed": filed,
                },
            )
            if link is not None:
                if user_id is None:
                    raise ValueError("household_document_link_requires_user")
                await _insert_link(session, household_id, user_id, document_id, link)
    except Exception:
        await storage.delete(storage_key)
        raise
    return document_id


async def update_document(
    session: AsyncSession,
    household_id: UUID,
    document_id: UUID,
    payload: HouseholdDocumentUpdate,
) -> HouseholdDocumentDetail:
    await _lock_document(session, household_id, document_id)
    provided = payload.model_fields_set
    assignments: list[str] = []
    params: dict[str, Any] = {"id": str(document_id), "household_id": str(household_id)}
    if "title" in provided:
        if payload.title is None or not payload.title.strip():
            raise _http(status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_title_required")
        assignments.append("title = :title")
        assignments.append("title_source = 'user'")
        params["title"] = payload.title.strip()
    if "doc_type" in provided:
        if payload.doc_type is None:
            raise _http(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_doc_type_required"
            )
        assignments.append("doc_type = :doc_type, doc_type_source = 'user'")
        params["doc_type"] = payload.doc_type
    if "document_date" in provided:
        assignments.append("document_date = :document_date")
        assignments.append(
            "document_date_source = case when cast(:document_date as date) is null "
            "then null else 'user' end"
        )
        params["document_date"] = payload.document_date
    if "notes" in provided:
        assignments.append("notes = :notes")
        params["notes"] = (payload.notes or "").strip() or None
    if "tags" in provided:
        assignments.append("tags = cast(:tags as text[])")
        params["tags"] = payload.tags
    if "supersedes_id" in provided:
        if payload.supersedes_id is not None:
            await _require_superseded(session, household_id, payload.supersedes_id, document_id)
        assignments.append("supersedes_id = :supersedes_id")
        params["supersedes_id"] = str(payload.supersedes_id) if payload.supersedes_id else None
    if assignments:
        await session.execute(
            text(
                f"update household_documents set {', '.join(assignments)} "
                "where id = :id and household_id = :household_id"
            ),
            params,
        )
    return await queries.get_document_detail(session, household_id, document_id)


async def review_documents(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    payload: HouseholdDocumentReviewRequest,
) -> HouseholdDocumentReviewResult:
    """Ablage/Eingang atomar fuer bis zu 100 Dokumente. Keine KI und kein
    erneutes Lesen; vorgeschlagene Angaben nur bei expliziter Auswahl.

    Alle Zeilen werden vor der Validierung in stabiler Reihenfolge gesperrt:
    weder ein parallel startender Worker noch ein anderer Editor kann zwischen
    der Statuspruefung und dem Speichern die Grundlage aendern.
    """
    # Wie set_membership zuerst die Sammlungen sperren, dann die Dokumente.
    # Mehrere Akten stets in derselben Reihenfolge sperren (kein Lock-Inversionsproblem).
    collection_ids = sorted(set(payload.changes.collection_ids)) if payload.changes else []
    for collection_id in collection_ids:
        collection = await collections.require_collection(
            session, household_id, collection_id, lock=True
        )
        if collection.kind != "manual":
            raise _http(422, "household_document_collection_smart_membership")
    ids = list(dict.fromkeys(payload.document_ids))
    params: dict[str, Any] = {
        "household_id": str(household_id),
        "ids": [str(item) for item in ids],
    }
    rows = (
        await session.execute(
            text(
                "select id, status, filed_at, updated_at, title, tags from household_documents "
                "where household_id = :household_id and id = any(cast(:ids as uuid[])) "
                "order by id for update"
            ),
            params,
        )
    ).all()
    if len(rows) != len(ids):
        # FOR UPDATE liefert unter RLS nur aenderbare Zeilen.
        await require_editable(session, household_id, ids)
        raise queries.not_found()
    if payload.state == "filed" and any(
        row.filed_at is None and row.status not in ("ready", "failed") for row in rows
    ):
        raise _http(status.HTTP_409_CONFLICT, "household_document_not_finished")

    assignments: list[str] = []
    if payload.changes is not None:
        changes = payload.changes
        row = rows[0]
        if (
            row.status != "ready"
            or row.filed_at is not None
            or row.updated_at != changes.expected_updated_at
        ):
            raise _http(status.HTTP_409_CONFLICT, "household_document_review_conflict")
        if changes.title is not None:
            if not changes.title.strip():
                raise _http(
                    status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_title_required"
                )
            assignments.append("title = :title")
            assignments.append("title_source = 'user'")
            params["title"] = changes.title.strip()
        if changes.add_tags:
            merged = normalize_document_tags([*row.tags, *changes.add_tags])
            if len(merged) > DOCUMENT_TAG_LIMIT:
                raise _http(status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_tags_full")
            assignments.append("tags = cast(:tags as text[])")
            params["tags"] = merged
        if changes.link is not None:
            await require_entity(
                session, household_id, changes.link.entity_type, changes.link.entity_id
            )
            await _insert_link(session, household_id, user_id, ids[0], changes.link)
        for collection_id in collection_ids:
            await collections.set_membership(
                session, household_id, collection_id, ids[0], member=True
            )

    if payload.state == "filed":
        assignments.append("filed_at = now()")
        transition = "filed_at is null"
    else:
        assignments.append("filed_at = null")
        transition = "filed_at is not null"
    updated = (
        await session.execute(
            text(
                f"update household_documents set {', '.join(assignments)} "
                "where household_id = :household_id and id = any(cast(:ids as uuid[])) "
                f"and {transition} returning id, filed_at, updated_at, title, tags"
            ),
            params,
        )
    ).all()
    # Wiederholte Aufrufe sind idempotent - unveraenderte Zeilen behalten den
    # urspruenglichen Ablagezeitpunkt und den vorherigen updated_at-Wert.
    by_id = {
        UUID(str(row.id)): HouseholdDocumentReviewItem(
            id=row.id,
            filed_at=row.filed_at,
            updated_at=row.updated_at,
            title=row.title,
            tags=row.tags,
        )
        for row in [*rows, *updated]
    }
    return HouseholdDocumentReviewResult(items=[by_id[item] for item in ids])


async def delete_document(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> DeletedDocument:
    """Loescht die Zeile (samt Seiten, Verknuepfungen, Extraktionen). Die Datei
    loescht der Aufrufer NACH dem Commit; scheitert das, raeumt der Worker sie
    ueber household_document_storage_trash ab.

    Bei einem Gesundheitsbeleg verschwindet mit der Kaskade auch der
    Erstattungsbeleg samt Auslese und Vorgangsbezug.
    """
    row = (
        await session.execute(
            text(
                "delete from household_documents where id = :id and household_id = :household_id "
                "returning storage_key"
            ),
            {"id": str(document_id), "household_id": str(household_id)},
        )
    ).first()
    if row is None:
        await require_editable(session, household_id, [document_id])
        raise queries.not_found()
    return DeletedDocument(storage_key=str(row.storage_key))


async def get_authorized_content(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> AuthorizedContent:
    document = await queries.get_document(session, household_id, document_id)
    row = (
        await session.execute(
            text(
                "select storage_key from household_documents "
                "where id = :id and household_id = :household_id"
            ),
            {"id": str(document_id), "household_id": str(household_id)},
        )
    ).one()
    try:
        content = await HouseholdDocumentStorage(get_settings()).get(str(row.storage_key))
    except FileNotFoundError as exc:
        raise _http(status.HTTP_410_GONE, "household_document_object_missing") from exc
    return AuthorizedContent(document=document, content=content)


def _image_page(content: bytes, max_edge: int = _PAGE_IMAGE_EDGE) -> bytes:
    with Image.open(io.BytesIO(content)) as original:
        # Erst verkleinern, dann drehen/umwandeln: JPEG dekodiert per draft()
        # gleich in reduzierter Groesse - ein 80-MP-Foto braeuchte sonst rund
        # 0,5 GB je Aufruf. Die EXIF-Drehung bleibt erhalten.
        original.draft("RGB", (max_edge, max_edge))
        original.thumbnail((max_edge, max_edge))
        image = ImageOps.exif_transpose(original).convert("RGB")
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    return stream.getvalue()


async def render_page(
    session: AsyncSession,
    household_id: UUID,
    document_id: UUID,
    page_number: int,
    *,
    max_edge: int = _PAGE_IMAGE_EDGE,
) -> bytes:
    """Seite als PNG: PDF-Seiten wie bei den Gesundheitsbelegen gerendert,
    Bilder als begrenztes PNG (EXIF-Drehung angewendet)."""
    result = await get_authorized_content(session, household_id, document_id)
    pages = result.document.page_count or 1
    if page_number < 1 or page_number > pages:
        raise _http(status.HTTP_404_NOT_FOUND, "household_document_page_not_found")
    if result.document.mime_type == PDF_MIME:
        from worker.health_documents.reading import render_image

        png: bytes = await asyncio.to_thread(
            render_image, result.content, page_number, max_edge=max_edge
        )
        return png
    return await asyncio.to_thread(_image_page, result.content, max_edge)


async def create_link(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    document_id: UUID,
    payload: HouseholdDocumentLinkCreate,
) -> tuple[HouseholdDocumentLink, bool]:
    """Verknuepfung in der Transaktion des Aufrufers (kein Commit)."""
    await _lock_document(session, household_id, document_id)
    await require_entity(session, household_id, payload.entity_type, payload.entity_id)
    link_id, created = await _insert_link(session, household_id, user_id, document_id, payload)
    if created:
        await _touch_document(session, household_id, document_id)
    links = await queries.list_links(session, household_id, document_id)
    return next(link for link in links if link.id == link_id), created


async def delete_link(
    session: AsyncSession, household_id: UUID, document_id: UUID, link_id: UUID
) -> None:
    await _lock_document(session, household_id, document_id)
    deleted = (
        await session.execute(
            text(
                "delete from household_document_links where id = :id "
                "and document_id = :document_id and household_id = :household_id returning id"
            ),
            {
                "id": str(link_id),
                "document_id": str(document_id),
                "household_id": str(household_id),
            },
        )
    ).first()
    if deleted is None:
        raise _http(status.HTTP_404_NOT_FOUND, "household_document_link_not_found")
    await _touch_document(session, household_id, document_id)


async def reprocess_document(
    session: AsyncSession, household_id: UUID, document_id: UUID
) -> HouseholdDocumentDetail:
    """Stellt das Dokument zurueck auf 'pending'. Ein laufendes Dokument bleibt,
    wie es ist - der Worker haette es sonst unter den Fingern."""
    await queries.get_document(session, household_id, document_id)
    # Pruefen und Setzen in EINER Anweisung: zwischen einer getrennten Pruefung
    # und dem Update koennte der Worker das Dokument uebernehmen; ein Doppel-
    # klick liesse es dann zweimal gleichzeitig verarbeiten.
    reset = (
        await session.execute(
            text(
                # Ein Gesundheitsbeleg bleibt abgelegt: er gehoert nicht in den
                # Eingang, nur weil er neu gelesen wird.
                "update household_documents set status = 'pending', error = null, "
                "filed_at = case when health_person_id is not null then filed_at end "
                "where id = :id and household_id = :household_id "
                "and status <> 'processing' returning id"
            ),
            {"id": str(document_id), "household_id": str(household_id)},
        )
    ).first()
    if reset is None:
        await require_editable(session, household_id, [document_id])
        raise _http(status.HTTP_409_CONFLICT, "household_document_processing")
    return await queries.get_document_detail(session, household_id, document_id)


async def _stored_pages(session: AsyncSession, household_id: UUID, document_id: UUID) -> list[Any]:
    from worker.household_documents.evidence import page_from_row

    rows = (
        await session.execute(
            text(
                "select page_number, method, rotation, width, height, words "
                "from household_document_pages "
                "where household_id = :household_id and document_id = :document_id "
                "order by page_number"
            ),
            {"household_id": str(household_id), "document_id": str(document_id)},
        )
    ).all()
    return [
        page_from_row(row.page_number, row.method, row.rotation, row.width, row.height, row.words)
        for row in rows
    ]


async def confirm_extraction(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    document_id: UUID,
    payload: HouseholdDocumentExtractionConfirm,
) -> HouseholdDocumentExtraction:
    """Bestaetigt die Felder der juengsten Extraktion.

    Der Vorschlag bleibt unveraendert stehen; daneben stehen die bestaetigten
    Felder und je abweichendem Feld {proposed, confirmed}. Fuer korrigierte
    Werte sucht der Code die Fundstelle neu in den gespeicherten Woertern -
    ohne erneutes Lesen und ohne Modell.
    """
    await _lock_document(session, household_id, document_id)
    document = await queries.get_document(session, household_id, document_id)
    if document.status != "ready":
        raise _http(status.HTTP_409_CONFLICT, "household_document_not_ready")
    extraction = await queries.latest_extraction(session, household_id, document_id)
    doc_type = payload.doc_type or document.doc_type
    confirmed = payload.fields.model_dump(mode="json")
    if doc_type not in FIELD_DOC_TYPES and any(value is not None for value in confirmed.values()):
        raise _http(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "household_document_fields_not_applicable"
        )
    proposed = {key: extraction.fields.get(key) for key in CONTRACT_FIELD_KEYS}
    corrections = {
        key: {"proposed": proposed[key], "confirmed": confirmed[key]}
        for key in CONTRACT_FIELD_KEYS
        if proposed[key] != confirmed[key]
    }

    evidence = dict(extraction.field_evidence)
    if corrections:
        from worker.household_documents.evidence import field_entry

        pages = await _stored_pages(session, household_id, document_id)
        for key, change in corrections.items():
            if change["confirmed"] is None:
                evidence.pop(key, None)
                continue
            entry, _warnings = field_entry(key, change["confirmed"], None, pages, source="user")
            evidence[key] = entry

    await session.execute(
        text(
            "update household_document_extractions set status = 'confirmed', "
            "confirmed_fields = cast(:confirmed as jsonb), "
            "corrections = cast(:corrections as jsonb), "
            "field_evidence = cast(:evidence as jsonb), confirmed_by = :user_id, "
            "confirmed_at = now() where id = :id and household_id = :household_id"
        ),
        {
            "confirmed": json.dumps(confirmed if doc_type in FIELD_DOC_TYPES else {}),
            "corrections": json.dumps(corrections, ensure_ascii=False),
            "evidence": json.dumps(evidence, ensure_ascii=False),
            "user_id": str(user_id),
            "id": str(extraction.id),
            "household_id": str(household_id),
        },
    )
    if payload.doc_type is not None and payload.doc_type != document.doc_type:
        await session.execute(
            text(
                "update household_documents set doc_type = :doc_type, doc_type_source = 'user' "
                "where id = :id and household_id = :household_id"
            ),
            {
                "doc_type": payload.doc_type,
                "id": str(document_id),
                "household_id": str(household_id),
            },
        )
    else:
        await _touch_document(session, household_id, document_id)
    return await queries.latest_extraction(session, household_id, document_id)
