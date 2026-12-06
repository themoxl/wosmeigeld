"""Sidebar panel: registration per connection and the admin-only login address command."""

from __future__ import annotations

import logging
from typing import Any

import pytest
from homeassistant.components import frontend
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker
from pytest_homeassistant_custom_component.typing import ClientSessionGenerator, WebSocketGenerator

from custom_components.wosmeigeld.const import (
    CONF_BASE_URL,
    CONF_HOUSEHOLD_ID,
    CONF_PANEL,
    CONF_PANEL_URL,
    CONF_PREFIX,
    CONF_USER_ID,
    DOMAIN,
    INTEGRATION_VERSION,
    PANEL_PATH,
)

from .conftest import API, TOKEN, entry_data, entry_options, snapshot_json

PANEL_URL = "https://finanzplaner.example.ts.net:8444"
CODE = "0123456789abcdef" * 3 + "01234567"
OTHER_USER = "99999999-9999-4999-8999-999999999999"


def _panels(hass: HomeAssistant) -> dict[str, Any]:
    return hass.data.get(frontend.DATA_PANELS, {})


async def _setup(
    hass: HomeAssistant,
    aioclient_mock: AiohttpClientMocker,
    *,
    panel: bool = True,
    **data: Any,
) -> MockConfigEntry:
    options = entry_options()
    if panel:
        options.update({CONF_PANEL: True, CONF_PANEL_URL: PANEL_URL})
    entry_values = entry_data(**data)
    entry = MockConfigEntry(
        domain=DOMAIN,
        title="Musterhaushalt (Alex)",
        unique_id=f"{entry_values[CONF_HOUSEHOLD_ID]}_{entry_values[CONF_USER_ID]}",
        data=entry_values,
        options=options,
    )
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


async def test_panel_only_when_enabled(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    entry = await _setup(hass, aioclient_mock, panel=False)
    assert entry.state is ConfigEntryState.LOADED
    assert PANEL_PATH not in _panels(hass)


async def test_panel_is_registered_for_admins_and_removed_on_unload(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, hass_client: ClientSessionGenerator
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    entry = await _setup(hass, aioclient_mock)
    panel = _panels(hass)[PANEL_PATH]
    assert panel.component_name == "custom"
    assert panel.sidebar_title == "Finanzplaner"
    assert panel.sidebar_icon == "mdi:wallet-outline"
    assert panel.require_admin is True
    assert panel.config["entry_id"] == entry.entry_id
    assert panel.config["url"] == PANEL_URL
    custom = panel.config["_panel_custom"]
    assert custom["name"] == "wosmeigeld-panel"
    assert custom["embed_iframe"] is False
    assert custom["module_url"] == (
        f"/wosmeigeld_static/wosmeigeld-panel.js?v={INTEGRATION_VERSION}"
    )
    # The token is nowhere in the panel configuration the browser receives.
    assert TOKEN not in repr(panel.config)

    client = await hass_client()
    script = await client.get("/wosmeigeld_static/wosmeigeld-panel.js")
    assert script.status == 200
    text = await script.text()
    assert 'customElements.define("wosmeigeld-panel"' in text
    assert "wosmeigeld/login_url" in text

    assert await hass.config_entries.async_unload(entry.entry_id)
    assert PANEL_PATH not in _panels(hass)


async def test_only_one_connection_owns_the_panel(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, caplog: pytest.LogCaptureFixture
) -> None:
    second_api = "https://zwei.example/v1/home-assistant"
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    aioclient_mock.get(f"{second_api}/snapshot", json=snapshot_json(user_id=OTHER_USER))
    first = await _setup(hass, aioclient_mock)
    with caplog.at_level(logging.WARNING):
        second = await _setup(
            hass,
            aioclient_mock,
            **{
                CONF_BASE_URL: "https://zwei.example",
                CONF_USER_ID: OTHER_USER,
                CONF_PREFIX: "wosmeigeld_2",
            },
        )
    assert second.state is ConfigEntryState.LOADED
    assert _panels(hass)[PANEL_PATH].config["entry_id"] == first.entry_id
    assert "already shows the sidebar panel" in caplog.text
    # Unloading the second connection leaves the first one's panel alone.
    assert await hass.config_entries.async_unload(second.entry_id)
    assert _panels(hass)[PANEL_PATH].config["entry_id"] == first.entry_id


async def test_taken_path_is_not_overwritten(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, caplog: pytest.LogCaptureFixture
) -> None:
    frontend.async_register_built_in_panel(
        hass, "lovelace", sidebar_title="Finanzen", frontend_url_path=PANEL_PATH
    )
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    with caplog.at_level(logging.WARNING):
        entry = await _setup(hass, aioclient_mock)
    assert entry.state is ConfigEntryState.LOADED
    assert _panels(hass)[PANEL_PATH].component_name == "lovelace"
    assert "already taken" in caplog.text
    assert await hass.config_entries.async_unload(entry.entry_id)
    assert _panels(hass)[PANEL_PATH].component_name == "lovelace"


# ---------------------------------------------------------------- login address


async def test_admin_gets_a_one_time_login_address(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, hass_ws_client: WebSocketGenerator
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    aioclient_mock.post(f"{API}/login-link", json={"token_hash": CODE, "type": "magiclink"})
    entry = await _setup(hass, aioclient_mock)
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "wosmeigeld/login_url", "entry_id": entry.entry_id})
    response = await client.receive_json()
    assert response["success"] is True
    assert response["result"] == {
        "url": f"{PANEL_URL}/auth/v1/verify?token={CODE}&type=magiclink"
        "&redirect_to=https%3A%2F%2Ffinanzplaner.example.ts.net%3A8444%2F"
    }
    method, url, _data, headers = aioclient_mock.mock_calls[-1]
    assert method == "POST" and str(url) == f"{API}/login-link"
    assert headers["Authorization"] == f"Bearer {TOKEN}"


async def test_non_admins_get_no_login_address(
    hass: HomeAssistant,
    aioclient_mock: AiohttpClientMocker,
    hass_ws_client: WebSocketGenerator,
    hass_read_only_access_token: str,
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    entry = await _setup(hass, aioclient_mock)
    calls = len(aioclient_mock.mock_calls)
    client = await hass_ws_client(hass, hass_read_only_access_token)
    await client.send_json_auto_id({"type": "wosmeigeld/login_url", "entry_id": entry.entry_id})
    response = await client.receive_json()
    assert response["success"] is False
    assert response["error"]["code"] == "unauthorized"
    assert len(aioclient_mock.mock_calls) == calls


async def test_login_address_needs_a_loaded_connection_with_panel(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, hass_ws_client: WebSocketGenerator
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    entry = await _setup(hass, aioclient_mock, panel=False)
    client = await hass_ws_client(hass)
    for entry_id in (entry.entry_id, "unknown"):
        await client.send_json_auto_id({"type": "wosmeigeld/login_url", "entry_id": entry_id})
        response = await client.receive_json()
        assert response["success"] is False
        assert response["error"]["code"] == "not_found"


@pytest.mark.parametrize(
    ("status", "body", "message"),
    [
        (403, {"detail": "insufficient_scope"}, "insufficient_scope"),
        (503, {"detail": "ha_login_unavailable"}, "ha_login_unavailable"),
        (502, {"detail": "Supabase sagt: geheim@example.org"}, "http_502"),
        (200, {"token_hash": "kurz", "type": "magiclink"}, "invalid_response"),
        (200, {"action_link": "https://evil.example/", "type": "magiclink"}, "invalid_response"),
    ],
)
async def test_login_link_errors_stay_stable_codes(
    hass: HomeAssistant,
    aioclient_mock: AiohttpClientMocker,
    hass_ws_client: WebSocketGenerator,
    status: int,
    body: dict[str, Any],
    message: str,
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    aioclient_mock.post(f"{API}/login-link", status=status, json=body)
    entry = await _setup(hass, aioclient_mock)
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "wosmeigeld/login_url", "entry_id": entry.entry_id})
    response = await client.receive_json()
    assert response["success"] is False
    assert response["error"] == {"code": "login_link_failed", "message": message}
