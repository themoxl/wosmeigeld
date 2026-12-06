"""Native Home Assistant integration for wosmeigeld (household finance, opt-in and token-bound)."""

from __future__ import annotations

from homeassistant.const import Platform
from homeassistant.const import __version__ as HA_VERSION
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.storage import Store
from homeassistant.helpers.typing import ConfigType

from .client import WosmeigeldClient
from .const import CONF_ALLOW_HTTP, CONF_BASE_URL, CONF_TOKEN, DOMAIN
from .coordinator import WosmeigeldConfigEntry, WosmeigeldCoordinator
from .panel import (
    async_register_entry_panel,
    async_remove_entry_panel,
    async_setup_panel_support,
)
from .protocol import ProtocolError
from .services import async_setup_services

PLATFORMS = [
    Platform.SENSOR,
    Platform.BINARY_SENSOR,
    Platform.EVENT,
    Platform.BUTTON,
    Platform.CONVERSATION,
]
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


def create_client(hass: HomeAssistant, data: dict) -> WosmeigeldClient:
    """Certificates are always verified; a private CA must be trusted by Home Assistant."""
    return WosmeigeldClient(
        async_get_clientsession(hass, verify_ssl=True),
        data[CONF_BASE_URL],
        data[CONF_TOKEN],
        allow_http=data.get(CONF_ALLOW_HTTP, False),
        ha_version=HA_VERSION,
    )


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    async_setup_services(hass)
    await async_setup_panel_support(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: WosmeigeldConfigEntry) -> bool:
    try:
        client = create_client(hass, dict(entry.data))
    except ProtocolError as err:
        if str(err) == "invalid_auth":
            raise ConfigEntryAuthFailed("Invalid wosmeigeld token") from None
        raise ConfigEntryNotReady("Invalid wosmeigeld connection settings") from None
    coordinator = WosmeigeldCoordinator(hass, entry, client)
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = coordinator
    entry.async_on_unload(coordinator.async_start_change_watcher())
    entry.async_on_unload(entry.add_update_listener(_async_reload))
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    # Options changes reload the entry (update listener above), so the panel follows them.
    await async_register_entry_panel(hass, entry)
    return True


async def _async_reload(hass: HomeAssistant, entry: WosmeigeldConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: WosmeigeldConfigEntry) -> bool:
    async_remove_entry_panel(hass, entry)
    if not isinstance(getattr(entry, "runtime_data", None), WosmeigeldCoordinator):
        return True  # Setup never got as far as forwarding platforms.
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)


async def async_remove_entry(hass: HomeAssistant, entry: WosmeigeldConfigEntry) -> None:
    """Forget the remembered notification ids when the connection is removed."""
    await Store(hass, 1, f"{DOMAIN}.{entry.entry_id}.notifications").async_remove()
