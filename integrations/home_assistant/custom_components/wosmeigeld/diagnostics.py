"""Diagnostics without token, names or finance values."""

from __future__ import annotations

from collections import Counter
from typing import Any

from homeassistant.components.diagnostics import async_redact_data
from homeassistant.core import HomeAssistant

from .const import (
    CONF_BASE_URL,
    CONF_HOUSEHOLD_ID,
    CONF_HOUSEHOLD_LABEL,
    CONF_PANEL_URL,
    CONF_TOKEN,
    CONF_USER_ID,
    CONF_USER_LABEL,
)
from .coordinator import WosmeigeldConfigEntry

TO_REDACT = {
    CONF_TOKEN,
    CONF_BASE_URL,
    CONF_PANEL_URL,
    CONF_HOUSEHOLD_LABEL,
    CONF_USER_LABEL,
    CONF_HOUSEHOLD_ID,
    CONF_USER_ID,
    "title",
    "unique_id",
}


async def async_get_config_entry_diagnostics(
    hass: HomeAssistant, entry: WosmeigeldConfigEntry
) -> dict[str, Any]:
    coordinator = entry.runtime_data
    data = coordinator.data
    result: dict[str, Any] = {
        "entry": async_redact_data(
            {"title": entry.title, "data": dict(entry.data), "options": dict(entry.options)},
            TO_REDACT,
        ),
        "last_update_success": coordinator.last_update_success,
    }
    if data is not None:
        result["status"] = {
            "role": data.status.role,
            "capabilities": sorted(data.status.capabilities),
            "ai_mode": data.status.ai_mode,
            "currency": data.status.currency,
            "server_version": data.status.server_version,
            "integration_version": data.status.integration_version,
        }
        result["sensors_by_category"] = dict(Counter(row.category for row in data.sensors.values()))
        result["sensors_by_kind"] = dict(Counter(row.kind for row in data.sensors.values()))
        result["notifications_by_kind"] = dict(Counter(n.kind for n in data.notifications))
        result["generated_at"] = data.generated_at.isoformat() if data.generated_at else None
    return result
