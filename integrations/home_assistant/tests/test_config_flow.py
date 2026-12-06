"""Setup wizard, reauthentication, reconfiguration and options."""

from __future__ import annotations

from collections.abc import Generator
from unittest.mock import AsyncMock, patch

import pytest
from homeassistant import config_entries
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType, InvalidData
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from custom_components.wosmeigeld.const import (
    CONF_ALLOW_HTTP,
    CONF_ALLOW_WRITE,
    CONF_BASE_URL,
    CONF_CATEGORIES,
    CONF_PANEL,
    CONF_PANEL_URL,
    CONF_PREFIX,
    CONF_SCAN_INTERVAL,
    CONF_SYNC_INTERVAL,
    CONF_TOKEN,
    DOMAIN,
    INTEGRATION_VERSION,
)

from .conftest import API, BASE_URL, HOUSEHOLD, TOKEN, USER, make_entry, status_json

OTHER = "99999999-9999-4999-8999-999999999999"


@pytest.fixture(autouse=True)
def no_setup() -> Generator[AsyncMock]:
    with patch("custom_components.wosmeigeld.async_setup_entry", return_value=True) as mock_setup:
        yield mock_setup


async def _start(hass: HomeAssistant) -> str:
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"
    return result["flow_id"]


async def test_full_setup(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    aioclient_mock.get(
        f"{API}/status",
        json=status_json(capabilities=["ha.read", "ha.accounts", "ha.budgets", "ha.write.note"]),
    )
    flow_id = await _start(hass)
    result = await hass.config_entries.flow.async_configure(
        flow_id, {CONF_BASE_URL: f" {BASE_URL}/ ", CONF_TOKEN: f" {TOKEN} "}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "data"
    assert result["description_placeholders"]["household"] == "Musterhaushalt"
    schema_keys = {str(key) for key in result["data_schema"].schema}
    assert CONF_ALLOW_WRITE in schema_keys
    result = await hass.config_entries.flow.async_configure(
        flow_id,
        {
            CONF_CATEGORIES: ["accounts"],
            CONF_PREFIX: "wosmeigeld",
            CONF_SYNC_INTERVAL: 20,
            CONF_SCAN_INTERVAL: 600,
            CONF_ALLOW_WRITE: True,
        },
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "Musterhaushalt (Alex)"
    assert result["data"][CONF_BASE_URL] == BASE_URL
    assert result["data"][CONF_TOKEN] == TOKEN
    assert result["data"][CONF_PREFIX] == "wosmeigeld"
    assert result["options"] == {
        CONF_CATEGORIES: ["accounts"],
        CONF_SYNC_INTERVAL: 20,
        CONF_SCAN_INTERVAL: 600,
        CONF_ALLOW_WRITE: True,
    }
    assert result["result"].unique_id == f"{HOUSEHOLD}_{USER}"
    # The token goes into the Authorization header only, never into the URL.
    method, url, _data, headers = aioclient_mock.mock_calls[0]
    assert TOKEN not in str(url)
    assert headers["Authorization"] == f"Bearer {TOKEN}"
    assert headers["User-Agent"].startswith(f"wosmeigeld-home-assistant/{INTEGRATION_VERSION}")


async def test_write_switch_hidden_without_write_scope(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/status", json=status_json())
    flow_id = await _start(hass)
    result = await hass.config_entries.flow.async_configure(
        flow_id, {CONF_BASE_URL: BASE_URL, CONF_TOKEN: TOKEN}
    )
    schema_keys = {str(key) for key in result["data_schema"].schema}
    assert CONF_ALLOW_WRITE not in schema_keys
    result = await hass.config_entries.flow.async_configure(
        flow_id,
        {
            CONF_CATEGORIES: [],
            CONF_PREFIX: "wosmeigeld",
            CONF_SYNC_INTERVAL: 30,
            CONF_SCAN_INTERVAL: 900,
        },
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["options"][CONF_ALLOW_WRITE] is False


@pytest.mark.parametrize(
    ("user_input", "expected"),
    [
        ({CONF_BASE_URL: "http://192.168.0.10:8080", CONF_TOKEN: TOKEN}, "http_not_confirmed"),
        ({CONF_BASE_URL: f"{BASE_URL}/v1", CONF_TOKEN: TOKEN}, "invalid_url"),
        ({CONF_BASE_URL: BASE_URL, CONF_TOKEN: "ga_wrong"}, "invalid_auth"),
    ],
)
async def test_input_errors(hass: HomeAssistant, user_input: dict, expected: str) -> None:
    flow_id = await _start(hass)
    result = await hass.config_entries.flow.async_configure(flow_id, user_input)
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": expected}


@pytest.mark.parametrize(
    ("status", "body", "exc", "expected"),
    [
        (401, {"detail": "invalid_token"}, None, "invalid_auth"),
        (401, {"detail": "ha_token_revoked"}, None, "invalid_auth"),
        (403, {"detail": "insufficient_scope"}, None, "missing_read_scope"),
        (500, None, None, "cannot_connect"),
        (200, {"api_version": 7}, None, "incompatible_version"),
        (None, None, TimeoutError(), "cannot_connect"),
    ],
)
async def test_server_errors(
    hass: HomeAssistant,
    aioclient_mock: AiohttpClientMocker,
    status: int | None,
    body: dict | None,
    exc: Exception | None,
    expected: str,
) -> None:
    if exc is not None:
        aioclient_mock.get(f"{API}/status", exc=exc)
    else:
        aioclient_mock.get(f"{API}/status", status=status, json=body)
    flow_id = await _start(hass)
    result = await hass.config_entries.flow.async_configure(
        flow_id, {CONF_BASE_URL: BASE_URL, CONF_TOKEN: TOKEN}
    )
    assert result["errors"] == {"base": expected}


async def test_loopback_http_allowed(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get("http://127.0.0.1:8080/v1/home-assistant/status", json=status_json())
    flow_id = await _start(hass)
    result = await hass.config_entries.flow.async_configure(
        flow_id, {CONF_BASE_URL: "http://127.0.0.1:8080", CONF_TOKEN: TOKEN}
    )
    assert result["step_id"] == "data"


async def test_already_configured(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    make_entry().add_to_hass(hass)
    aioclient_mock.get(f"{API}/status", json=status_json())
    flow_id = await _start(hass)
    result = await hass.config_entries.flow.async_configure(
        flow_id, {CONF_BASE_URL: BASE_URL, CONF_TOKEN: TOKEN}
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"


async def test_second_household_gets_new_prefix(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    make_entry().add_to_hass(hass)
    aioclient_mock.get(f"{API}/status", json=status_json(household_id=OTHER))
    flow_id = await _start(hass)
    result = await hass.config_entries.flow.async_configure(
        flow_id, {CONF_BASE_URL: BASE_URL, CONF_TOKEN: TOKEN}
    )
    prefix_key = next(k for k in result["data_schema"].schema if str(k) == CONF_PREFIX)
    assert prefix_key.default() == "wosmeigeld_2"
    result = await hass.config_entries.flow.async_configure(
        flow_id,
        {
            CONF_CATEGORIES: [],
            CONF_PREFIX: "wosmeigeld",
            CONF_SYNC_INTERVAL: 30,
            CONF_SCAN_INTERVAL: 900,
        },
    )
    assert result["errors"] == {"base": "prefix_in_use"}
    result = await hass.config_entries.flow.async_configure(
        flow_id,
        {
            CONF_CATEGORIES: [],
            CONF_PREFIX: "Bad Prefix",
            CONF_SYNC_INTERVAL: 30,
            CONF_SCAN_INTERVAL: 900,
        },
    )
    assert result["errors"] == {"base": "invalid_prefix"}


async def test_reauth_requires_same_household_and_person(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    entry = make_entry()
    entry.add_to_hass(hass)
    result = await entry.start_reauth_flow(hass)
    assert result["step_id"] == "reauth_confirm"
    new_token = "wmg_ha_" + "B" * 43
    aioclient_mock.get(f"{API}/status", json=status_json(household_id=OTHER))
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_TOKEN: new_token}
    )
    assert result["errors"] == {"base": "identity_changed"}
    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{API}/status", json=status_json())
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_TOKEN: new_token}
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reauth_successful"
    assert entry.data[CONF_TOKEN] == new_token


async def test_reconfigure_changes_url(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    entry = make_entry()
    entry.add_to_hass(hass)
    result = await entry.start_reconfigure_flow(hass)
    assert result["step_id"] == "reconfigure"
    aioclient_mock.get("http://192.168.0.20/v1/home-assistant/status", json=status_json())
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_BASE_URL: "http://192.168.0.20"}
    )
    assert result["errors"] == {"base": "http_not_confirmed"}
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_BASE_URL: "http://192.168.0.20", CONF_ALLOW_HTTP: True}
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reconfigure_successful"
    assert entry.data[CONF_BASE_URL] == "http://192.168.0.20"
    assert entry.data[CONF_ALLOW_HTTP] is True


async def test_options_flow(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    entry = make_entry()
    entry.add_to_hass(hass)
    capabilities = ["ha.read", "ha.accounts", "ha.write.expense"]
    aioclient_mock.get(f"{API}/status", json=status_json(capabilities=capabilities))
    result = await hass.config_entries.options.async_init(entry.entry_id)
    assert result["step_id"] == "init"
    assert CONF_PREFIX not in {str(k) for k in result["data_schema"].schema}
    # budgets is no longer granted: the selector itself rejects it.
    with pytest.raises(InvalidData):
        await hass.config_entries.options.async_configure(
            result["flow_id"],
            {
                CONF_CATEGORIES: ["accounts", "budgets"],
                CONF_SYNC_INTERVAL: 30,
                CONF_SCAN_INTERVAL: 900,
                CONF_ALLOW_WRITE: True,
            },
        )
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {
            CONF_CATEGORIES: ["accounts"],
            CONF_SYNC_INTERVAL: 45,
            CONF_SCAN_INTERVAL: 1800,
            CONF_ALLOW_WRITE: True,
        },
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert entry.options[CONF_SYNC_INTERVAL] == 45
    assert entry.options[CONF_ALLOW_WRITE] is True


async def test_options_flow_aborts_when_token_revoked(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    entry = make_entry()
    entry.add_to_hass(hass)
    aioclient_mock.get(f"{API}/status", status=401, json={"detail": "ha_token_revoked"})
    result = await hass.config_entries.options.async_init(entry.entry_id)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "invalid_auth"


# ---------------------------------------------------------------- sidebar panel

PANEL_URL = "https://finanzplaner.example.ts.net:8444"
LOGIN_CAPABILITIES = ["ha.read", "ha.accounts", "ha.login"]


async def test_panel_fields_only_with_login_scope(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    entry = make_entry()
    entry.add_to_hass(hass)
    aioclient_mock.get(f"{API}/status", json=status_json())
    result = await hass.config_entries.options.async_init(entry.entry_id)
    keys = {str(key) for key in result["data_schema"].schema}
    assert CONF_PANEL not in keys and CONF_PANEL_URL not in keys

    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{API}/status", json=status_json(capabilities=LOGIN_CAPABILITIES))
    result = await hass.config_entries.options.async_init(entry.entry_id)
    schema = {str(key): key for key in result["data_schema"].schema}
    assert schema[CONF_PANEL].default() is False
    # The suggested browser address is the configured one.
    assert schema[CONF_PANEL_URL].default() == BASE_URL


@pytest.mark.parametrize("panel_url", ["", "https://finanzplaner.example/app", "ftp://x.example"])
async def test_panel_needs_a_valid_browser_address(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, panel_url: str
) -> None:
    entry = make_entry()
    entry.add_to_hass(hass)
    aioclient_mock.get(f"{API}/status", json=status_json(capabilities=LOGIN_CAPABILITIES))
    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {
            CONF_CATEGORIES: ["accounts"],
            CONF_SYNC_INTERVAL: 30,
            CONF_SCAN_INTERVAL: 900,
            CONF_PANEL: True,
            CONF_PANEL_URL: panel_url,
        },
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "invalid_panel_url"}


async def test_panel_option_is_stored_normalized(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    entry = make_entry()
    entry.add_to_hass(hass)
    aioclient_mock.get(f"{API}/status", json=status_json(capabilities=LOGIN_CAPABILITIES))
    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {
            CONF_CATEGORIES: ["accounts"],
            CONF_SYNC_INTERVAL: 30,
            CONF_SCAN_INTERVAL: 900,
            CONF_PANEL: True,
            CONF_PANEL_URL: f" {PANEL_URL.upper().replace('HTTPS', 'https')}/ ",
        },
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert entry.options[CONF_PANEL] is True
    assert entry.options[CONF_PANEL_URL] == PANEL_URL

    # Without the scope the panel switches itself off on the next save.
    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{API}/status", json=status_json(capabilities=["ha.read", "ha.accounts"]))
    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {CONF_CATEGORIES: ["accounts"], CONF_SYNC_INTERVAL: 30, CONF_SCAN_INTERVAL: 900},
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert CONF_PANEL not in entry.options and CONF_PANEL_URL not in entry.options


async def test_setup_wizard_offers_the_panel(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/status", json=status_json(capabilities=LOGIN_CAPABILITIES))
    flow_id = await _start(hass)
    result = await hass.config_entries.flow.async_configure(
        flow_id, {CONF_BASE_URL: BASE_URL, CONF_TOKEN: TOKEN}
    )
    assert result["step_id"] == "data"
    assert CONF_PANEL in {str(key) for key in result["data_schema"].schema}
    result = await hass.config_entries.flow.async_configure(
        flow_id,
        {
            CONF_CATEGORIES: ["accounts"],
            CONF_PREFIX: "wosmeigeld",
            CONF_SYNC_INTERVAL: 30,
            CONF_SCAN_INTERVAL: 900,
            CONF_PANEL: True,
            CONF_PANEL_URL: PANEL_URL,
        },
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["options"][CONF_PANEL] is True
    assert result["options"][CONF_PANEL_URL] == PANEL_URL
