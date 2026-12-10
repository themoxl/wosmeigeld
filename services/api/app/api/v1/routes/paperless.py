"""Paperless-Anbindung: einrichten, pruefen, abrufen, gepruefte Dokumente.

Lesen duerfen alle Mitglieder. Die Verbindung anlegen, aendern und
loeschen darf nur der Owner - es ist sein Paperless-Zugang. Einen Abruf
anstossen und Dokumente neu pruefen lassen darf jedes Mitglied mit
Schreibrecht.
"""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    get_household_role,
    get_household_session,
    require_household_editor,
    require_household_owner,
)
from app.schemas.open_payments import OpenPayment
from app.schemas.paperless import (
    PaperlessConnection,
    PaperlessConnectionSave,
    PaperlessDocumentList,
    PaperlessOverview,
    PaperlessSyncRequested,
    PaperlessTestRequest,
    PaperlessTestResult,
)
from app.services import open_payment_service, paperless_service
from app.services.open_payment_service import OpenPaymentError
from app.services.paperless_service import PaperlessServiceError
from app.services.worker_dispatch import (
    enqueue_open_payment_reconcile,
    enqueue_paperless_sync,
)

router = APIRouter(prefix="/paperless", tags=["paperless"])

HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]
HouseholdEditorSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]
HouseholdOwnerSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_owner)]
HouseholdRole = Annotated[str, Depends(get_household_role)]


def _http(exc: PaperlessServiceError | OpenPaymentError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=str(exc))


@router.get("", response_model=PaperlessOverview)
async def get_paperless(ctx: HouseholdSession, role: HouseholdRole) -> PaperlessOverview:
    session, household_id = ctx
    return await paperless_service.overview(session, household_id, role)


@router.put("", response_model=PaperlessConnection)
async def save_paperless(
    payload: PaperlessConnectionSave, ctx: HouseholdOwnerSession, background: BackgroundTasks
) -> PaperlessConnection:
    """Verbindung anlegen oder aendern. Neue Adresse oder neuer Schluessel
    werden vorher gegen Paperless geprueft; danach startet gleich ein Abruf."""
    session, household_id = ctx
    try:
        result = await paperless_service.save_connection(session, household_id, payload)
    except PaperlessServiceError as exc:
        raise _http(exc) from exc
    background.add_task(enqueue_paperless_sync, household_id, context="paperless_saved")
    return result


@router.delete("", status_code=status.HTTP_204_NO_CONTENT)
async def delete_paperless(ctx: HouseholdOwnerSession) -> Response:
    """Entfernt den Zugang. Gepruefte Dokumente und Zahlungen bleiben."""
    session, household_id = ctx
    try:
        await paperless_service.delete_connection(session, household_id)
    except PaperlessServiceError as exc:
        raise _http(exc) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/test", response_model=PaperlessTestResult)
async def test_paperless(
    payload: PaperlessTestRequest, ctx: HouseholdOwnerSession
) -> PaperlessTestResult:
    """Verbindung pruefen, ohne zu speichern."""
    session, household_id = ctx
    return await paperless_service.test_connection(session, household_id, payload)


@router.post("/sync", response_model=PaperlessSyncRequested, status_code=status.HTTP_202_ACCEPTED)
async def sync_paperless(
    ctx: HouseholdEditorSession, background: BackgroundTasks
) -> PaperlessSyncRequested:
    """Jetzt neue Dokumente holen und pruefen (sonst alle fuenf Minuten)."""
    session, household_id = ctx
    if not await paperless_service.has_connection(session, household_id):
        raise HTTPException(
            status_code=409, detail="Es ist keine Paperless-Verbindung eingerichtet."
        )
    background.add_task(enqueue_paperless_sync, household_id, context="button")
    return PaperlessSyncRequested(queued=True)


@router.get("/documents", response_model=PaperlessDocumentList)
async def list_paperless_documents(
    ctx: HouseholdSession,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
    without_payment: bool = False,
) -> PaperlessDocumentList:
    """Gepruefte Paperless-Dokumente mit dem Urteil der KI, neueste zuerst."""
    session, household_id = ctx
    return await paperless_service.list_documents(
        session, household_id, limit=limit, offset=offset, only_without_payment=without_payment
    )


@router.post("/documents/{document_id}/recheck", status_code=status.HTTP_202_ACCEPTED,
             response_model=PaperlessSyncRequested)
async def recheck_paperless_document(
    document_id: UUID, ctx: HouseholdEditorSession, background: BackgroundTasks
) -> PaperlessSyncRequested:
    """Dokument noch einmal pruefen lassen (z. B. nach neuer Texterkennung in Paperless)."""
    session, household_id = ctx
    try:
        await paperless_service.recheck_document(session, household_id, document_id)
    except PaperlessServiceError as exc:
        raise _http(exc) from exc
    background.add_task(enqueue_paperless_sync, household_id, context=f"recheck={document_id}")
    return PaperlessSyncRequested(queued=True)


@router.post("/documents/{document_id}/payment", response_model=OpenPayment,
             status_code=status.HTTP_201_CREATED)
async def payment_from_paperless_document(
    document_id: UUID, ctx: HouseholdEditorSession, background: BackgroundTasks
) -> OpenPayment:
    """"Doch bezahlen": eine offene Zahlung aus dem Dokument machen."""
    session, household_id = ctx
    try:
        payment_id = await paperless_service.payment_from_document(
            session, household_id, document_id
        )
        result = await open_payment_service.get_payment(session, household_id, payment_id)
    except (PaperlessServiceError, OpenPaymentError) as exc:
        raise _http(exc) from exc
    background.add_task(enqueue_paperless_sync, household_id, context="payment_from_document")
    background.add_task(enqueue_open_payment_reconcile, household_id,
                        context="payment_from_document")
    return result


@router.get("/documents/{document_id}/preview")
async def paperless_document_preview(document_id: UUID, ctx: HouseholdSession) -> Response:
    """Das Dokument aus Paperless (PDF bzw. Original) - durchgereicht, nicht gespeichert."""
    return await _download(document_id, ctx, "preview")


@router.get("/documents/{document_id}/thumb")
async def paperless_document_thumb(document_id: UUID, ctx: HouseholdSession) -> Response:
    """Vorschaubild aus Paperless."""
    return await _download(document_id, ctx, "thumb")


async def _download(
    document_id: UUID, ctx: tuple[AsyncSession, UUID], kind: str
) -> Response:
    session, household_id = ctx
    try:
        found = await paperless_service.download(session, household_id, document_id, kind)
    except PaperlessServiceError as exc:
        raise _http(exc) from exc
    headers = {
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
        # Was aus Paperless kommt, ist fremder Inhalt: nie als Seite dieser
        # Anwendung ausfuehren.
        "Content-Security-Policy": "sandbox",
    }
    media_type = found.content_type.split(";", 1)[0].strip().lower()
    if media_type != "application/pdf" and (
        not media_type.startswith("image/") or media_type == "image/svg+xml"
    ):
        media_type = "application/octet-stream"
        headers["Content-Disposition"] = "attachment"
    return Response(content=found.content, media_type=media_type, headers=headers)
