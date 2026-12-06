"""Shared fixtures: synthetic bridge responses and a mocked wosmeigeld server."""

from __future__ import annotations

import copy
from collections.abc import Generator
from typing import Any
from unittest.mock import patch

import pytest
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.wosmeigeld.const import (
    CONF_ALLOW_HTTP,
    CONF_ALLOW_WRITE,
    CONF_BASE_URL,
    CONF_CATEGORIES,
    CONF_HOUSEHOLD_ID,
    CONF_HOUSEHOLD_LABEL,
    CONF_PREFIX,
    CONF_SCAN_INTERVAL,
    CONF_SYNC_INTERVAL,
    CONF_TOKEN,
    CONF_USER_ID,
    CONF_USER_LABEL,
    DOMAIN,
)

BASE_URL = "https://wosmeigeld.example"
API = f"{BASE_URL}/v1/home-assistant"
TOKEN = "wmg_ha_" + "A" * 43
HOUSEHOLD = "11111111-1111-4111-8111-111111111111"
USER = "22222222-2222-4222-8222-222222222222"
TOKEN_ID = "33333333-3333-4333-8333-333333333333"
ACCOUNT = "44444444-4444-4444-8444-444444444444"
RUN_ID = "55555555-5555-4555-8555-555555555555"

ALL_READ = [
    "ha.read",
    "ha.accounts",
    "ha.cashflow",
    "ha.budgets",
    "ha.payments",
    "ha.forecast",
    "ha.notifications",
]


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations: None) -> None:
    """Load custom_components/wosmeigeld in every test."""


@pytest.fixture(autouse=True)
async def setup_core(hass: HomeAssistant) -> None:
    """The conversation dependency needs the core component, as in a real installation.

    The frontend component serves the hass_frontend package, which the test environment does not
    ship; the sidebar panel only needs its panel registry, so frontend counts as set up.
    """
    assert await async_setup_component(hass, "homeassistant", {})
    hass.config.components.add("frontend")


@pytest.fixture(autouse=True)
def fast_polling() -> Generator[None]:
    """Thea polling must not really sleep in tests."""

    async def no_sleep(_seconds: float) -> None:
        return None

    with patch("custom_components.wosmeigeld.coordinator.async_sleep", no_sleep):
        yield


def status_json(**overrides: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "api_version": 1,
        "household_id": HOUSEHOLD,
        "household_label": "Musterhaushalt",
        "user_id": USER,
        "user_label": "Alex",
        "role": "owner",
        "token_id": TOKEN_ID,
        "token_name": "Home Assistant",
        "currency": "EUR",
        "capabilities": list(ALL_READ),
        "ai_mode": "no_scope",
        "change_cursor": "abc123",
        "server_version": "0.4.0",
        "integration_version": "1.0.0",
    }
    data.update(overrides)
    return data


def sensor(
    key: str,
    object_id: str,
    translation_key: str,
    category: str,
    kind: str,
    value: Any,
    **extra: Any,
) -> dict[str, Any]:
    row: dict[str, Any] = {
        "key": key,
        "object_id": object_id,
        "translation_key": translation_key,
        "name": extra.pop("name", translation_key),
        "placeholder": extra.pop("placeholder", None),
        "category": category,
        "kind": kind,
        "value": value,
        "unit": extra.pop("unit", "EUR" if kind == "money" else None),
        "icon": extra.pop("icon", None),
        "path": extra.pop("path", "/"),
        "attributes": extra.pop("attributes", {}),
    }
    return row


SENSORS = [
    sensor("liquidity", "liquiditaet", "liquidity", "accounts", "money", 2500.5),
    sensor("balance_total", "kontostand_gesamt", "balance_total", "accounts", "money", 3200.0),
    sensor(
        f"account_balance:{ACCOUNT}",
        "konto_44444444",
        "account_balance",
        "accounts",
        "money",
        1200.25,
        placeholder="Girokonto",
        name="Kontostand Girokonto",
        attributes={"account_type": "checking"},
    ),
    sensor("income_month", "einnahmen_monat", "income_month", "cashflow", "money", 4100),
    sensor(
        "savings_rate_month", "sparquote_monat", "savings_rate_month", "cashflow", "percent", 12.5
    ),
    sensor("budgets_exceeded", "budgets_ueberschritten", "budgets_exceeded", "budgets", "count", 1),
    sensor(
        "budget_exceeded_any",
        "budget_ueberschritten",
        "budget_exceeded_any",
        "budgets",
        "flag",
        True,
    ),
    sensor("payment_next", "naechste_zahlung", "payment_next", "payments", "date", "2026-12-07"),
    sensor("forecast_status", "prognose_status", "forecast_status", "forecast", "text", "watch"),
    sensor(
        "forecast_reserve_months",
        "reserve_ohne_einkommen",
        "forecast_reserve_months",
        "forecast",
        "number",
        3.4,
        unit="Monate",
    ),
    sensor("review_open", "zu_pruefen", "review_open", "notifications", "count", 4),
    # Not selected/granted: must never reach Home Assistant.
    sensor("net_worth", "nettovermoegen", "net_worth", "wealth", "money", 99999),
]

NOTIFICATION = {
    "id": "budget_exceeded:cat-1:2026-12",
    "kind": "budget_exceeded",
    "severity": "warning",
    "title": "Budget überschritten",
    "message": "Lebensmittel: 45,20 € über Budget",
    "at": None,
    "amount": 45.2,
    "path": "/budget",
}


def snapshot_json(
    sensors: list[dict[str, Any]] | None = None,
    notifications: list[dict[str, Any]] | None = None,
    **status: Any,
) -> dict[str, Any]:
    return {
        **status_json(**status),
        "generated_at": "2026-12-05T10:00:00+00:00",
        "sensors": copy.deepcopy(SENSORS if sensors is None else sensors),
        "notifications": copy.deepcopy([] if notifications is None else notifications),
    }


def entry_data(**overrides: Any) -> dict[str, Any]:
    data = {
        CONF_BASE_URL: BASE_URL,
        CONF_TOKEN: TOKEN,
        CONF_ALLOW_HTTP: False,
        CONF_HOUSEHOLD_ID: HOUSEHOLD,
        CONF_HOUSEHOLD_LABEL: "Musterhaushalt",
        CONF_USER_ID: USER,
        CONF_USER_LABEL: "Alex",
        CONF_PREFIX: "wosmeigeld",
    }
    data.update(overrides)
    return data


def entry_options(**overrides: Any) -> dict[str, Any]:
    options: dict[str, Any] = {
        CONF_CATEGORIES: [
            "accounts",
            "cashflow",
            "budgets",
            "payments",
            "forecast",
            "notifications",
        ],
        CONF_SYNC_INTERVAL: 30,
        CONF_SCAN_INTERVAL: 900,
        CONF_ALLOW_WRITE: False,
    }
    options.update(overrides)
    return options


def make_entry(**option_overrides: Any) -> MockConfigEntry:
    return MockConfigEntry(
        domain=DOMAIN,
        title="Musterhaushalt (Alex)",
        unique_id=f"{HOUSEHOLD}_{USER}",
        data=entry_data(),
        options=entry_options(**option_overrides),
    )
