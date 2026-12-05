"""Thea fuer Home Assistant: Fragen und Finanzberichte.

Eine Frage aus Home Assistant ist eine ganz normale Thea-Frage der Person
des Schluessels - derselbe Chat-Speicher, dieselbe Warteschlange, dieselben
nur lesenden Werkzeuge mit den RLS-Rechten der Person (docs/THEA.md). Sie
landet in einem Chat "Home Assistant · <Datum>" und ist damit in der
Web-App nachvollziehbar.

Zusaetzlich zur Haushaltseinstellung gilt: Ist der KI-Anbieter nicht im
Heimnetz, braucht der Schluessel die eigene Freigabe ha.thea.cloud. Home
Assistant fragt unbeaufsichtigt - eine Automation, die jeden Morgen einen
Bericht holt, soll Finanzdaten nicht still an einen Cloud-Anbieter schicken.

Ein Bericht ohne KI (use_ai=false) entsteht vollstaendig aus den Zahlen der
Fachdienste und verlaesst den Server nur Richtung Home Assistant.
"""

from __future__ import annotations

import asyncio
import calendar
import threading
import time
import uuid
from collections import deque
from datetime import date, datetime
from typing import Final
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import HTTPException, status

from app.auth.ha_token import HaPrincipal, ha_session
from app.schemas.home_assistant import HaReportRequest, HaTheaRun
from app.services import ha_snapshot_service as snapshot

THEA_REQUESTS_PER_HOUR: Final = 30
POLL_SECONDS: Final = 1.0
CHAT_PREFIX: Final = "Home Assistant"
_AI_ERRORS: Final = {
    "no_scope": (status.HTTP_403_FORBIDDEN, "insufficient_scope"),
    "disabled": (status.HTTP_409_CONFLICT, "ha_ai_disabled"),
    "not_configured": (status.HTTP_409_CONFLICT, "ha_ai_not_configured"),
    "unreachable": (status.HTTP_409_CONFLICT, "ha_ai_unreachable"),
    "cloud_consent_required": (status.HTTP_409_CONFLICT, "ha_ai_cloud_consent_required"),
}

_rate_lock = threading.Lock()
_rate_hits: dict[UUID, deque[float]] = {}


def _check_thea_rate(token_id: UUID) -> None:
    now = time.monotonic()
    with _rate_lock:
        hits = _rate_hits.setdefault(token_id, deque())
        while hits and now - hits[0] > 3600:
            hits.popleft()
        if len(hits) >= THEA_REQUESTS_PER_HOUR:
            raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="ha_ai_busy")
        hits.append(now)


def reset_thea_rate_limits() -> None:
    """Nur fuer Tests."""
    with _rate_lock:
        _rate_hits.clear()


async def _require_ai(principal: HaPrincipal) -> None:
    principal.require("ha.thea")
    async with ha_session(principal) as session:
        mode = await snapshot.ai_mode(session, principal)
    if mode != "ready":
        code = _AI_ERRORS.get(mode, (status.HTTP_409_CONFLICT, "ha_ai_unreachable"))
        raise HTTPException(status_code=code[0], detail=code[1])


def _chat_title(today: date) -> str:
    return f"{CHAT_PREFIX} · {today.strftime('%d.%m.%Y')}"


async def _chat_id(session: object, principal: HaPrincipal, today: date) -> UUID:
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import AsyncSession

    from app.assistant import service as assistant

    assert isinstance(session, AsyncSession)
    title = _chat_title(today)
    row = (
        await session.execute(
            text(
                "select id from assistant_chats "
                "where household_id = :h and created_by = :u and title = :title "
                "order by created_at desc limit 1"
            ),
            {"h": str(principal.household_id), "u": str(principal.user_id), "title": title},
        )
    ).first()
    if row is not None:
        return UUID(str(row.id))
    chat = await assistant.create_chat(session, principal.household_id, principal.user_id, title)
    return UUID(str(chat.id))


async def ask(
    principal: HaPrincipal,
    question: str,
    *,
    wait_seconds: int,
    request_id: str | None,
    today: date | None = None,
) -> HaTheaRun:
    await _require_ai(principal)
    _check_thea_rate(principal.token_id)
    from app.assistant import service as assistant

    day = today or date.today()
    async with ha_session(principal, read_only=False) as session:
        chat_id = await _chat_id(session, principal, day)
        try:
            outcome = await assistant.send_message(
                session,
                principal.household_id,
                principal.user_id,
                chat_id,
                content=question,
                request_id=request_id or f"ha-{uuid.uuid4()}",
                reasoning_override=None,
                override_given=False,
            )
        except assistant.AssistantError as exc:
            if exc.code == "ai_disabled":
                raise HTTPException(status_code=409, detail="ha_ai_disabled") from exc
            raise HTTPException(status_code=exc.status_code, detail=exc.code) from exc
    run_id = UUID(str(outcome.body["run_id"]))
    if outcome.wake:
        # Erst nach dem Commit wecken, sonst findet der Worker die Aufgabe nicht.
        from app.api.v1.routes.assistant import _wake

        await _wake(principal.household_id)
    return await wait_for_run(principal, run_id, wait_seconds=wait_seconds)


async def run_state(principal: HaPrincipal, run_id: UUID) -> HaTheaRun:
    from app.assistant import store

    async with ha_session(principal) as session:
        run = await store.load_run_row(
            session, run_id, household_id=principal.household_id, user_id=principal.user_id
        )
        if run is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="ha_run_not_found")
        # Nur Laeufe aus den Home-Assistant-Chats - Chats aus der Web-App
        # bleiben auch mit bekannter Lauf-ID unsichtbar.
        chat = await store.load_chat_row(
            session,
            UUID(str(run.chat_id)),
            household_id=principal.household_id,
            user_id=principal.user_id,
        )
        if chat is None or not str(chat.title or "").startswith(f"{CHAT_PREFIX} · "):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="ha_run_not_found")
        message = await store.message_row(
            session, UUID(str(run.message_id)), principal.household_id
        )
    state = (
        str(message.status)
        if message.status in ("done", "failed", "cancelled")
        else str(run.status)
    )
    text_value = str(message.content or "").strip() or None
    return HaTheaRun(
        run_id=run_id,
        chat_id=UUID(str(run.chat_id)),
        status=state,  # type: ignore[arg-type]
        text=text_value if state in ("done", "cancelled") else None,
        path=f"/assistent?chat={run.chat_id}",
        error=(message.error_code or "failed") if state == "failed" else None,
    )


async def wait_for_run(principal: HaPrincipal, run_id: UUID, *, wait_seconds: int) -> HaTheaRun:
    deadline = time.monotonic() + max(0, wait_seconds)
    while True:
        state = await run_state(principal, run_id)
        if state.status in ("done", "failed", "cancelled") or time.monotonic() >= deadline:
            return state
        await asyncio.sleep(POLL_SECONDS)


# ---------------------------------------------------------------- Berichte


def _period(request: HaReportRequest, today: date) -> tuple[date, date, str, int]:
    """(von, bis, Bezeichnung, Monate) des Berichtszeitraums."""
    if request.month:
        year, month = (int(part) for part in request.month.split("-"))
    else:
        year, month = today.year, today.month
        if request.period == "previous_month":
            year, month = (year - 1, 12) if month == 1 else (year, month - 1)
    if request.period in ("month", "previous_month"):
        start = date(year, month, 1)
        end = date(year, month, calendar.monthrange(year, month)[1])
        return start, end, start.strftime("%m/%Y"), 1
    if request.period == "quarter":
        first_month = month - 2
        first_year = year
        if first_month < 1:
            first_month += 12
            first_year -= 1
        start = date(first_year, first_month, 1)
        end = date(year, month, calendar.monthrange(year, month)[1])
        return start, end, f"{start.strftime('%m/%Y')} bis {end.strftime('%m/%Y')}", 3
    start = date(year, 1, 1)
    end = date(year, month, calendar.monthrange(year, month)[1])
    return start, end, f"{year} (Januar bis {end.strftime('%m/%Y')})", month


def _ai_prompt(label: str) -> str:
    return (
        f"Erstelle einen umfassenden, gut lesbaren Finanzbericht für den Zeitraum {label}. "
        "Nutze deine Werkzeuge für echte Zahlen und gliedere so: 1. Überblick in drei Sätzen; "
        "2. Einnahmen und Ausgaben (mit den größten Ausgabenkategorien); 3. Budgets "
        "(Überschreitungen und Restbeträge); 4. Fixkosten, Verträge und Abonnements; "
        "5. anstehende Zahlungen der nächsten 30 Tage; 6. Sparziele und Rücklagen; "
        "7. Vermögen und Schulden; 8. Liquiditätsprognose und Warnungen; 9. drei konkrete, "
        "umsetzbare Empfehlungen. Beträge in Euro mit deutschem Zahlenformat. "
        "Der Bericht wird in Home Assistant angezeigt oder vorgelesen: keine Tabellen, "
        "kurze Absätze, Überschriften mit ##."
    )


async def report(
    principal: HaPrincipal, request: HaReportRequest, *, today: date | None = None
) -> HaTheaRun:
    day = today or date.today()
    start, end, label, months = _period(request, day)
    if end < start or start > day:
        raise HTTPException(status_code=422, detail="ha_invalid_period")
    if request.use_ai:
        return await ask(
            principal,
            _ai_prompt(label),
            wait_seconds=request.wait_seconds,
            request_id=None,
            today=day,
        )
    async with ha_session(principal) as session:
        markdown = await _numbers_report(session, principal, start, end, label, months, day)
    return HaTheaRun(
        run_id=None, chat_id=None, status="done", text=markdown, path="/berichte", error=None
    )


def _euro(minor: int | None) -> str:
    if minor is None:
        return "–"
    return snapshot._euro(int(minor))


async def _numbers_report(
    session: object,
    principal: HaPrincipal,
    start: date,
    end: date,
    label: str,
    months: int,
    today: date,
) -> str:
    """Bericht nur aus Zahlen; jeder Abschnitt nur mit seiner Freigabe."""
    from sqlalchemy.ext.asyncio import AsyncSession

    assert isinstance(session, AsyncSession)
    hh = principal.household_id
    lines: list[str] = [f"# Finanzbericht {label}", ""]
    stamp = datetime.now(ZoneInfo("Europe/Berlin")).strftime("%d.%m.%Y %H:%M")
    lines.append(f"Haushalt {principal.household_label} · erstellt am {stamp}")
    lines.append("")

    if principal.has("ha.cashflow"):
        from app.api.v1.routes.reports import _compute_cashflow_months

        rows = await _compute_cashflow_months(session, hh, end.year, end.month, months)
        income = sum(row.income_minor for row in rows)
        expense = sum(row.expense_minor for row in rows)
        rate = round((income - expense) / income * 100, 1) if income > 0 else None
        lines += [
            "## Einnahmen und Ausgaben",
            f"- Einnahmen: {_euro(income)}",
            f"- Ausgaben: {_euro(expense)}",
            f"- Überschuss: {_euro(income - expense)}"
            + (f" (Sparquote {str(rate).replace('.', ',')} %)" if rate is not None else ""),
        ]
        if months > 1:
            for row in rows:
                lines.append(
                    f"  - {row.month:02d}/{row.year}: +{_euro(row.income_minor)} / "
                    f"-{_euro(row.expense_minor)}"
                )
        lines.append("")

    if principal.has("ha.budgets") and months == 1:
        from app.services.budget_service import get_budget_summary

        summary = await get_budget_summary(session, hh, end.year, end.month, create_missing=False)
        over = [
            category
            for group in summary.groups
            for category in group.categories
            if category.default_type != "income" and category.remaining_minor < 0
        ]
        lines += [
            "## Budgets",
            f"- Geplant: {_euro(summary.total_planned_minor)}, "
            f"ausgegeben: {_euro(summary.total_spent_minor)}, "
            f"verfügbar: {_euro(summary.total_remaining_minor)}",
        ]
        if over:
            lines.append("- Überschritten:")
            lines += [
                f"  - {category.category_name}: {_euro(-category.remaining_minor)} drüber"
                for category in sorted(over, key=lambda item: item.remaining_minor)[:10]
            ]
        else:
            lines.append("- Kein Budget überschritten.")
        lines.append("")

    if principal.has("ha.contracts"):
        from app.services import contract_service

        contracts = await contract_service.build_summary(session, hh, today=today, upcoming_days=30)
        lines += [
            "## Fixkosten und Verträge",
            f"- Fixkosten pro Monat: {_euro(contracts.monthly_expense_minor)} "
            f"({_euro(contracts.yearly_expense_minor)} im Jahr)",
            f"- Feste Einnahmen pro Monat: {_euro(contracts.monthly_income_minor)}",
            f"- Aktive Verträge: {contracts.active_count}",
        ]
        if contracts.term_deadlines:
            lines.append("- Kündigungsfristen bald:")
            lines += [
                f"  - {item.name}: bis {item.deadline_on.strftime('%d.%m.%Y')}"
                for item in contracts.term_deadlines[:5]
            ]
        lines.append("")

    if principal.has("ha.payments"):
        from app.services import household_forecast_service

        groups = await household_forecast_service.build_upcoming(session, hh, as_of=today, days=30)
        outgoing = [
            (group.on, flow) for group in groups for flow in group.flows if flow.amount_minor < 0
        ]
        lines.append("## Anstehende Zahlungen (30 Tage)")
        if outgoing:
            lines.append(f"- Summe: {_euro(sum(-flow.amount_minor for _, flow in outgoing))}")
            lines += [
                f"  - {day.strftime('%d.%m.')} {flow.label}: {_euro(-flow.amount_minor)}"
                for day, flow in outgoing[:10]
            ]
        else:
            lines.append("- Keine Zahlungen geplant.")
        lines.append("")

    if principal.has("ha.savings"):
        from app.api.v1.routes.goals import list_goals

        goals = [goal for goal in await list_goals((session, hh)) if goal.status != "cancelled"]
        lines.append("## Sparziele")
        if goals:
            for goal in goals[:10]:
                percent = (
                    round(max(goal.current_amount_minor, 0) / goal.target_amount_minor * 100)
                    if goal.target_amount_minor
                    else 0
                )
                lines.append(
                    f"- {goal.name}: {_euro(goal.current_amount_minor)} von "
                    f"{_euro(goal.target_amount_minor)} ({percent} %)"
                )
        else:
            lines.append("- Keine Sparziele angelegt.")
        lines.append("")

    if principal.has("ha.wealth"):
        from app.services.goal_service import fetch_net_worth_report

        worth = await fetch_net_worth_report(session, hh)
        lines += [
            "## Vermögen und Schulden",
            f"- Vermögen: {_euro(worth.total_assets_minor)}",
            f"- Schulden: {_euro(worth.total_debts_minor)}",
            f"- Nettovermögen: {_euro(worth.net_worth_minor)}",
            "",
        ]

    if principal.has("ha.forecast"):
        from app.services import household_forecast_service

        forecast = await household_forecast_service.build_forecast(
            session, hh, as_of=today, granularity="month"
        )
        metrics = forecast.metrics
        lines += [
            "## Prognose",
            f"- Kontostand in 3 Monaten: {_euro(metrics.balance_in_3_months_minor)}",
            f"- Kontostand in 12 Monaten: {_euro(metrics.balance_in_12_months_minor)}",
            f"- Tiefster Stand: {_euro(metrics.lowest_balance_minor)} am "
            f"{metrics.lowest_balance_on.strftime('%d.%m.%Y')}",
        ]
        if metrics.first_negative_on:
            lines.append(f"- Achtung: im Minus ab {metrics.first_negative_on.strftime('%d.%m.%Y')}")
        lines.append("")

    if principal.has("ha.cashflow"):
        from app.services.insights_service import build_report

        insights = await build_report(
            session, hh, months=max(3, months), anchor_year=end.year, anchor_month=end.month
        )
        if insights.insights:
            lines.append("## Hinweise")
            lines += [f"- {item.title}: {item.detail}" for item in insights.insights[:5]]
            lines.append("")

    if len(lines) <= 4:
        lines.append(
            "Für diesen Zugang sind keine Finanzbereiche freigegeben. "
            "Freigaben lassen sich in wosmeigeld unter Einstellungen › Home Assistant ändern."
        )
    return "\n".join(lines).strip() + "\n"
