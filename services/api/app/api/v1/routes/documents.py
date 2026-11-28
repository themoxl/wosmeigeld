"""Haushalts-DMS: Dokumente zu Vertraegen, Buchungen, Policen, Vorhaben.

Eigene Route neben /v1/reimbursements/documents (Gesundheitsbelege): dort
haengt jedes Dokument an einer versicherten Person, hier am ganzen Haushalt.
Lesen fuer jedes Mitglied, Schreiben fuer Editoren - gleiche Abhaengigkeiten
und RLS-Sitzung wie die uebrigen Haushaltsrouten.

Verarbeitung (Lesen, Typ, Felder) macht der Worker
(worker.actors.process_household_document). Eingereiht wird erst nach dem
Commit, ueber eine Hintergrundaufgabe (household_document_dispatch.py).
Vertrag der Felder: docs/THEA.md Abschnitt 4.5.
"""

from __future__ import annotations

from typing import Annotated, Literal
from urllib.parse import quote
from uuid import UUID

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Response,
    UploadFile,
    status,
)
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    get_current_user,
    get_household_session,
    require_household_editor,
)
from app.auth.jwt import AuthenticatedUser
from app.core.config import get_settings
from app.schemas.household_document import (
    DocType,
    DocumentStatus,
    EntityType,
    HouseholdDocumentDetail,
    HouseholdDocumentExtraction,
    HouseholdDocumentExtractionConfirm,
    HouseholdDocumentLink,
    HouseholdDocumentLinkCreate,
    HouseholdDocumentList,
    HouseholdDocumentPageText,
    HouseholdDocumentUpdate,
    HouseholdDocumentUpload,
)
from app.services import household_document_dispatch as dispatch
from app.services import household_document_queries as queries
from app.services import household_document_service as service

router = APIRouter(prefix="/documents", tags=["documents"])

HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]
HouseholdEditorSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]
CurrentUser = Annotated[AuthenticatedUser, Depends(get_current_user)]

_PRIVATE_HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}


async def _read_limited(upload: UploadFile) -> bytes:
    maximum = get_settings().household_document_max_bytes
    chunks: list[bytes] = []
    consumed = 0
    while chunk := await upload.read(min(1024 * 1024, maximum + 1 - consumed)):
        consumed += len(chunk)
        if consumed > maximum:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="household_document_too_large",
            )
        chunks.append(chunk)
    return b"".join(chunks)


@router.get("", response_model=HouseholdDocumentList)
async def list_documents(
    session_ctx: HouseholdSession,
    entity_type: EntityType | None = None,
    entity_id: UUID | None = None,
    doc_type: DocType | None = None,
    document_status: Annotated[DocumentStatus | None, Query(alias="status")] = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> HouseholdDocumentList:
    if (entity_type is None) != (entity_id is None):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="household_document_link_incomplete",
        )
    db, household_id = session_ctx
    return await queries.list_documents(
        db,
        household_id,
        entity_type=entity_type,
        entity_id=entity_id,
        doc_type=doc_type,
        status_filter=document_status,
        q=q,
        limit=limit,
        offset=offset,
    )


@router.post("", response_model=HouseholdDocumentUpload, status_code=status.HTTP_201_CREATED)
async def upload_document(
    session_ctx: HouseholdEditorSession,
    user: CurrentUser,
    background: BackgroundTasks,
    file: Annotated[UploadFile, File()],
    title: Annotated[str | None, Form(max_length=200)] = None,
    doc_type: Annotated[DocType | None, Form()] = None,
    entity_type: Annotated[EntityType | None, Form()] = None,
    entity_id: Annotated[UUID | None, Form()] = None,
    role: Annotated[str | None, Form(max_length=60)] = None,
    supersedes_id: Annotated[UUID | None, Form()] = None,
) -> HouseholdDocumentUpload:
    if (entity_type is None) != (entity_id is None):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="household_document_link_incomplete",
        )
    db, household_id = session_ctx
    content = await _read_limited(file)
    link = (
        HouseholdDocumentLinkCreate(
            entity_type=entity_type, entity_id=entity_id, role=(role or "").strip() or None
        )
        if entity_type is not None and entity_id is not None
        else None
    )
    result = await service.upload_document(
        db,
        household_id,
        user.id,
        filename=file.filename,
        content=content,
        title=title,
        doc_type=doc_type,
        link=link,
        supersedes_id=supersedes_id,
    )
    background.add_task(dispatch.enqueue_processing, result.document.id)
    return result


@router.get("/{document_id}", response_model=HouseholdDocumentDetail)
async def get_document(document_id: UUID, session_ctx: HouseholdSession) -> HouseholdDocumentDetail:
    db, household_id = session_ctx
    return await queries.get_document_detail(db, household_id, document_id)


@router.patch("/{document_id}", response_model=HouseholdDocumentDetail)
async def update_document(
    document_id: UUID, payload: HouseholdDocumentUpdate, session_ctx: HouseholdEditorSession
) -> HouseholdDocumentDetail:
    db, household_id = session_ctx
    return await service.update_document(db, household_id, document_id, payload)


@router.delete("/{document_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_document(
    document_id: UUID, session_ctx: HouseholdEditorSession, background: BackgroundTasks
) -> Response:
    db, household_id = session_ctx
    deleted = await service.delete_document(db, household_id, document_id)
    background.add_task(dispatch.remove_stored_file, deleted.storage_key)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{document_id}/download")
async def download_document(
    document_id: UUID,
    session_ctx: HouseholdSession,
    disposition: Literal["inline", "attachment"] = "inline",
) -> Response:
    db, household_id = session_ctx
    result = await service.get_authorized_content(db, household_id, document_id)
    filename = quote(result.document.original_filename, safe="")
    return Response(
        content=result.content,
        media_type=result.document.mime_type,
        headers={
            **_PRIVATE_HEADERS,
            "Content-Disposition": f"{disposition}; filename*=UTF-8''{filename}",
            "Content-Security-Policy": "sandbox; default-src 'none'",
        },
    )


@router.get("/{document_id}/pages/{page_number}")
async def document_page(
    document_id: UUID, page_number: int, session_ctx: HouseholdSession
) -> Response:
    db, household_id = session_ctx
    png = await service.render_page(db, household_id, document_id, page_number)
    return Response(content=png, media_type="image/png", headers=_PRIVATE_HEADERS)


@router.get("/{document_id}/pages/{page_number}/text", response_model=HouseholdDocumentPageText)
async def document_page_text(
    document_id: UUID, page_number: int, session_ctx: HouseholdSession
) -> HouseholdDocumentPageText:
    db, household_id = session_ctx
    return await queries.get_document_text(db, household_id, document_id, page_number)


@router.post(
    "/{document_id}/links",
    response_model=HouseholdDocumentLink,
    status_code=status.HTTP_201_CREATED,
)
async def create_link(
    document_id: UUID,
    payload: HouseholdDocumentLinkCreate,
    session_ctx: HouseholdEditorSession,
    user: CurrentUser,
    response: Response,
) -> HouseholdDocumentLink:
    db, household_id = session_ctx
    link, created = await service.create_link(db, household_id, user.id, document_id, payload)
    if not created:
        response.status_code = status.HTTP_200_OK
    return link


@router.delete("/{document_id}/links/{link_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_link(
    document_id: UUID, link_id: UUID, session_ctx: HouseholdEditorSession
) -> Response:
    db, household_id = session_ctx
    await service.delete_link(db, household_id, document_id, link_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{document_id}/extraction", response_model=HouseholdDocumentExtraction)
async def get_extraction(
    document_id: UUID, session_ctx: HouseholdSession
) -> HouseholdDocumentExtraction:
    db, household_id = session_ctx
    return await queries.latest_extraction(db, household_id, document_id)


@router.post("/{document_id}/extraction/confirm", response_model=HouseholdDocumentExtraction)
async def confirm_extraction(
    document_id: UUID,
    payload: HouseholdDocumentExtractionConfirm,
    session_ctx: HouseholdEditorSession,
    user: CurrentUser,
) -> HouseholdDocumentExtraction:
    db, household_id = session_ctx
    return await service.confirm_extraction(db, household_id, user.id, document_id, payload)


@router.post("/{document_id}/reprocess", response_model=HouseholdDocumentDetail)
async def reprocess_document(
    document_id: UUID, session_ctx: HouseholdEditorSession, background: BackgroundTasks
) -> HouseholdDocumentDetail:
    db, household_id = session_ctx
    result = await service.reprocess_document(db, household_id, document_id)
    background.add_task(dispatch.enqueue_processing, document_id)
    return result
