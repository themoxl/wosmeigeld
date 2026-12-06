"""Home-Assistant-Anbindung (docs/HOME-ASSISTANT.md), Praefix /v1/home-assistant.

Zwei Seiten unter einem Praefix, mit getrennter Anmeldung:

- Verwaltung (Web-App, Supabase-JWT + X-Household-Id): /setup, /tokens,
  /package, /dashboard. Zugangsschluessel anlegen, aendern, widerrufen.
- Bruecke (Home Assistant, Bearer wmg_ha_...): /status, /changes, /snapshot,
  /expenses, /notes, /options, /thea/*. Jede Abfrage laeuft unter RLS mit
  den aktuellen Rechten der Person des Schluessels (app/auth/ha_token.py).
- Ausnahme mit eigener Freigabe (ha.login): /login-link liefert einen
  Einmal-Code, mit dem Home Assistant die ganze Web-App in seiner
  Seitenleiste anmeldet (app/services/ha_login_service.py).

Keine Zahlungen, keine Ueberweisungen: Schreibend gibt es nur den Eintrag
einer Ausgabe/Einnahme ins Haushaltsbuch und eine Notiz - jeweils mit
eigener, ausdruecklich zu vergebender Freigabe.
"""

from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response, status
from fastapi.responses import PlainTextResponse
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    HouseholdRoleDep,
    get_current_user,
    get_household_session,
)
from app.auth.ha_token import HaPrincipal, HaPrincipalDep, ha_session
from app.auth.jwt import AuthenticatedUser
from app.core.version import app_version
from app.schemas.home_assistant import (
    HaCategory,
    HaChanges,
    HaExpenseCreate,
    HaExpenseCreated,
    HaLoginLink,
    HaNoteCreate,
    HaNoteCreated,
    HaOptions,
    HaReportRequest,
    HaSetupInfo,
    HaSnapshot,
    HaStatus,
    HaTheaAsk,
    HaTheaRun,
    HaTokenCreate,
    HaTokenCreated,
    HaTokenList,
    HaTokenRead,
    HaTokenUpdate,
)
from app.services import (
    ha_action_service,
    ha_login_service,
    ha_package_service,
    ha_snapshot_service,
    ha_thea_service,
    ha_token_service,
)

router = APIRouter(prefix="/home-assistant", tags=["home-assistant"])

HouseholdSession = Annotated[tuple[AsyncSession, UUID], Depends(get_household_session)]
CurrentUser = Annotated[AuthenticatedUser, Depends(get_current_user)]


# ================================================================ Verwaltung


@router.get("/setup", response_model=HaSetupInfo)
async def get_setup(ctx: HouseholdSession, role: HouseholdRoleDep) -> HaSetupInfo:
    """Was die Einrichtungsseite wissen muss: Rolle, Freigabekatalog, Versionen."""
    return HaSetupInfo(
        role=role,
        can_write=role in ha_token_service.EDITOR_ROLES,
        is_owner=role == "owner",
        integration_version=ha_package_service.integration_version(),
        server_version=app_version(),
        scopes=list(ha_token_service.SCOPES),
    )


@router.get("/tokens", response_model=HaTokenList)
async def list_tokens(ctx: HouseholdSession, user: CurrentUser) -> HaTokenList:
    """Eigene Zugaenge; der Owner sieht alle Zugaenge des Haushalts."""
    session, household_id = ctx
    return HaTokenList(items=await ha_token_service.list_tokens(session, household_id, user.id))


@router.post("/tokens", response_model=HaTokenCreated, status_code=status.HTTP_201_CREATED)
async def create_token(
    payload: HaTokenCreate, ctx: HouseholdSession, role: HouseholdRoleDep, user: CurrentUser
) -> HaTokenCreated:
    """Neuer Zugang fuer die angemeldete Person in diesem Haushalt. Der
    Klartext steht nur in dieser Antwort; gespeichert wird der Hash."""
    session, household_id = ctx
    created = await ha_token_service.create_token(
        session,
        household_id,
        user.id,
        role,
        name=payload.name,
        scopes=payload.scopes,
        expires_in_days=payload.expires_in_days,
    )
    return HaTokenCreated(**created.read.model_dump(), token=created.token)


@router.patch("/tokens/{token_id}", response_model=HaTokenRead)
async def update_token(
    token_id: UUID,
    payload: HaTokenUpdate,
    ctx: HouseholdSession,
    role: HouseholdRoleDep,
    user: CurrentUser,
) -> HaTokenRead:
    """Name oder Freigaben aendern - Home Assistant uebernimmt neue Freigaben
    bei der naechsten Aktualisierung, ohne neue Einrichtung."""
    session, household_id = ctx
    return await ha_token_service.update_token(
        session, household_id, user.id, role, token_id, name=payload.name, scopes=payload.scopes
    )


@router.post("/tokens/{token_id}/revoke", response_model=HaTokenRead)
async def revoke_token(token_id: UUID, ctx: HouseholdSession, user: CurrentUser) -> HaTokenRead:
    session, household_id = ctx
    return await ha_token_service.revoke_token(session, household_id, user.id, token_id)


@router.delete("/tokens/{token_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_token(token_id: UUID, ctx: HouseholdSession, user: CurrentUser) -> Response:
    session, household_id = ctx
    await ha_token_service.delete_token(session, household_id, user.id, token_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/package", response_class=Response)
async def download_package(_user: CurrentUser) -> Response:
    """Installationspaket (ZIP) der nativen Integration - ohne Zugangsdaten
    und ohne Haushaltsdaten."""
    data, filename = ha_package_service.build_package()
    return Response(
        content=data,
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )


@router.get("/dashboard", response_class=PlainTextResponse)
async def download_dashboard(
    ctx: HouseholdSession,
    role: HouseholdRoleDep,
    user: CurrentUser,
    prefix: Annotated[str, Query(max_length=31)] = "wosmeigeld",
    token_id: UUID | None = None,
    charts: Annotated[str, Query(pattern="^(builtin|apexcharts)$")] = "builtin",
) -> PlainTextResponse:
    """Dashboard-Vorlage passend zu den Konten, Budgets, Sparzielen und
    Schulden dieses Haushalts. Mit token_id nur die Bereiche dieses Zugangs."""
    session, household_id = ctx
    ha_package_service.validate_prefix(prefix)
    if token_id is not None:
        token = await ha_token_service.get_token(session, household_id, user.id, token_id)
        scopes = set(token.effective_scopes)
    else:
        scopes = set(
            ha_token_service.effective_scopes(sorted(ha_token_service.KNOWN_SCOPES), role=role)
        )
    categories = {
        category for category, scope in ha_token_service.CATEGORY_SCOPES.items() if scope in scopes
    }
    accounts: list[tuple[str, str]] = []
    budgets: list[tuple[str, str]] = []
    goals: list[tuple[str, str]] = []
    debts: list[tuple[str, str]] = []
    if "accounts" in categories:
        rows = await session.execute(
            text(
                "select id, name from accounts where household_id = :h and not is_closed "
                "order by name"
            ),
            {"h": str(household_id)},
        )
        accounts = [
            (f"konto_{ha_snapshot_service.short_id(row.id)}", str(row.name)) for row in rows
        ]
    if "budgets" in categories:
        from app.services.budget_service import get_budget_summary

        today = date.today()
        summary = await get_budget_summary(
            session, household_id, today.year, today.month, create_missing=False
        )
        budgets = [
            (f"budget_{ha_snapshot_service.short_id(cat.category_id)}", str(cat.category_name))
            for cat, _group in ha_snapshot_service._budget_rows(summary)
        ]
    if "savings" in categories:
        from app.api.v1.routes.goals import list_goals

        goals = [
            (f"sparziel_{ha_snapshot_service.short_id(goal.id)}", goal.name)
            for goal in await list_goals((session, household_id))
            if goal.status != "cancelled"
        ]
    if "wealth" in categories:
        from app.api.v1.routes.goals import list_assets_and_debts

        debts = [
            (f"schuld_{ha_snapshot_service.short_id(item.id)}", item.name)
            for item in await list_assets_and_debts((session, household_id))
            if item.type == "debt"
        ]
    content = ha_package_service.build_dashboard(
        prefix=prefix,
        categories=categories,
        accounts=accounts,
        budgets=budgets,
        goals=goals,
        debts=debts,
        thea="ha.thea" in scopes,
        write_expense="ha.write.expense" in scopes,
        write_note="ha.write.note" in scopes,
        charts=charts,
    )
    return PlainTextResponse(
        content,
        media_type="text/yaml; charset=utf-8",
        headers={
            "Content-Disposition": 'attachment; filename="wosmeigeld-dashboard.yaml"',
            "Cache-Control": "no-store",
        },
    )


# ================================================================ Bruecke


async def _status(session: AsyncSession, principal: HaPrincipal, *, today: date) -> HaStatus:
    return HaStatus(
        household_id=principal.household_id,
        household_label=principal.household_label,
        user_id=principal.user_id,
        user_label=principal.user_label,
        role=principal.role,
        token_id=principal.token_id,
        token_name=principal.token_name,
        currency=principal.currency,
        capabilities=sorted(principal.capabilities),
        ai_mode=await ha_snapshot_service.ai_mode(session, principal),
        change_cursor=await ha_snapshot_service.change_cursor(principal, today=today),
        server_version=app_version(),
        integration_version=ha_package_service.integration_version(),
    )


@router.get("/status", response_model=HaStatus)
async def get_status(principal: HaPrincipalDep) -> HaStatus:
    """Verbindungstest: wer, welcher Haushalt, welche Freigaben."""
    async with ha_session(principal) as session:
        return await _status(session, principal, today=date.today())


@router.get("/changes", response_model=HaChanges)
async def get_changes(
    principal: HaPrincipalDep,
    since: Annotated[str | None, Query(max_length=64)] = None,
) -> HaChanges:
    """Billige Frage "hat sich etwas geaendert?" - Home Assistant holt den
    vollen Stand nur, wenn ja."""
    cursor = await ha_snapshot_service.change_cursor(principal, today=date.today())
    return HaChanges(change_cursor=cursor, changed=cursor != since)


@router.get("/snapshot", response_model=HaSnapshot)
async def get_snapshot(
    principal: HaPrincipalDep,
    category: Annotated[list[HaCategory] | None, Query()] = None,
) -> HaSnapshot:
    """Sensorwerte und Hinweise der freigegebenen Bereiche. Nicht
    freigegebene Bereiche werden still weggelassen."""
    today = date.today()
    async with ha_session(principal, timeout_ms=30_000) as session:
        status_part = await _status(session, principal, today=today)
        sensors, notifications = await ha_snapshot_service.build_snapshot(
            session, principal, category, today=today
        )
    return HaSnapshot(
        **status_part.model_dump(),
        generated_at=datetime.now(UTC),
        sensors=sensors,
        notifications=notifications,
    )


@router.post("/expenses", response_model=HaExpenseCreated, status_code=status.HTTP_201_CREATED)
async def create_expense(
    payload: HaExpenseCreate, principal: HaPrincipalDep, response: Response
) -> HaExpenseCreated:
    """Ausgabe oder Einnahme ins Haushaltsbuch eintragen (keine Zahlung).
    Ohne Kategorie landet sie in der Review-Inbox."""
    principal.require("ha.write.expense")
    async with ha_session(principal, read_only=False) as session:
        result = await ha_action_service.create_expense(
            session, principal, payload, today=date.today()
        )
    if not result.created:
        response.status_code = status.HTTP_200_OK
    return result


@router.post("/notes", response_model=HaNoteCreated, status_code=status.HTTP_201_CREATED)
async def create_note(
    payload: HaNoteCreate, principal: HaPrincipalDep, response: Response
) -> HaNoteCreated:
    principal.require("ha.write.note")
    async with ha_session(principal, read_only=False) as session:
        result = await ha_action_service.create_note(session, principal, payload)
    if not result.created:
        response.status_code = status.HTTP_200_OK
    return result


@router.get("/options", response_model=HaOptions)
async def get_options(principal: HaPrincipalDep) -> HaOptions:
    """Konten und Kategorien fuer die Erfassung (Namen oder IDs)."""
    principal.require("ha.write.expense")
    async with ha_session(principal) as session:
        return await ha_action_service.options(session, principal)


@router.post("/thea/ask", response_model=HaTheaRun)
async def thea_ask(payload: HaTheaAsk, principal: HaPrincipalDep) -> HaTheaRun:
    """Frage an Thea. Mit wait_seconds wartet die Antwort bis zu 240 s,
    sonst sofort mit run_id (Ergebnis ueber /thea/runs/{run_id})."""
    return await ha_thea_service.ask(
        principal,
        payload.question,
        wait_seconds=payload.wait_seconds,
        request_id=payload.request_id,
    )


@router.post("/thea/report", response_model=HaTheaRun)
async def thea_report(payload: HaReportRequest, principal: HaPrincipalDep) -> HaTheaRun:
    """Finanzbericht: mit KI von Thea geschrieben oder ohne KI aus den Zahlen."""
    if payload.use_ai:
        principal.require("ha.thea")
    return await ha_thea_service.report(principal, payload)


@router.get("/thea/runs/{run_id}", response_model=HaTheaRun)
async def thea_run(run_id: UUID, principal: HaPrincipalDep) -> HaTheaRun:
    principal.require("ha.thea")
    return await ha_thea_service.run_state(principal, run_id)


@router.post("/login-link", response_model=HaLoginLink)
async def create_login_link(principal: HaPrincipalDep, response: Response) -> HaLoginLink:
    """Einmal-Code fuer das Seitenleisten-Panel: Home Assistant oeffnet damit
    <Browser-Adresse>/auth/v1/verify und meldet den Browser mit dem Konto der
    Person an - mit allen Rechten dieses Kontos. Nur mit der Freigabe
    ha.login, die keine Voreinstellung enthaelt."""
    principal.require("ha.login")
    link = await ha_login_service.create_login_link(principal)
    response.headers["Cache-Control"] = "no-store"
    return link
