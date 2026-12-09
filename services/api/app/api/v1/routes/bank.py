"""Bankverbindungen (FinTS): Einrichtung, Kontenzuordnung, Abruf anstossen.

Lesen duerfen alle Mitglieder. Die Verbindung anlegen, aendern und loeschen
darf nur der Owner - es ist sein Bankzugang. Einen Umsatzabruf anstossen darf
jedes Mitglied mit Schreibrecht; das Ergebnis landet ohnehin erst als Import
zur Pruefung.

Der eigentliche Bankverkehr laeuft im Worker (worker/bank/runner.py); die
Endpunkte hier legen Durchlaeufe an und reihen sie ein. Die Oberflaeche
verfolgt den Durchlauf ueber GET /v1/bank-connections bzw. /runs/{id}.
"""

import logging
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response, status
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    get_household_role,
    get_household_session,
    require_household_editor,
    require_household_owner,
)
from app.schemas.bank import (
    BankAccountLinkUpdate,
    BankConnection,
    BankConnectionCreate,
    BankConnectionUpdate,
    BankFetchRun,
    BankOverview,
    BankRunCreate,
)
from app.services import bank_service
from app.services.bank_service import BankServiceError
from app.services.worker_dispatch import bank_fetch_actor

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/bank-connections", tags=["bank"])

HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]
HouseholdEditorSession = Annotated[
    tuple[AsyncSession, UUID], Depends(require_household_editor)
]
HouseholdOwnerSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_owner)]
HouseholdRole = Annotated[str, Depends(get_household_role)]

_NOT_QUEUED = "Der Abruf konnte nicht gestartet werden (Verarbeitungsdienst nicht erreichbar)."


def _http_error(exc: BankServiceError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=str(exc))


async def _dispatch(run_id: UUID, household_id: UUID) -> None:
    """Nach dem Commit einreihen - vorher saehe der Worker den Durchlauf nicht."""
    try:
        await run_in_threadpool(bank_fetch_actor.send, str(run_id))
    except Exception as exc:
        logger.exception("Bankabruf konnte nicht eingereiht werden (run_id=%s)", run_id)
        await bank_service.mark_run_not_queued(run_id, household_id, _NOT_QUEUED)
        raise HTTPException(status_code=503, detail=_NOT_QUEUED) from exc


@router.get("", response_model=BankOverview)
async def get_bank_overview(ctx: HouseholdSession) -> BankOverview:
    """Alle Bankverbindungen des Haushalts samt Konten und letztem Durchlauf.
    `available` sagt, ob der Server ueberhaupt FinTS kann (Produkt-ID)."""
    session, household_id = ctx
    return await bank_service.overview(session, household_id)


@router.post("", response_model=BankConnection, status_code=status.HTTP_201_CREATED)
async def create_bank_connection(
    payload: BankConnectionCreate, ctx: HouseholdOwnerSession
) -> BankConnection:
    """Legt eine Verbindung an und startet gleich die Einrichtung (TAN-
    Verfahren ermitteln, Kontenliste laden - so weit es ohne Rueckfrage geht)."""
    session, household_id = ctx
    try:
        connection_id, run_id = await bank_service.create_connection(
            session, household_id, payload
        )
        result = await bank_service.get_connection(session, household_id, connection_id)
    except BankServiceError as exc:
        raise _http_error(exc) from exc
    await session.commit()
    await _dispatch(run_id, household_id)
    return result


@router.patch("/{connection_id}", response_model=BankConnection)
async def update_bank_connection(
    connection_id: UUID, payload: BankConnectionUpdate, ctx: HouseholdOwnerSession
) -> BankConnection:
    """Aendert Bezeichnung, Zugangsdaten, PIN, TAN-Verfahren/-Medium oder den
    Zeitplan. Braucht die Aenderung einen neuen Einrichtungslauf, startet er
    sofort."""
    session, household_id = ctx
    try:
        run_id = await bank_service.update_connection(
            session, household_id, connection_id, payload
        )
        result = await bank_service.get_connection(session, household_id, connection_id)
    except BankServiceError as exc:
        raise _http_error(exc) from exc
    await session.commit()
    if run_id is not None:
        await _dispatch(run_id, household_id)
    return result


@router.delete("/{connection_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_bank_connection(connection_id: UUID, ctx: HouseholdOwnerSession) -> Response:
    """Entfernt die Verbindung samt PIN und Kontenzuordnung. Bereits
    abgerufene Importe und uebernommene Buchungen bleiben."""
    session, household_id = ctx
    try:
        await bank_service.delete_connection(session, household_id, connection_id)
    except BankServiceError as exc:
        raise _http_error(exc) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.patch("/{connection_id}/accounts/{link_id}", response_model=BankConnection)
async def update_bank_account_link(
    connection_id: UUID,
    link_id: UUID,
    payload: BankAccountLinkUpdate,
    ctx: HouseholdOwnerSession,
) -> BankConnection:
    """Ordnet ein Bankkonto einem Konto der App zu (account_id null: nicht
    abrufen) oder schaltet den Abruf dieses Kontos aus."""
    session, household_id = ctx
    try:
        await bank_service.update_account_link(
            session, household_id, connection_id, link_id, payload
        )
        return await bank_service.get_connection(session, household_id, connection_id)
    except BankServiceError as exc:
        raise _http_error(exc) from exc


@router.get("/{connection_id}/runs", response_model=list[BankFetchRun])
async def list_bank_runs(connection_id: UUID, ctx: HouseholdSession) -> list[BankFetchRun]:
    session, household_id = ctx
    try:
        return await bank_service.list_runs(session, household_id, connection_id)
    except BankServiceError as exc:
        raise _http_error(exc) from exc


@router.post(
    "/{connection_id}/runs", response_model=BankFetchRun, status_code=status.HTTP_202_ACCEPTED
)
async def request_bank_run(
    connection_id: UUID,
    payload: BankRunCreate,
    ctx: HouseholdEditorSession,
    role: HouseholdRole,
) -> BankFetchRun:
    """'fetch': Umsaetze jetzt abrufen (jedes Mitglied mit Schreibrecht) - alle
    zum Abruf eingerichteten Konten oder nur die in account_link_ids genannten.
    'setup': Einrichtung erneut versuchen bzw. Kontenliste neu laden (Owner)."""
    session, household_id = ctx
    if payload.kind == "setup" and role != "owner":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="household_owner_required"
        )
    try:
        run_id = await bank_service.request_run(
            session, household_id, connection_id, payload.kind, payload.account_link_ids
        )
        result = await bank_service.get_run(session, household_id, run_id)
    except BankServiceError as exc:
        raise _http_error(exc) from exc
    await session.commit()
    await _dispatch(run_id, household_id)
    return result


@router.get("/runs/{run_id}", response_model=BankFetchRun)
async def get_bank_run(run_id: UUID, ctx: HouseholdSession) -> BankFetchRun:
    session, household_id = ctx
    try:
        return await bank_service.get_run(session, household_id, run_id)
    except BankServiceError as exc:
        raise _http_error(exc) from exc
