"""Sidebar panel: the whole Finanzplaner web app in Home Assistant, logged in automatically.

Opt-in per connection (options flow) and only for access tokens with the explicit ``ha.login``
scope. The token never reaches the browser: the panel asks Home Assistant (admins only) for a
login address, Home Assistant asks wosmeigeld for a hashed one-time code, and the browser opens
``<panel_url>/auth/v1/verify?...``. Supabase Auth checks the code and redirects back to the web
app with a fresh session, which the web app keeps in its own storage.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import voluptuous as vol
from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.core import HomeAssistant, callback

from .client import BridgeError
from .const import (
    CONF_PANEL,
    CONF_PANEL_URL,
    DOMAIN,
    INTEGRATION_VERSION,
    PANEL_ELEMENT,
    PANEL_ICON,
    PANEL_PATH,
    PANEL_STATIC,
    PANEL_TITLE,
)
from .protocol import ProtocolError, login_url

_LOGGER = logging.getLogger(__name__)
_FRONTEND = Path(__file__).parent / "frontend"
_OWNER = f"{DOMAIN}_panel_owner"


async def async_setup_panel_support(hass: HomeAssistant) -> None:
    """Once per Home Assistant start: the panel script and the login command."""
    await hass.http.async_register_static_paths(
        [StaticPathConfig(PANEL_STATIC, str(_FRONTEND), False)]
    )
    websocket_api.async_register_command(hass, ws_login_url)


def _panel_enabled(entry: ConfigEntry) -> bool:
    return bool(entry.options.get(CONF_PANEL)) and bool(entry.options.get(CONF_PANEL_URL))


async def async_register_entry_panel(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Show the panel for this connection if enabled; only one connection may own it."""
    if not _panel_enabled(entry):
        return
    if hass.data.get(_OWNER) not in (None, entry.entry_id):
        _LOGGER.warning("Another wosmeigeld connection already shows the sidebar panel")
        return
    try:
        await panel_custom.async_register_panel(
            hass,
            frontend_url_path=PANEL_PATH,
            webcomponent_name=PANEL_ELEMENT,
            sidebar_title=PANEL_TITLE,
            sidebar_icon=PANEL_ICON,
            module_url=f"{PANEL_STATIC}/{PANEL_ELEMENT}.js?v={INTEGRATION_VERSION}",
            embed_iframe=False,
            require_admin=True,
            config={"entry_id": entry.entry_id, "url": entry.options[CONF_PANEL_URL]},
        )
    except ValueError:
        # e.g. a dashboard that already uses /finanzplaner
        _LOGGER.warning("The sidebar path /%s is already taken; panel not shown", PANEL_PATH)
        return
    hass.data[_OWNER] = entry.entry_id


@callback
def async_remove_entry_panel(hass: HomeAssistant, entry: ConfigEntry) -> None:
    if hass.data.get(_OWNER) == entry.entry_id:
        frontend.async_remove_panel(hass, PANEL_PATH, warn_if_unknown=False)
        hass.data.pop(_OWNER)


@websocket_api.websocket_command(
    {vol.Required("type"): f"{DOMAIN}/login_url", vol.Required("entry_id"): str}
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_login_url(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    entry = hass.config_entries.async_get_entry(msg["entry_id"])
    if (
        entry is None
        or entry.domain != DOMAIN
        or entry.state is not ConfigEntryState.LOADED
        or not _panel_enabled(entry)
    ):
        connection.send_error(msg["id"], websocket_api.ERR_NOT_FOUND, "not_found")
        return
    try:
        token_hash, link_type = await entry.runtime_data.client.login_link()
    except (BridgeError, ProtocolError) as err:
        # Stable codes only (e.g. insufficient_scope), never server bodies or the token.
        connection.send_error(msg["id"], "login_link_failed", str(err))
        return
    connection.send_result(
        msg["id"], {"url": login_url(entry.options[CONF_PANEL_URL], token_hash, link_type)}
    )
