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
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    get_current_user,
    get_household_session,
    require_household_editor,
)
from app.auth.jwt import AuthenticatedUser
from app.core.config import get_settings
from app.schemas.household_document import (
    DOCUMENT_TAG_MAX_LENGTH,
    DocType,
    DocumentArea,
    DocumentDuplicates,
    DocumentLinkState,
    DocumentReviewState,
    DocumentSort,
    DocumentStatus,
    EntityType,
    HouseholdDocumentDetail,
    HouseholdDocumentExtraction,
    HouseholdDocumentExtractionConfirm,
    HouseholdDocumentFilingSuggestions,
    HouseholdDocumentHealthPerson,
    HouseholdDocumentLink,
    HouseholdDocumentLinkCreate,
    HouseholdDocumentList,
    HouseholdDocumentMetadataSuggestion,
    HouseholdDocumentPageText,
    HouseholdDocumentReviewRequest,
    HouseholdDocumentReviewResult,
    HouseholdDocumentSummary,
    HouseholdDocumentUpdate,
    HouseholdDocumentUpload,
    normalize_document_tag,
)
from app.schemas.household_document_ai import (
    DocumentAiFilingState,
    DocumentAiRevertResult,
    DocumentAiRunDetail,
    DocumentAiRunList,
    DocumentFilingRequest,
    DocumentFilingRequestResult,
    DocumentFilingSettings,
    DocumentFilingSettingsUpdate,
    DocumentMoveRequest,
    DocumentMoveResult,
)
from app.schemas.household_document_collection import (
    HouseholdDocumentCollection,
    HouseholdDocumentCollectionCreate,
    HouseholdDocumentCollectionUpdate,
    ReimbursementSourcesUpdate,
)
from app.services import ai_answers, ai_household_document_metadata_service
from app.services import household_document_collection_service as collections
from app.services import household_document_dispatch as dispatch
from app.services import household_document_filing_runs as filing_runs
from app.services import household_document_filing_service as filing
from app.services import household_document_health_service as health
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
    tag: Annotated[str | None, Query(min_length=1, max_length=DOCUMENT_TAG_MAX_LENGTH)] = None,
    sort: DocumentSort | None = None,
    link_state: DocumentLinkState | None = None,
    review_state: DocumentReviewState | None = None,
    collection_id: UUID | None = None,
    include_subfolders: bool = True,
    duplicates: DocumentDuplicates = "hide",
    area: DocumentArea | None = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> HouseholdDocumentList:
    if (entity_type is None) != (entity_id is None):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="household_document_link_incomplete",
        )
    try:
        tag = normalize_document_tag(tag) if tag is not None else None
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="household_document_invalid_tag",
        ) from exc
    db, household_id = session_ctx
    return await queries.list_documents(
        db,
        household_id,
        entity_type=entity_type,
        entity_id=entity_id,
        doc_type=doc_type,
        status_filter=document_status,
        q=q,
        tag=tag,
        sort=sort,
        link_state=link_state,
        review_state=review_state,
        collection_id=collection_id,
        include_subfolders=include_subfolders,
        duplicates=duplicates,
        area=area,
        limit=limit,
        offset=offset,
    )


@router.get("/tags", response_model=list[str])
async def list_document_tags(session_ctx: HouseholdSession) -> list[str]:
    db, household_id = session_ctx
    return await queries.list_document_tags(db, household_id)


@router.get("/summary", response_model=HouseholdDocumentSummary)
async def document_summary(session_ctx: HouseholdSession) -> HouseholdDocumentSummary:
    db, household_id = session_ctx
    return await queries.document_summary(db, household_id)


@router.get("/collections", response_model=list[HouseholdDocumentCollection])
async def list_collections(
    session_ctx: HouseholdSession,
    document_id: UUID | None = None,
    reimbursement_source: bool | None = None,
) -> list[HouseholdDocumentCollection]:
    db, household_id = session_ctx
    return await collections.list_collections(
        db, household_id, document_id=document_id, reimbursement_source=reimbursement_source
    )


@router.put(
    "/collections/reimbursement-sources", response_model=list[HouseholdDocumentCollection]
)
async def set_reimbursement_sources(
    payload: ReimbursementSourcesUpdate,
    session_ctx: HouseholdEditorSession,
    background: BackgroundTasks,
) -> list[HouseholdDocumentCollection]:
    """Akten, deren Inhalt Erstattungen nutzt. Belege darin werden erkannt und
    uebernommen (Worker, detect_health_documents)."""
    db, household_id = session_ctx
    result = await collections.set_reimbursement_sources(db, household_id, payload.collection_ids)
    background.add_task(dispatch.wake_health_detection)
    return result


@router.post(
    "/collections", response_model=HouseholdDocumentCollection, status_code=status.HTTP_201_CREATED
)
async def create_collection(
    payload: HouseholdDocumentCollectionCreate, session_ctx: HouseholdEditorSession
) -> HouseholdDocumentCollection:
    db, household_id = session_ctx
    return await collections.create_collection(db, household_id, payload)


@router.patch("/collections/{collection_id}", response_model=HouseholdDocumentCollection)
async def update_collection(
    collection_id: UUID,
    payload: HouseholdDocumentCollectionUpdate,
    session_ctx: HouseholdEditorSession,
) -> HouseholdDocumentCollection:
    db, household_id = session_ctx
    return await collections.update_collection(db, household_id, collection_id, payload)


@router.delete("/collections/{collection_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_collection(
    collection_id: UUID, session_ctx: HouseholdEditorSession, recursive: bool = False
) -> Response:
    db, household_id = session_ctx
    await collections.delete_collection(db, household_id, collection_id, recursive=recursive)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.put(
    "/collections/{collection_id}/documents/{document_id}", status_code=status.HTTP_204_NO_CONTENT
)
async def add_collection_document(
    collection_id: UUID,
    document_id: UUID,
    session_ctx: HouseholdEditorSession,
    user: CurrentUser,
    background: BackgroundTasks,
    assign_person: bool = False,
) -> Response:
    """Legt ein Dokument in eine Akte. Eine private Akte nimmt nur Belege ihrer
    Person auf; mit assign_person wird ein allgemeines Dokument dabei dieser
    Person zugeordnet (und in Erstattungen gefuehrt)."""
    db, household_id = session_ctx
    person_id = await collections.collection_person(db, household_id, collection_id)
    if person_id is not None and assign_person:
        current = await queries.get_document(db, household_id, document_id)
        if current.health_person_id is None:
            assignment = await health.assign_health_person(
                db, household_id, user.id, document_id, person_id
            )
            if assignment.task_id is not None:
                background.add_task(dispatch.wake_health_extraction, household_id)
    await collections.set_membership(db, household_id, collection_id, document_id, member=True)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete(
    "/collections/{collection_id}/documents/{document_id}", status_code=status.HTTP_204_NO_CONTENT
)
async def remove_collection_document(
    collection_id: UUID, document_id: UUID, session_ctx: HouseholdEditorSession
) -> Response:
    db, household_id = session_ctx
    await collections.set_membership(db, household_id, collection_id, document_id, member=False)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/review", response_model=HouseholdDocumentReviewResult)
async def review_documents(
    payload: HouseholdDocumentReviewRequest,
    session_ctx: HouseholdEditorSession,
    user: CurrentUser,
    background: BackgroundTasks,
) -> HouseholdDocumentReviewResult:
    db, household_id = session_ctx
    result = await service.review_documents(db, household_id, user.id, payload)
    if payload.changes is not None and payload.changes.health_person_id is not None:
        # In derselben Transaktion: scheitert die Zuordnung, bleibt auch die
        # Ablage ungeschehen.
        assignment = await health.assign_health_person(
            db, household_id, user.id, payload.document_ids[0], payload.changes.health_person_id
        )
        if assignment.task_id is not None:
            background.add_task(dispatch.wake_health_extraction, household_id)
    return result


# ---------------------------------------------------------------- KI-Ablage
# Statische Pfade vor /{document_id}, sonst greift dort die UUID-Pruefung.


@router.get("/ai-filing/settings", response_model=DocumentFilingSettings)
async def get_filing_settings(session_ctx: HouseholdSession) -> DocumentFilingSettings:
    db, household_id = session_ctx
    return await filing_runs.get_settings(db, household_id)


@router.put("/ai-filing/settings", response_model=DocumentFilingSettings)
async def update_filing_settings(
    payload: DocumentFilingSettingsUpdate,
    session_ctx: HouseholdEditorSession,
    user: CurrentUser,
    background: BackgroundTasks,
) -> DocumentFilingSettings:
    db, household_id = session_ctx
    result = await filing_runs.update_settings(db, household_id, user.id, payload)
    if result.enabled:
        # Der periodische Job stellt den Task ein; geweckt wird nur die Schlange.
        background.add_task(dispatch.wake_ai_queue, household_id)
    return result


@router.post("/ai-filing/cleanup", response_model=DocumentFilingRequestResult)
async def start_filing_cleanup(
    session_ctx: HouseholdEditorSession, user: CurrentUser, background: BackgroundTasks
) -> DocumentFilingRequestResult:
    db, household_id = session_ctx
    result = await filing_runs.cleanup(db, household_id, user.id)
    if result.task_id is not None:
        background.add_task(dispatch.wake_ai_queue, household_id)
    return result


@router.post("/ai-filing/requests", response_model=DocumentFilingRequestResult)
async def request_filing(
    payload: DocumentFilingRequest,
    session_ctx: HouseholdEditorSession,
    user: CurrentUser,
    background: BackgroundTasks,
) -> DocumentFilingRequestResult:
    db, household_id = session_ctx
    result = await filing_runs.request_filing(db, household_id, user.id, payload)
    if result.task_id is not None:
        background.add_task(dispatch.wake_ai_queue, household_id)
    return result


@router.get("/ai-filing/runs", response_model=DocumentAiRunList)
async def list_filing_runs(
    session_ctx: HouseholdSession, limit: Annotated[int, Query(ge=1, le=100)] = 20
) -> DocumentAiRunList:
    db, household_id = session_ctx
    return await filing_runs.list_runs(db, household_id, limit=limit)


@router.get("/ai-filing/runs/{run_id}", response_model=DocumentAiRunDetail)
async def get_filing_run(run_id: UUID, session_ctx: HouseholdSession) -> DocumentAiRunDetail:
    db, household_id = session_ctx
    return await filing_runs.get_run(db, household_id, run_id)


@router.post("/ai-filing/runs/{run_id}/revert", response_model=DocumentAiRevertResult)
async def revert_filing_run(
    run_id: UUID, session_ctx: HouseholdEditorSession, user: CurrentUser
) -> DocumentAiRevertResult:
    db, household_id = session_ctx
    return await filing_runs.revert_run(db, household_id, user.id, run_id)


@router.post("/organize/move", response_model=DocumentMoveResult)
async def move_documents(
    payload: DocumentMoveRequest, session_ctx: HouseholdEditorSession
) -> DocumentMoveResult:
    db, household_id = session_ctx
    return await filing_runs.move_documents(db, household_id, payload)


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
    collection_id: Annotated[UUID | None, Form()] = None,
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
    if collection_id is not None:
        # Vor dem Ablegen der Datei pruefen, damit keine verwaiste Datei bleibt.
        target = await collections.require_collection(db, household_id, collection_id)
        if target.kind != "manual":
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="household_document_collection_smart_membership",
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
    if collection_id is not None:
        # In derselben Transaktion: scheitert die Ablage in der Akte, entsteht
        # auch kein Dokument. Eine private Akte macht es zum Beleg ihrer Person.
        person_id = await collections.collection_person(db, household_id, collection_id)
        if person_id is not None:
            assignment = await health.assign_health_person(
                db, household_id, user.id, result.document.id, person_id
            )
            if assignment.task_id is not None:
                background.add_task(dispatch.wake_health_extraction, household_id)
        await collections.set_membership(
            db, household_id, collection_id, result.document.id, member=True
        )
        result = result.model_copy(
            update={
                "document": await queries.get_document_detail(
                    db, household_id, result.document.id
                )
            }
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


@router.post(
    "/{document_id}/metadata/suggest",
    response_model=HouseholdDocumentMetadataSuggestion,
)
async def suggest_document_metadata(
    document_id: UUID, session_ctx: HouseholdEditorSession
) -> HouseholdDocumentMetadataSuggestion | JSONResponse:
    """Schlaegt Angaben aus dem gelesenen Dokumenttext vor."""
    db, household_id = session_ctx
    try:
        return await ai_household_document_metadata_service.suggest_metadata(
            db, household_id, document_id
        )
    except ai_answers.AIStepError as exc:
        return exc.response()


@router.put("/{document_id}/health-person", response_model=HouseholdDocumentDetail)
async def assign_health_person(
    document_id: UUID,
    payload: HouseholdDocumentHealthPerson,
    session_ctx: HouseholdEditorSession,
    user: CurrentUser,
    background: BackgroundTasks,
) -> HouseholdDocumentDetail:
    """Ordnet das Dokument als Gesundheitsbeleg einer Person zu: es wird
    privat (nur mit Gesundheitsfreigabe sichtbar) und in Erstattungen
    gefuehrt, die PKV-Auslese startet nach dem Commit."""
    db, household_id = session_ctx
    result = await health.assign_health_person(
        db, household_id, user.id, document_id, payload.person_id
    )
    if result.task_id is not None:
        background.add_task(dispatch.wake_health_extraction, household_id)
    return result.document


@router.delete("/{document_id}/health-person", response_model=HouseholdDocumentDetail)
async def unassign_health_person(
    document_id: UUID, session_ctx: HouseholdEditorSession
) -> HouseholdDocumentDetail:
    """Hebt die Zuordnung auf; 409, solange der Beleg in Erstattungen liegt."""
    db, household_id = session_ctx
    return await health.unassign_health_person(db, household_id, document_id)


@router.delete("/{document_id}/health-suggestion", response_model=HouseholdDocumentDetail)
async def dismiss_health_suggestion(
    document_id: UUID, session_ctx: HouseholdEditorSession
) -> HouseholdDocumentDetail:
    """Kein Gesundheitsbeleg: Vorschlag ablehnen."""
    db, household_id = session_ctx
    return await health.dismiss_health_suggestion(db, household_id, document_id)


@router.get("/{document_id}/ai-filing", response_model=DocumentAiFilingState)
async def get_document_ai_filing(
    document_id: UUID, session_ctx: HouseholdSession
) -> DocumentAiFilingState:
    db, household_id = session_ctx
    return await filing_runs.document_state(db, household_id, document_id)


@router.post("/{document_id}/ai-filing/revert", response_model=DocumentAiRevertResult)
async def revert_document_ai_filing(
    document_id: UUID, session_ctx: HouseholdEditorSession, user: CurrentUser
) -> DocumentAiRevertResult:
    db, household_id = session_ctx
    return await filing_runs.revert_document(db, household_id, user.id, document_id)


@router.post("/{document_id}/not-duplicate", response_model=DocumentAiRevertResult)
async def mark_not_duplicate(
    document_id: UUID, session_ctx: HouseholdEditorSession, user: CurrentUser
) -> DocumentAiRevertResult:
    db, household_id = session_ctx
    return await filing_runs.not_duplicate(db, household_id, user.id, document_id)


@router.get("/{document_id}/filing-suggestions", response_model=HouseholdDocumentFilingSuggestions)
async def suggest_filing(
    document_id: UUID, session_ctx: HouseholdEditorSession
) -> HouseholdDocumentFilingSuggestions:
    db, household_id = session_ctx
    return await filing.suggest_filing(db, household_id, document_id)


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
    document_id: UUID,
    page_number: int,
    session_ctx: HouseholdSession,
    max_edge: Annotated[int, Query(ge=128, le=2000)] = 2000,
) -> Response:
    db, household_id = session_ctx
    png = await service.render_page(db, household_id, document_id, page_number, max_edge=max_edge)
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
