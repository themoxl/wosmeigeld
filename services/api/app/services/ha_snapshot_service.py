"""Lesemodell der Home-Assistant-Bruecke: Sensoren, Hinweise, Aenderungszaehler.

Keine eigene Finanzlogik: jede Zahl kommt aus dem Dienst, der sie auch fuer
die Web-App rechnet (Budget, Vorschau, Vertraege, Sparziele, Vermoegen).
Hier wird nur ausgewaehlt, in Euro umgerechnet und in eine flache,
HA-taugliche Form gebracht. Alles laeuft in einer READ-ONLY-Sitzung mit den
RLS-Rechten der Person des Schluessels (app/auth/ha_token.py).

Datensparsamkeit: Je Kategorie nur, was die Freigabe abdeckt; Listen in
Attributen hoechstens 15 Eintraege; keine Buchungslisten, keine IBANs,
keine Dokumentinhalte.
"""

from __future__ import annotations

import hashlib
import logging
import unicodedata
from collections.abc import Iterable
from datetime import UTC, date, datetime, time, timedelta
from typing import Any, Final
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.ha_token import HaPrincipal
from app.core.db import get_session_factory
from app.schemas.forecast import ForecastResponse
from app.schemas.home_assistant import HaAiMode, HaCategory, HaNotification, HaSensor
from app.services.ha_token_service import CATEGORY_SCOPES
from app.services.household_document_queries import GENERAL_ONLY

logger = logging.getLogger(__name__)

MAX_LIST: Final = 15
PAYMENT_DUE_DAYS: Final = 3
BUDGET_WARNING_PERCENT: Final = 90.0
CONTRACT_NOTICE_DAYS: Final = 60
CATEGORY_ORDER: Final[tuple[HaCategory, ...]] = (
    "accounts",
    "cashflow",
    "budgets",
    "contracts",
    "payments",
    "savings",
    "wealth",
    "forecast",
    "notifications",
    "notes",
)

# Tabellen je Bereich, deren Aenderung den Datenstand fuer Home Assistant
# veraendert. count(*) + sum(xmin) erkennt Einfuegen, Aendern (neue
# Zeilenversion = neues xmin) und Loeschen, ohne Trigger an bestehenden
# Tabellen. Nicht jede Tabelle hat updated_at - xmin hat jede.
# Nur die Tabellen freigegebener Bereiche zaehlen: ein Zugang ohne Buchungen
# soll auch nicht erfahren, WANN gebucht wurde.
CATEGORY_TABLES: Final[dict[str, tuple[str, ...]]] = {
    "accounts": ("accounts", "transactions", "transaction_splits"),
    "cashflow": ("transactions", "transaction_splits", "categories"),
    "budgets": (
        "budgets",
        "budget_allocations",
        "categories",
        "transactions",
        "transaction_splits",
    ),
    "contracts": ("contracts", "contract_occurrences", "contract_events"),
    "payments": ("contracts", "contract_occurrences", "transactions", "open_payments"),
    "savings": ("savings_goals", "reserve_pots", "reserve_movements", "transaction_splits"),
    "wealth": ("assets_and_debts", "asset_valuations", "debt_plans", "accounts", "transactions"),
    "forecast": (
        "accounts",
        "transactions",
        "contracts",
        "contract_occurrences",
        "forecast_settings",
        "budgets",
        "budget_allocations",
        "reserve_pots",
        "reserve_movements",
    ),
    "notifications": (
        "transactions",
        "transaction_splits",
        "contract_events",
        "household_document_reminders",
    ),
    "notes": ("household_notes",),
}
CHANGE_TABLES: Final = tuple(
    dict.fromkeys(table for tables in CATEGORY_TABLES.values() for table in tables)
)
# Zusatzbedingung je Tabelle im Aenderungszaehler (Alias t). Der Zaehler laeuft
# ohne RLS; Fristen von Gesundheitsbelegen und offenen Vorschlaegen duerfen
# Home Assistant nicht einmal verraten, WANN sie sich aendern.
_CHANGE_FILTERS: Final[dict[str, str]] = {
    "household_document_reminders": (
        " and exists (select 1 from household_documents d where d.id = t.document_id "
        f"and d.household_id = t.household_id and {GENERAL_ONLY})"
    ),
}

_CONTRACT_NOTICE_TEXT: Final = {
    "price_change": "Preisänderung",
    "payment_missing": "Zahlung ausgeblieben",
    "term_ending": "Kündigungsfrist endet bald",
}
_FORECAST_WARNING_TEXT: Final = {
    "below_zero": "Die Vorschau rutscht ins Minus.",
    "below_buffer": "Die Vorschau fällt unter den Sicherheitspuffer.",
    "stale_account_data": "Kontodaten sind veraltet.",
    "no_income_sources": "Keine Einnahmequellen erfasst.",
    "income_below_booked": "Geplante Einnahmen liegen unter den gebuchten.",
}
_CONTRACT_TYPE_LABEL: Final = {"subscription": "Abonnement"}


# ---------------------------------------------------------------- Helfer


def money(minor: int | None) -> float | None:
    if minor is None:
        return None
    return round(int(minor) / 100, 2)


_DISPLAY_SWAP: Final = str.maketrans({"[": "(", "]": ")", "<": "‹", ">": "›", "|": "/", "`": "'"})


def display_text(value: str, limit: int = 200) -> str:
    """Namen und Texte, die in Home Assistant angezeigt werden (Sensorname,
    Attribute, Hinweise, Markdown-Karten des Dashboards): ohne Steuerzeichen
    und Zeilenumbrueche, ohne die Zeichen, mit denen Markdown Links, Bilder
    oder HTML baut. Ein Haushaltsmitglied soll in fremde Dashboards keine
    Bilder oder Links einschleusen koennen - auch nicht ueber importierte
    Empfaengernamen."""
    cleaned = "".join(" " if unicodedata.category(ch)[0] == "C" else ch for ch in value).translate(
        _DISPLAY_SWAP
    )
    return " ".join(cleaned.split())[:limit]


def _clean(value: Any) -> Any:
    if isinstance(value, str):
        return display_text(value)
    if isinstance(value, list):
        return [_clean(item) for item in value]
    if isinstance(value, dict):
        return {key: _clean(item) for key, item in value.items()}
    return value


def short_id(value: UUID | str) -> str:
    return UUID(str(value)).hex[:8]


def _iso(value: date | None) -> str | None:
    return value.isoformat() if value is not None else None


def _month_key(year: int, month: int) -> str:
    return f"{year:04d}-{month:02d}"


def _previous_month(year: int, month: int) -> tuple[int, int]:
    return (year - 1, 12) if month == 1 else (year, month - 1)


def _percent(part: int, whole: int) -> float | None:
    if whole <= 0:
        return None
    return round(part / whole * 100, 1)


def _sensor(
    key: str,
    object_id: str,
    translation_key: str,
    name: str,
    category: HaCategory,
    kind: str,
    value: Any,
    *,
    unit: str | None = None,
    icon: str | None = None,
    path: str | None = None,
    placeholder: str | None = None,
    attributes: dict[str, Any] | None = None,
    currency: str = "EUR",
) -> HaSensor:
    if kind == "money":
        unit = currency
    elif kind == "percent":
        unit = "%"
    return HaSensor(
        key=key,
        object_id=object_id,
        translation_key=translation_key,
        name=display_text(name, 120),
        placeholder=display_text(placeholder, 80) if placeholder is not None else None,
        category=category,
        kind=kind,  # type: ignore[arg-type]
        value=value,
        unit=unit,
        icon=icon,
        path=path,
        attributes=_clean(attributes or {}),
    )


def _at(day: date | None) -> datetime | None:
    # Ein Datum als Zeitpunkt (Mitternacht UTC) fuer das "at"-Feld der Hinweise.
    return datetime.combine(day, time.min, tzinfo=UTC) if day is not None else None


def requested_categories(
    principal: HaPrincipal, categories: Iterable[str] | None
) -> list[HaCategory]:
    wanted = set(categories) if categories is not None else None
    return [
        category
        for category in CATEGORY_ORDER
        if principal.has(CATEGORY_SCOPES[category]) and (wanted is None or category in wanted)
    ]


# ---------------------------------------------------------------- Aenderungszaehler


def change_tables(principal: HaPrincipal) -> tuple[str, ...]:
    granted = [
        table
        for category in CATEGORY_ORDER
        if principal.has(CATEGORY_SCOPES[category])
        for table in CATEGORY_TABLES[category]
    ]
    return tuple(dict.fromkeys(granted))


async def change_cursor(principal: HaPrincipal, *, today: date) -> str:
    """Fingerabdruck des Datenstands der freigegebenen Bereiche.

    Laeuft bewusst als Login-Rolle in einer eigenen READ-ONLY-Transaktion:
    RLS wuerde je Zeile is_household_member() aufrufen (SECURITY DEFINER),
    und das alle 30 Sekunden. Herausgegeben wird nur ein Hash - kein Inhalt,
    keine Anzahl -, gefiltert auf den Haushalt des bereits gepruften
    Schluessels. Das Datum gehoert dazu, weil "faellig in 3 Tagen" sich ueber
    Nacht aendert, ohne dass jemand etwas speichert."""
    tables = change_tables(principal)
    digest = "-"
    if tables:
        parts = [
            f"select {index} as ord, '{table}:' || count(*) || ':' || "
            f"coalesce(sum(xmin::text::bigint), 0) as part "
            f"from {table} t where t.household_id = :household_id"
            f"{_CHANGE_FILTERS.get(table, '')}"
            for index, table in enumerate(tables)
        ]
        sql = (
            "select md5(string_agg(part, '|' order by ord)) from ("
            + " union all ".join(parts)
            + ") fingerprint"
        )
        session_factory = get_session_factory()
        async with session_factory() as session, session.begin():
            await session.execute(text("SET TRANSACTION READ ONLY"))
            await session.execute(text("select set_config('statement_timeout', '5000', true)"))
            digest = (
                await session.execute(text(sql), {"household_id": str(principal.household_id)})
            ).scalar_one()
    return hashlib.sha256(f"{digest}|{today.isoformat()}".encode()).hexdigest()[:32]


# ---------------------------------------------------------------- KI-Status


async def ai_mode(session: AsyncSession, principal: HaPrincipal) -> HaAiMode:
    if not principal.has("ha.thea"):
        return "no_scope"
    from app.llm import availability
    from app.llm.settings import SettingsRowMissingError
    from app.services import ai_settings_service

    try:
        resolved = await ai_settings_service.resolve(session, principal.household_id)
    except SettingsRowMissingError:
        return "not_configured"
    result = await availability.check(resolved, household_id=principal.household_id)
    if result.state != "ready":
        return result.state
    if not result.local and not principal.has("ha.thea.cloud"):
        return "cloud_consent_required"
    return "ready"


# ---------------------------------------------------------------- Bausteine


class _Context:
    """Teure Ergebnisse, die mehrere Kategorien brauchen, nur einmal rechnen."""

    def __init__(self, session: AsyncSession, principal: HaPrincipal, today: date) -> None:
        self.session = session
        self.principal = principal
        self.household_id = principal.household_id
        self.today = today
        self.currency = principal.currency
        self._forecast: ForecastResponse | None = None
        self._budget: Any = None
        self._upcoming: Any = None

    async def forecast(self) -> ForecastResponse:
        if self._forecast is None:
            from app.services import household_forecast_service

            self._forecast = await household_forecast_service.build_forecast(
                self.session, self.household_id, as_of=self.today, granularity="month"
            )
        return self._forecast

    async def budget(self) -> Any:
        if self._budget is None:
            from app.services.budget_service import get_budget_summary

            # create_missing=False: lesen, nie anlegen (READ-ONLY-Sitzung).
            self._budget = await get_budget_summary(
                self.session,
                self.household_id,
                self.today.year,
                self.today.month,
                create_missing=False,
            )
        return self._budget

    async def upcoming(self) -> Any:
        if self._upcoming is None:
            from app.services import household_forecast_service

            self._upcoming = await household_forecast_service.build_upcoming(
                self.session, self.household_id, as_of=self.today, days=30
            )
        return self._upcoming


async def _accounts(ctx: _Context) -> list[HaSensor]:
    forecast = await ctx.forecast()
    accounts = list(forecast.opening_accounts)
    total = sum(item.balance_minor for item in accounts)
    sensors = [
        _sensor(
            "liquidity",
            "liquiditaet",
            "liquidity",
            "Liquidität",
            "accounts",
            "money",
            money(forecast.opening_liquidity_minor),
            icon="mdi:cash-multiple",
            path="/konten",
            currency=ctx.currency,
            attributes={
                "accounts_included": sum(1 for item in accounts if item.included),
                "bound_reserve": money(forecast.bound_reserve_minor),
            },
        ),
        _sensor(
            "balance_total",
            "kontostand_gesamt",
            "balance_total",
            "Kontostand gesamt",
            "accounts",
            "money",
            money(total),
            icon="mdi:bank",
            path="/konten",
            currency=ctx.currency,
            attributes={"accounts": len(accounts)},
        ),
    ]
    for item in accounts:
        sensors.append(
            _sensor(
                f"account_balance:{item.account_id}",
                f"konto_{short_id(item.account_id)}",
                "account_balance",
                f"Kontostand {item.name}",
                "accounts",
                "money",
                money(item.balance_minor),
                icon="mdi:bank-outline",
                path="/konten",
                placeholder=item.name,
                currency=ctx.currency,
                attributes={
                    "account_type": item.account_type,
                    "included_in_liquidity": item.included,
                    "last_booking_on": _iso(item.last_booking_on),
                },
            )
        )
    return sensors


async def _cashflow(ctx: _Context) -> list[HaSensor]:
    from app.api.v1.routes.reports import _compute_cashflow_months

    summary = await ctx.budget()
    months = await _compute_cashflow_months(
        ctx.session, ctx.household_id, ctx.today.year, ctx.today.month, 6
    )
    prev_year, prev_month = _previous_month(ctx.today.year, ctx.today.month)
    previous = next(
        (row for row in months if row.year == prev_year and row.month == prev_month), None
    )
    top: list[dict[str, Any]] = []
    for group in summary.groups:
        for category in group.categories:
            if category.spent_minor > 0:
                top.append(
                    {
                        "name": category.category_name,
                        "amount": money(category.spent_minor),
                        "percent": _percent(category.spent_minor, summary.total_spent_minor),
                    }
                )
    top.sort(key=lambda item: item["amount"] or 0, reverse=True)
    series = [
        {
            "month": _month_key(row.year, row.month),
            "income": money(row.income_minor),
            "expenses": money(row.expense_minor),
            "net": money(row.net_minor),
        }
        for row in months
    ]
    net = summary.total_income_minor - summary.total_spent_minor
    month = _month_key(ctx.today.year, ctx.today.month)
    return [
        _sensor(
            "income_month",
            "einnahmen_monat",
            "income_month",
            "Einnahmen diesen Monat",
            "cashflow",
            "money",
            money(summary.total_income_minor),
            icon="mdi:cash-plus",
            path="/berichte",
            currency=ctx.currency,
            attributes={"month": month},
        ),
        _sensor(
            "expenses_month",
            "ausgaben_monat",
            "expenses_month",
            "Ausgaben diesen Monat",
            "cashflow",
            "money",
            money(summary.total_spent_minor),
            icon="mdi:cash-minus",
            path="/berichte",
            currency=ctx.currency,
            attributes={"month": month, "top_categories": top[:5], "months": series},
        ),
        _sensor(
            "net_month",
            "ueberschuss_monat",
            "net_month",
            "Überschuss diesen Monat",
            "cashflow",
            "money",
            money(net),
            icon="mdi:scale-balance",
            path="/berichte",
            currency=ctx.currency,
            attributes={"month": month},
        ),
        _sensor(
            "savings_rate_month",
            "sparquote_monat",
            "savings_rate_month",
            "Sparquote diesen Monat",
            "cashflow",
            "percent",
            summary.savings_rate_percent,
            icon="mdi:piggy-bank-outline",
            path="/berichte",
        ),
        _sensor(
            "income_last_month",
            "einnahmen_vormonat",
            "income_last_month",
            "Einnahmen Vormonat",
            "cashflow",
            "money",
            money(previous.income_minor) if previous else 0.0,
            icon="mdi:cash-plus",
            path="/berichte",
            currency=ctx.currency,
            attributes={"month": _month_key(prev_year, prev_month)},
        ),
        _sensor(
            "expenses_last_month",
            "ausgaben_vormonat",
            "expenses_last_month",
            "Ausgaben Vormonat",
            "cashflow",
            "money",
            money(previous.expense_minor) if previous else 0.0,
            icon="mdi:cash-minus",
            path="/berichte",
            currency=ctx.currency,
            attributes={"month": _month_key(prev_year, prev_month)},
        ),
    ]


def _budget_rows(summary: Any) -> list[tuple[Any, str]]:
    rows: list[tuple[Any, str]] = []
    for group in summary.groups:
        for category in group.categories:
            # Einnahmekategorien tragen einen Plan, sind aber kein Budgettopf.
            if category.default_type == "income":
                continue
            if category.planned_minor > 0 or category.rollover_minor != 0:
                rows.append((category, group.group_name))
    return rows


async def _budgets(ctx: _Context) -> tuple[list[HaSensor], list[HaNotification]]:
    summary = await ctx.budget()
    month = _month_key(ctx.today.year, ctx.today.month)
    rows = _budget_rows(summary)
    exceeded = [(cat, group) for cat, group in rows if cat.remaining_minor < 0]
    exceeded.sort(key=lambda item: item[0].remaining_minor)
    sensors = [
        _sensor(
            "budget_planned",
            "budget_geplant",
            "budget_planned",
            "Budget geplant",
            "budgets",
            "money",
            money(summary.total_planned_minor),
            icon="mdi:clipboard-text-outline",
            path="/budget",
            currency=ctx.currency,
            attributes={"month": month},
        ),
        _sensor(
            "budget_spent",
            "budget_ausgegeben",
            "budget_spent",
            "Budget ausgegeben",
            "budgets",
            "money",
            money(summary.total_spent_minor),
            icon="mdi:cart-outline",
            path="/budget",
            currency=ctx.currency,
            attributes={"month": month},
        ),
        _sensor(
            "budget_remaining",
            "budget_verfuegbar",
            "budget_remaining",
            "Budget verfügbar",
            "budgets",
            "money",
            money(summary.total_remaining_minor),
            icon="mdi:wallet-outline",
            path="/budget",
            currency=ctx.currency,
            attributes={
                "month": month,
                "rollover": money(summary.total_rollover_minor),
                "uncategorized_spent": money(summary.uncategorized_spent_minor),
            },
        ),
        _sensor(
            "budgets_exceeded",
            "budgets_ueberschritten",
            "budgets_exceeded",
            "Budgets überschritten",
            "budgets",
            "count",
            len(exceeded),
            icon="mdi:alert-circle-outline",
            path="/budget",
            attributes={
                "categories": [
                    {"name": cat.category_name, "over": money(-cat.remaining_minor)}
                    for cat, _group in exceeded[:MAX_LIST]
                ]
            },
        ),
        _sensor(
            "budget_exceeded_any",
            "budget_ueberschritten",
            "budget_exceeded_any",
            "Budget überschritten",
            "budgets",
            "flag",
            bool(exceeded),
            icon="mdi:alert",
            path="/budget",
        ),
    ]
    notifications: list[HaNotification] = []
    for category, group in rows:
        sensors.append(
            _sensor(
                f"budget_category:{category.category_id}",
                f"budget_{short_id(category.category_id)}",
                "budget_category",
                f"Budget {category.category_name}",
                "budgets",
                "money",
                money(category.remaining_minor),
                icon="mdi:chart-donut",
                path="/budget",
                placeholder=category.category_name,
                currency=ctx.currency,
                attributes={
                    "group": group,
                    "planned": money(category.planned_minor),
                    "rollover": money(category.rollover_minor),
                    "spent": money(category.spent_minor),
                    "percent_used": category.percent_used,
                    "exceeded": category.remaining_minor < 0,
                    "month": month,
                },
            )
        )
        if category.remaining_minor < 0:
            notifications.append(
                HaNotification(
                    id=f"budget_exceeded:{category.category_id}:{month}",
                    kind="budget_exceeded",
                    severity="warning",
                    title=f"Budget überschritten: {category.category_name}",
                    message=(
                        f"{category.category_name} liegt {_euro(-category.remaining_minor)} "
                        "über dem Budget."
                    ),
                    amount=money(-category.remaining_minor),
                    path="/budget",
                )
            )
        elif (
            category.planned_minor > 0
            and category.percent_used is not None
            and category.percent_used >= BUDGET_WARNING_PERCENT
        ):
            notifications.append(
                HaNotification(
                    id=f"budget_warning:{category.category_id}:{month}",
                    kind="budget_warning",
                    severity="info",
                    title=f"Budget fast aufgebraucht: {category.category_name}",
                    message=(
                        f"Von {category.category_name} sind noch "
                        f"{_euro(category.remaining_minor)} übrig."
                    ),
                    amount=money(category.remaining_minor),
                    path="/budget",
                )
            )
    return sensors, notifications


def _euro(minor: int) -> str:
    value = f"{abs(minor) / 100:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
    return f"{'-' if minor < 0 else ''}{value} €"


async def _contracts(ctx: _Context) -> tuple[list[HaSensor], list[HaNotification]]:
    from app.services import contract_service

    summary = await contract_service.build_summary(
        ctx.session, ctx.household_id, today=ctx.today, upcoming_days=30
    )
    budget = await ctx.budget()
    subscriptions = next(
        (item for item in summary.by_type if item.contract_type == "subscription"), None
    )
    ending = sorted(summary.ending_soon, key=lambda item: item.ends_on)
    sensors = [
        _sensor(
            "fixed_costs_monthly",
            "fixkosten_monat",
            "fixed_costs_monthly",
            "Fixkosten pro Monat",
            "contracts",
            "money",
            money(summary.monthly_expense_minor),
            icon="mdi:file-document-multiple-outline",
            path="/fixkosten",
            currency=ctx.currency,
            attributes={
                "yearly": money(summary.yearly_expense_minor),
                "by_type": [
                    {
                        "type": item.contract_type,
                        "count": item.count,
                        "monthly": money(item.monthly_minor),
                    }
                    for item in sorted(summary.by_type, key=lambda row: -row.monthly_minor)
                ][:MAX_LIST],
                "largest": [
                    {"name": item.name, "yearly": money(getattr(item, "yearly_minor", 0))}
                    for item in summary.yearly_by_contract[:5]
                ],
            },
        ),
        _sensor(
            "fixed_income_monthly",
            "feste_einnahmen_monat",
            "fixed_income_monthly",
            "Feste Einnahmen pro Monat",
            "contracts",
            "money",
            money(summary.monthly_income_minor),
            icon="mdi:cash-sync",
            path="/fixkosten",
            currency=ctx.currency,
        ),
        _sensor(
            "fixed_costs_ratio",
            "fixkostenquote",
            "fixed_costs_ratio",
            "Fixkostenquote",
            "contracts",
            "percent",
            budget.fixed_costs_ratio_percent,
            icon="mdi:percent-outline",
            path="/fixkosten",
        ),
        _sensor(
            "subscriptions_monthly",
            "abos_monat",
            "subscriptions_monthly",
            "Abos pro Monat",
            "contracts",
            "money",
            money(subscriptions.monthly_minor if subscriptions else 0),
            icon="mdi:repeat",
            path="/fixkosten",
            currency=ctx.currency,
        ),
        _sensor(
            "subscriptions_count",
            "abos_anzahl",
            "subscriptions_count",
            "Abos",
            "contracts",
            "count",
            subscriptions.count if subscriptions else 0,
            icon="mdi:repeat",
            path="/fixkosten",
        ),
        _sensor(
            "contracts_active",
            "vertraege_aktiv",
            "contracts_active",
            "Aktive Verträge",
            "contracts",
            "count",
            summary.active_count,
            icon="mdi:file-sign",
            path="/fixkosten",
            attributes={"paused": summary.paused_count, "cancelled": summary.cancelled_count},
        ),
        _sensor(
            "contracts_ending_soon",
            "vertraege_enden_bald",
            "contracts_ending_soon",
            "Verträge enden bald",
            "contracts",
            "count",
            len(ending) + len(summary.term_deadlines),
            icon="mdi:calendar-end",
            path="/fixkosten",
            attributes={
                "ending": [
                    {"name": item.name, "ends_on": _iso(item.ends_on)} for item in ending[:MAX_LIST]
                ],
                "notice_deadlines": [
                    {
                        "name": item.name,
                        "deadline_on": _iso(item.deadline_on),
                        "days_left": item.days_left,
                    }
                    for item in summary.term_deadlines[:MAX_LIST]
                ],
            },
        ),
    ]
    notifications: list[HaNotification] = []
    rows = await ctx.session.execute(
        text(
            "select e.id, e.kind, e.occurred_on, c.name from contract_events e "
            "join contracts c on c.id = e.contract_id "
            "where e.household_id = :household_id and e.acknowledged_at is null "
            "  and e.kind in ('price_change', 'payment_missing', 'term_ending') "
            "  and e.occurred_on >= :since "
            "order by e.occurred_on desc limit :limit"
        ),
        {
            "household_id": str(ctx.household_id),
            "since": ctx.today - timedelta(days=CONTRACT_NOTICE_DAYS),
            "limit": MAX_LIST,
        },
    )
    for row in rows:
        label = _CONTRACT_NOTICE_TEXT.get(str(row.kind), "Hinweis")
        notifications.append(
            HaNotification(
                id=f"contract_event:{row.id}",
                kind="contract_notice",
                severity="warning" if row.kind == "payment_missing" else "info",
                title=f"{label}: {row.name}",
                message=f"{row.name}: {label} ({row.occurred_on.strftime('%d.%m.%Y')}).",
                at=_at(row.occurred_on),
                path="/fixkosten",
            )
        )
    return sensors, notifications


async def _payments(ctx: _Context) -> tuple[list[HaSensor], list[HaNotification]]:
    groups = await ctx.upcoming()
    horizon_7 = ctx.today + timedelta(days=7)
    flows: list[dict[str, Any]] = []
    out_7 = out_30 = in_30 = count_7 = 0
    next_out: tuple[date, Any] | None = None
    notifications: list[HaNotification] = []
    for group in groups:
        for flow in group.flows:
            amount = int(flow.amount_minor)
            if amount < 0:
                out_30 += -amount
                if group.on <= horizon_7:
                    out_7 += -amount
                    count_7 += 1
                if next_out is None:
                    next_out = (group.on, flow)
                if group.on <= ctx.today + timedelta(days=PAYMENT_DUE_DAYS):
                    source = str(flow.source_id) if flow.source_id else short_label(flow.label)
                    notifications.append(
                        HaNotification(
                            id=f"payment_due:{source}:{group.on.isoformat()}",
                            kind="payment_due",
                            severity="info",
                            title=f"Zahlung fällig: {flow.label}",
                            message=(
                                f"{flow.label}: {_euro(-amount)} am "
                                f"{group.on.strftime('%d.%m.%Y')}."
                            ),
                            at=_at(group.on),
                            amount=money(-amount),
                            path="/vorschau",
                        )
                    )
            else:
                in_30 += amount
            if len(flows) < MAX_LIST:
                flows.append(
                    {
                        "date": group.on.isoformat(),
                        "label": flow.label,
                        "amount": money(amount),
                        "source": flow.source_kind,
                    }
                )
    sensors = [
        _sensor(
            "payment_next",
            "naechste_zahlung",
            "payment_next",
            "Nächste Zahlung",
            "payments",
            "date",
            next_out[0].isoformat() if next_out else None,
            icon="mdi:calendar-clock",
            path="/vorschau",
            attributes=(
                {
                    "label": next_out[1].label,
                    "amount": money(-int(next_out[1].amount_minor)),
                    "upcoming": flows,
                }
                if next_out
                else {"upcoming": flows}
            ),
        ),
        _sensor(
            "payments_7d",
            "zahlungen_7_tage",
            "payments_7d",
            "Zahlungen nächste 7 Tage",
            "payments",
            "money",
            money(out_7),
            icon="mdi:calendar-week",
            path="/vorschau",
            currency=ctx.currency,
        ),
        _sensor(
            "payments_30d",
            "zahlungen_30_tage",
            "payments_30d",
            "Zahlungen nächste 30 Tage",
            "payments",
            "money",
            money(out_30),
            icon="mdi:calendar-month",
            path="/vorschau",
            currency=ctx.currency,
        ),
        _sensor(
            "payments_count_7d",
            "zahlungen_anzahl_7_tage",
            "payments_count_7d",
            "Anzahl Zahlungen 7 Tage",
            "payments",
            "count",
            count_7,
            icon="mdi:counter",
            path="/vorschau",
        ),
        _sensor(
            "incoming_30d",
            "eingaenge_30_tage",
            "incoming_30d",
            "Eingänge nächste 30 Tage",
            "payments",
            "money",
            money(in_30),
            icon="mdi:cash-plus",
            path="/vorschau",
            currency=ctx.currency,
        ),
        _sensor(
            "payment_due_soon",
            "zahlung_faellig",
            "payment_due_soon",
            "Zahlung bald fällig",
            "payments",
            "flag",
            bool(notifications),
            icon="mdi:calendar-alert",
            path="/vorschau",
            attributes={"days": PAYMENT_DUE_DAYS},
        ),
        *await _open_bills(ctx),
    ]
    return sensors, notifications


async def _open_bills(ctx: _Context) -> list[HaSensor]:
    """Offene Rechnungen (Geld › Offene Zahlungen): was noch zu ueberweisen ist.
    Lastschriften zaehlen nicht - die kommen von selbst."""
    rows = (
        await ctx.session.execute(
            text(
                "select coalesce(nullif(btrim(creditor_name), ''), title) as label, "
                "  amount_minor, due_date from open_payments "
                "where household_id = :household_id and status = 'open' and kind = 'transfer' "
                "order by due_date nulls last, created_at"
            ),
            {"household_id": str(ctx.household_id)},
        )
    ).all()
    overdue = [row for row in rows if row.due_date is not None and row.due_date < ctx.today]
    listed = [
        {
            "label": row.label,
            "amount": money(int(row.amount_minor)) if row.amount_minor is not None else None,
            "due": row.due_date.isoformat() if row.due_date else None,
        }
        for row in rows[:MAX_LIST]
    ]
    return [
        _sensor(
            "open_bills",
            "offene_rechnungen",
            "open_bills",
            "Offene Rechnungen",
            "payments",
            "count",
            len(rows),
            icon="mdi:receipt-text-clock",
            path="/zahlungen",
            attributes={"bills": listed},
        ),
        _sensor(
            "open_bills_total",
            "offene_rechnungen_betrag",
            "open_bills_total",
            "Offene Rechnungen Betrag",
            "payments",
            "money",
            money(sum(int(row.amount_minor or 0) for row in rows)),
            icon="mdi:cash-clock",
            path="/zahlungen",
            currency=ctx.currency,
        ),
        _sensor(
            "open_bills_overdue",
            "offene_rechnungen_ueberfaellig",
            "open_bills_overdue",
            "Überfällige Rechnungen",
            "payments",
            "count",
            len(overdue),
            icon="mdi:receipt-text-remove",
            path="/zahlungen",
        ),
    ]


def short_label(label: str) -> str:
    """Stabiler Schluesselteil aus einem freien Text (fuer Hinweis-IDs)."""
    return hashlib.sha256(label.encode()).hexdigest()[:12]


async def _savings(ctx: _Context) -> list[HaSensor]:
    from app.api.v1.routes.goals import list_goals
    from app.services import reserve_service

    goals = await list_goals((ctx.session, ctx.household_id))
    active = [goal for goal in goals if goal.status != "cancelled"]
    saved = sum(max(goal.current_amount_minor, 0) for goal in active)
    target = sum(goal.target_amount_minor for goal in active)
    reserves = await reserve_service.get_reserve_overview(
        ctx.session,
        ctx.household_id,
        year=ctx.today.year,
        month=ctx.today.month,
        today=ctx.today,
    )
    sensors = [
        _sensor(
            "goals_saved",
            "sparziele_angespart",
            "goals_saved",
            "Sparziele angespart",
            "savings",
            "money",
            money(saved),
            icon="mdi:piggy-bank",
            path="/sparen",
            currency=ctx.currency,
            attributes={"goals": len(active)},
        ),
        _sensor(
            "goals_target",
            "sparziele_ziel",
            "goals_target",
            "Sparziele Zielsumme",
            "savings",
            "money",
            money(target),
            icon="mdi:flag-checkered",
            path="/sparen",
            currency=ctx.currency,
        ),
        _sensor(
            "goals_progress",
            "sparziele_fortschritt",
            "goals_progress",
            "Sparziele Fortschritt",
            "savings",
            "percent",
            _percent(min(saved, target), target) if target else None,
            icon="mdi:progress-check",
            path="/sparen",
        ),
        _sensor(
            "reserves_total",
            "ruecklagen_gesamt",
            "reserves_total",
            "Rücklagen gesamt",
            "savings",
            "money",
            money(reserves.total_balance_minor),
            icon="mdi:safe",
            path="/sparen",
            currency=ctx.currency,
            attributes={
                "free_reserve": money(reserves.free_reserve_balance_minor),
                "pots": [
                    {
                        "name": pot.name,
                        "balance": money(pot.balance_minor),
                        "open": money(pot.open_minor),
                        "status": pot.status,
                    }
                    for pot in sorted(reserves.pots, key=lambda row: -row.balance_minor)[:MAX_LIST]
                ],
            },
        ),
        _sensor(
            "reserves_open",
            "ruecklagen_offen",
            "reserves_open",
            "Rücklagen offen",
            "savings",
            "money",
            money(reserves.open_minor),
            icon="mdi:safe-square-outline",
            path="/sparen",
            currency=ctx.currency,
        ),
        _sensor(
            "reserves_recommended",
            "ruecklagen_empfohlen",
            "reserves_recommended",
            "Rücklagen empfohlen (Monat)",
            "savings",
            "money",
            money(reserves.recommended_minor),
            icon="mdi:lightbulb-on-outline",
            path="/sparen",
            currency=ctx.currency,
        ),
    ]
    for goal in active:
        progress = (
            _percent(
                min(max(goal.current_amount_minor, 0), goal.target_amount_minor),
                goal.target_amount_minor,
            )
            if goal.target_amount_minor > 0
            else None
        )
        sensors.append(
            _sensor(
                f"goal_progress:{goal.id}",
                f"sparziel_{short_id(goal.id)}",
                "goal_progress",
                f"Sparziel {goal.name}",
                "savings",
                "percent",
                progress,
                icon="mdi:target",
                path="/sparen",
                placeholder=goal.name,
                attributes={
                    "current": money(goal.current_amount_minor),
                    "target": money(goal.target_amount_minor),
                    "target_date": _iso(goal.target_date),
                    "monthly_required": money(goal.monthly_required_minor),
                    "projected_completion": _iso(goal.projected_completion_date),
                    "planning_status": goal.planning_status,
                    "status": goal.status,
                },
            )
        )
    return sensors


async def _wealth(ctx: _Context) -> list[HaSensor]:
    from app.api.v1.routes.goals import list_assets_and_debts
    from app.services.goal_service import fetch_net_worth_report

    report = await fetch_net_worth_report(ctx.session, ctx.household_id)
    items = await list_assets_and_debts((ctx.session, ctx.household_id))
    sensors = [
        _sensor(
            "net_worth",
            "nettovermoegen",
            "net_worth",
            "Nettovermögen",
            "wealth",
            "money",
            money(report.net_worth_minor),
            icon="mdi:finance",
            path="/vermoegen",
            currency=ctx.currency,
        ),
        _sensor(
            "assets_total",
            "vermoegen_gesamt",
            "assets_total",
            "Vermögen gesamt",
            "wealth",
            "money",
            money(report.total_assets_minor),
            icon="mdi:chart-areaspline",
            path="/vermoegen",
            currency=ctx.currency,
            attributes={"by_class": {k: money(v) for k, v in report.assets_by_class.items()}},
        ),
        _sensor(
            "debts_total",
            "schulden_gesamt",
            "debts_total",
            "Schulden gesamt",
            "wealth",
            "money",
            money(report.total_debts_minor),
            icon="mdi:credit-card-minus-outline",
            path="/schulden",
            currency=ctx.currency,
            attributes={"by_class": {k: money(v) for k, v in report.debts_by_class.items()}},
        ),
    ]
    for item in items:
        if item.type != "debt":
            continue
        sensors.append(
            _sensor(
                f"debt:{item.id}",
                f"schuld_{short_id(item.id)}",
                "debt",
                f"Schuld {item.name}",
                "wealth",
                "money",
                money(item.current_value_minor),
                icon="mdi:bank-minus",
                path="/schulden",
                placeholder=item.name,
                currency=ctx.currency,
                attributes={
                    "interest_rate_percent": item.interest_rate_percent,
                    "monthly_payment": money(item.monthly_payment_minor),
                    "payoff_months": getattr(item, "payoff_months_projected", None),
                },
            )
        )
    return sensors


async def _forecast(ctx: _Context) -> tuple[list[HaSensor], list[HaNotification]]:
    forecast = await ctx.forecast()
    metrics = forecast.metrics
    levels = [warning.level for warning in forecast.warnings]
    status = "critical" if "critical" in levels else "watch" if "watch" in levels else "ok"
    month_end = forecast.monthly[0].closing_balance_minor if forecast.monthly else None
    monthly = [
        {"month": _month_key(row.year, row.month), "balance": money(row.closing_balance_minor)}
        for row in forecast.monthly[:24]
    ]
    sensors = [
        _sensor(
            "forecast_month_end",
            "prognose_monatsende",
            "forecast_month_end",
            "Prognose Monatsende",
            "forecast",
            "money",
            money(month_end),
            icon="mdi:chart-timeline-variant",
            path="/vorschau",
            currency=ctx.currency,
            attributes={"monthly": monthly, "safety_buffer": money(forecast.safety_buffer_minor)},
        ),
        _sensor(
            "forecast_3m",
            "prognose_3_monate",
            "forecast_3m",
            "Prognose in 3 Monaten",
            "forecast",
            "money",
            money(metrics.balance_in_3_months_minor),
            icon="mdi:chart-line",
            path="/vorschau",
            currency=ctx.currency,
        ),
        _sensor(
            "forecast_6m",
            "prognose_6_monate",
            "forecast_6m",
            "Prognose in 6 Monaten",
            "forecast",
            "money",
            money(metrics.balance_in_6_months_minor),
            icon="mdi:chart-line",
            path="/vorschau",
            currency=ctx.currency,
        ),
        _sensor(
            "forecast_12m",
            "prognose_12_monate",
            "forecast_12m",
            "Prognose in 12 Monaten",
            "forecast",
            "money",
            money(metrics.balance_in_12_months_minor),
            icon="mdi:chart-line",
            path="/vorschau",
            currency=ctx.currency,
        ),
        _sensor(
            "forecast_lowest",
            "prognose_tiefststand",
            "forecast_lowest",
            "Prognose Tiefststand",
            "forecast",
            "money",
            money(metrics.lowest_balance_minor),
            icon="mdi:chart-bell-curve",
            path="/vorschau",
            currency=ctx.currency,
            attributes={"on": _iso(metrics.lowest_balance_on)},
        ),
        _sensor(
            "forecast_first_negative",
            "prognose_minus_ab",
            "forecast_first_negative",
            "Prognose im Minus ab",
            "forecast",
            "date",
            _iso(metrics.first_negative_on),
            icon="mdi:calendar-alert",
            path="/vorschau",
            attributes={"first_below_buffer_on": _iso(metrics.first_below_buffer_on)},
        ),
        _sensor(
            "forecast_status",
            "prognose_status",
            "forecast_status",
            "Prognose-Status",
            "forecast",
            "text",
            status,
            icon="mdi:traffic-light-outline",
            path="/vorschau",
            attributes={
                "warnings": [warning.code for warning in forecast.warnings][:MAX_LIST],
                "quality": forecast.quality.level,
                "horizon_months": forecast.horizon_months,
            },
        ),
        _sensor(
            "forecast_reserve_months",
            "reserve_ohne_einkommen",
            "forecast_reserve_months",
            "Reserve ohne Einkommen",
            "forecast",
            "number",
            round(metrics.reserve_without_income_months, 1),
            unit="Monate",
            icon="mdi:timer-sand",
            path="/vorschau",
        ),
        _sensor(
            "forecast_warning",
            "prognose_warnung",
            "forecast_warning",
            "Prognose-Warnung",
            "forecast",
            "flag",
            status != "ok",
            icon="mdi:alert-octagon-outline",
            path="/vorschau",
        ),
    ]
    notifications: list[HaNotification] = []
    for warning in forecast.warnings:
        if warning.level not in ("critical", "watch"):
            continue
        anchor = (
            metrics.first_negative_on
            if warning.code == "below_zero"
            else metrics.first_below_buffer_on
            if warning.code == "below_buffer"
            else None
        )
        notifications.append(
            HaNotification(
                id=f"forecast:{warning.code}:{_iso(anchor) or 'now'}",
                kind="forecast_warning",
                severity="critical" if warning.level == "critical" else "warning",
                title="Liquiditätswarnung",
                message=_FORECAST_WARNING_TEXT.get(
                    warning.code, "Die Liquiditätsvorschau meldet eine Auffälligkeit."
                )
                + (f" Betroffen ab {anchor.strftime('%d.%m.%Y')}." if anchor else ""),
                at=_at(anchor),
                path="/vorschau",
            )
        )
    return sensors, notifications


async def _notifications(ctx: _Context) -> tuple[list[HaSensor], list[HaNotification]]:
    from app.services import document_reminder_service
    from app.services.rules_service import get_review_inbox

    inbox = await get_review_inbox(ctx.session, ctx.household_id, unclassified_limit=1)
    reminders = await document_reminder_service.list_reminders(
        ctx.session,
        ctx.household_id,
        today=ctx.today,
        document_id=None,
        status_filter="open",
        until=ctx.today + timedelta(days=14),
        limit=MAX_LIST,
        offset=0,
        # Keine Fristen von Gesundheitsbelegen nach Home Assistant.
        general_only=True,
    )
    notifications: list[HaNotification] = []
    if inbox.total_count > 0:
        notifications.append(
            HaNotification(
                id="review_pending",
                kind="review_pending",
                severity="info",
                title="Buchungen zu prüfen",
                message=f"{inbox.total_count} Einträge warten in der Review-Inbox.",
                path="/review",
            )
        )
    for item in reminders.items:
        overdue = item.due_on < ctx.today
        notifications.append(
            HaNotification(
                id=f"document_reminder:{item.id}",
                kind="document_reminder",
                severity="warning" if overdue else "info",
                title=("Frist überfällig: " if overdue else "Frist: ") + item.title,
                message=(
                    f"{item.title} ({item.document_title}) am {item.due_on.strftime('%d.%m.%Y')}."
                ),
                at=_at(item.due_on),
                path="/dokumente",
            )
        )
    sensors = [
        _sensor(
            "review_open",
            "zu_pruefen",
            "review_open",
            "Zu prüfen",
            "notifications",
            "count",
            inbox.total_count,
            icon="mdi:inbox-arrow-down",
            path="/review",
            attributes={"unclassified": inbox.unclassified_open_count},
        ),
        _sensor(
            "document_reminders_due",
            "dokument_fristen",
            "document_reminders_due",
            "Dokumentfristen",
            "notifications",
            "count",
            reminders.overdue_count + reminders.upcoming_count,
            icon="mdi:file-clock-outline",
            path="/dokumente",
            attributes={
                "overdue": reminders.overdue_count,
                "upcoming": reminders.upcoming_count,
            },
        ),
        _sensor(
            "review_pending",
            "pruefung_offen",
            "review_pending",
            "Prüfung offen",
            "notifications",
            "flag",
            inbox.total_count > 0,
            icon="mdi:inbox-full-outline",
            path="/review",
        ),
    ]
    return sensors, notifications


async def _notes(ctx: _Context) -> list[HaSensor]:
    rows = (
        await ctx.session.execute(
            text(
                "select id, body, source, created_at, count(*) over () as total "
                "from household_notes where household_id = :household_id and done_at is null "
                "order by created_at desc limit :limit"
            ),
            {"household_id": str(ctx.household_id), "limit": MAX_LIST},
        )
    ).all()
    total = int(rows[0].total) if rows else 0
    return [
        _sensor(
            "notes_open",
            "notizen_offen",
            "notes_open",
            "Offene Notizen",
            "notes",
            "count",
            total,
            icon="mdi:note-text-outline",
            path="/notizen",
            attributes={
                "notes": [
                    {
                        "text": row.body[:200],
                        "source": row.source,
                        "created_at": row.created_at.isoformat(),
                    }
                    for row in rows
                ]
            },
        )
    ]


# ---------------------------------------------------------------- Gesamtbild


async def build_snapshot(
    session: AsyncSession,
    principal: HaPrincipal,
    categories: Iterable[str] | None,
    *,
    today: date | None = None,
) -> tuple[list[HaSensor], list[HaNotification]]:
    day = today or date.today()
    ctx = _Context(session, principal, day)
    selected = requested_categories(principal, categories)
    sensors: list[HaSensor] = []
    notifications: list[HaNotification] = []
    for category in selected:
        if category == "accounts":
            sensors += await _accounts(ctx)
        elif category == "cashflow":
            sensors += await _cashflow(ctx)
        elif category == "budgets":
            items, notes = await _budgets(ctx)
            sensors += items
            notifications += notes
        elif category == "contracts":
            items, notes = await _contracts(ctx)
            sensors += items
            notifications += notes
        elif category == "payments":
            items, notes = await _payments(ctx)
            sensors += items
            notifications += notes
        elif category == "savings":
            sensors += await _savings(ctx)
        elif category == "wealth":
            sensors += await _wealth(ctx)
        elif category == "forecast":
            items, notes = await _forecast(ctx)
            sensors += items
            notifications += notes
        elif category == "notifications":
            items, notes = await _notifications(ctx)
            sensors += items
            notifications += notes
        elif category == "notes":
            sensors += await _notes(ctx)
    # Hinweise sind eine eigene Freigabe: Inhalte (Kategorie- und Vertragsnamen)
    # kommen nur mit ha.notifications UND der Fachfreigabe heraus (jede
    # Fachfunktion oben laeuft ohnehin nur mit ihrer Freigabe). Wer die
    # Kategorie in Home Assistant abwaehlt, bekommt auch keine Hinweise.
    if "notifications" not in selected:
        notifications = []
    else:
        sensors.append(
            _sensor(
                "notifications_open",
                "hinweise",
                "notifications_open",
                "Hinweise",
                "notifications",
                "count",
                len(notifications),
                icon="mdi:bell-badge-outline",
                path="/",
                attributes={
                    "items": [
                        {"title": item.title, "severity": item.severity, "kind": item.kind}
                        for item in notifications[:MAX_LIST]
                    ]
                },
            )
        )
    cleaned = [
        item.model_copy(
            update={
                "title": display_text(item.title, 160),
                "message": display_text(item.message, 300),
            }
        )
        for item in notifications
    ]
    return sensors, cleaned
