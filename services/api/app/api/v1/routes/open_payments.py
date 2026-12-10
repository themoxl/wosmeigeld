"""Offene Zahlungen: was der Haushalt noch bezahlen muss.

Lesen duerfen alle Mitglieder, aendern alle mit Schreibrecht. Nach jeder
Aenderung, die den Abgleich oder die Paperless-Tags betrifft, reiht die Route
den Worker ein - als Hintergrundaufgabe, also erst nach dem Commit (siehe
worker_dispatch.enqueue_contract_reconcile).
"""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    get_household_role,
    get_household_session,
    require_household_editor,
)
from app.schemas.open_payments import (
    OpenPayment,
    OpenPaymentCandidate,
    OpenPaymentCreate,
    OpenPaymentDismiss,
    OpenPaymentList,
    OpenPaymentPaid,
    OpenPaymentReview,
    OpenPaymentUpdate,
    ReconcileResult,
)
from app.services import open_payment_service
from app.services.open_payment_service import OpenPaymentError
from app.services.worker_dispatch import (
    enqueue_open_payment_reconcile,
    enqueue_paperless_sync,
)

router = APIRouter(prefix="/open-payments", tags=["open-payments"])

HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]
HouseholdEditorSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]
HouseholdRole = Annotated[str, Depends(get_household_role)]


def _http(exc: OpenPaymentError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=str(exc))


def _after_change(
    background: BackgroundTasks, household_id: UUID, *, reconcile: bool, tags: bool, context: str
) -> None:
    if reconcile:
        background.add_task(enqueue_open_payment_reconcile, household_id, context=context)
    if tags:
        background.add_task(enqueue_paperless_sync, household_id, context=context)


@router.get("", response_model=OpenPaymentList)
async def list_open_payments(ctx: HouseholdSession, role: HouseholdRole) -> OpenPaymentList:
    """Offene Zahlungen (nach Dringlichkeit) und die der letzten 180 Tage
    erledigten, dazu Summen und der Stand der Paperless-Anbindung."""
    session, household_id = ctx
    return await open_payment_service.list_payments(
        session, household_id, can_edit=role in ("owner", "editor")
    )


@router.post("", response_model=OpenPayment, status_code=status.HTTP_201_CREATED)
async def create_open_payment(
    payload: OpenPaymentCreate, ctx: HouseholdEditorSession, background: BackgroundTasks
) -> OpenPayment:
    """Eine Zahlung von Hand anlegen (z. B. Handwerkerrechnung auf Papier)."""
    session, household_id = ctx
    try:
        payment_id = await open_payment_service.create_payment(session, household_id, payload)
        result = await open_payment_service.get_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc
    _after_change(background, household_id, reconcile=True, tags=False,
                  context=f"open_payment_created={payment_id}")
    return result


@router.post("/reconcile", response_model=ReconcileResult, status_code=status.HTTP_202_ACCEPTED)
async def reconcile_open_payments(
    ctx: HouseholdEditorSession, background: BackgroundTasks
) -> ReconcileResult:
    """Jetzt nach passenden Buchungen suchen."""
    _session, household_id = ctx
    background.add_task(enqueue_open_payment_reconcile, household_id, context="button")
    return ReconcileResult(queued=True)


@router.get("/{payment_id}", response_model=OpenPayment)
async def get_open_payment(payment_id: UUID, ctx: HouseholdSession) -> OpenPayment:
    session, household_id = ctx
    try:
        return await open_payment_service.get_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc


@router.patch("/{payment_id}", response_model=OpenPayment)
async def update_open_payment(
    payment_id: UUID,
    payload: OpenPaymentUpdate,
    ctx: HouseholdEditorSession,
    background: BackgroundTasks,
) -> OpenPayment:
    """Felder korrigieren (Betrag, Frist, IBAN ...). Ein Buchungsvorschlag zum
    alten Stand faellt dabei weg; der Abgleich sucht neu."""
    session, household_id = ctx
    try:
        await open_payment_service.update_payment(session, household_id, payment_id, payload)
        result = await open_payment_service.get_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc
    _after_change(background, household_id, reconcile=True, tags=False,
                  context=f"open_payment_updated={payment_id}")
    return result


@router.delete("/{payment_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_open_payment(payment_id: UUID, ctx: HouseholdEditorSession) -> Response:
    """Nur von Hand angelegte Zahlungen; Zahlungen aus Paperless werden erledigt."""
    session, household_id = ctx
    try:
        await open_payment_service.delete_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.put("/{payment_id}/review", response_model=OpenPayment)
async def review_open_payment(
    payment_id: UUID, payload: OpenPaymentReview, ctx: HouseholdEditorSession
) -> OpenPayment:
    """Haken "geprueft" setzen oder entfernen, mit Vermerk. Aendert sonst nichts."""
    session, household_id = ctx
    try:
        await open_payment_service.set_review(
            session, household_id, payment_id, reviewed=payload.reviewed, note=payload.note
        )
        return await open_payment_service.get_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc


@router.post("/{payment_id}/paid", response_model=OpenPayment)
async def mark_open_payment_paid(
    payment_id: UUID,
    payload: OpenPaymentPaid,
    ctx: HouseholdEditorSession,
    background: BackgroundTasks,
) -> OpenPayment:
    """Als bezahlt markieren - mit der Buchung, die es war, oder ohne."""
    session, household_id = ctx
    try:
        await open_payment_service.mark_paid(
            session, household_id, payment_id,
            transaction_id=payload.transaction_id, paid_on=payload.paid_on,
        )
        result = await open_payment_service.get_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc
    _after_change(background, household_id, reconcile=True, tags=True,
                  context=f"open_payment_paid={payment_id}")
    return result


@router.post("/{payment_id}/reopen", response_model=OpenPayment)
async def reopen_open_payment(
    payment_id: UUID, ctx: HouseholdEditorSession, background: BackgroundTasks
) -> OpenPayment:
    """Wieder offen: bezahlt oder erledigt war ein Irrtum."""
    session, household_id = ctx
    try:
        await open_payment_service.reopen(session, household_id, payment_id)
        result = await open_payment_service.get_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc
    _after_change(background, household_id, reconcile=True, tags=True,
                  context=f"open_payment_reopened={payment_id}")
    return result


@router.post("/{payment_id}/dismiss", response_model=OpenPayment)
async def dismiss_open_payment(
    payment_id: UUID,
    payload: OpenPaymentDismiss,
    ctx: HouseholdEditorSession,
    background: BackgroundTasks,
) -> OpenPayment:
    """Erledigt ohne Zahlung: storniert, Gutschrift, doppelt, falsch erkannt."""
    session, household_id = ctx
    try:
        await open_payment_service.dismiss(session, household_id, payment_id, payload.reason)
        result = await open_payment_service.get_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc
    _after_change(background, household_id, reconcile=True, tags=True,
                  context=f"open_payment_dismissed={payment_id}")
    return result


@router.get("/{payment_id}/candidates", response_model=list[OpenPaymentCandidate])
async def open_payment_candidates(
    payment_id: UUID, ctx: HouseholdSession
) -> list[OpenPaymentCandidate]:
    """Abbuchungen zur Auswahl von Hand, beste zuerst."""
    session, household_id = ctx
    try:
        return await open_payment_service.candidates(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc


@router.post("/matches/{match_id}/confirm", response_model=OpenPayment)
async def confirm_open_payment_match(
    match_id: UUID, ctx: HouseholdEditorSession, background: BackgroundTasks
) -> OpenPayment:
    """Vorschlag des Abgleichs bestaetigen: die Zahlung ist bezahlt."""
    session, household_id = ctx
    try:
        payment_id = await open_payment_service.confirm_match(session, household_id, match_id)
        result = await open_payment_service.get_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc
    _after_change(background, household_id, reconcile=True, tags=True,
                  context=f"open_payment_match_confirmed={match_id}")
    return result


@router.post("/matches/{match_id}/reject", response_model=OpenPayment)
async def reject_open_payment_match(
    match_id: UUID, ctx: HouseholdEditorSession, background: BackgroundTasks
) -> OpenPayment:
    """"Diese Buchung war es nicht" - wird fuer diese Zahlung nie wieder vorgeschlagen."""
    session, household_id = ctx
    try:
        payment_id = await open_payment_service.reject_match(session, household_id, match_id)
        result = await open_payment_service.get_payment(session, household_id, payment_id)
    except OpenPaymentError as exc:
        raise _http(exc) from exc
    _after_change(background, household_id, reconcile=True, tags=False,
                  context=f"open_payment_match_rejected={match_id}")
    return result
