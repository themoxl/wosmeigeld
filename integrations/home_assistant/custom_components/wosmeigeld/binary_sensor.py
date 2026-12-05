"""Warning flags from wosmeigeld and the diagnostic connection state."""

from __future__ import annotations

from typing import Any

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
)
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import FLAG_TRANSLATION_KEYS
from .coordinator import WosmeigeldConfigEntry, WosmeigeldCoordinator
from .entity import WosmeigeldEntity
from .protocol import SensorValue, safe_link

PARALLEL_UPDATES = 0
_PROBLEM_FLAGS = frozenset({"budget_exceeded_any", "forecast_warning"})


async def async_setup_entry(
    hass: HomeAssistant,
    entry: WosmeigeldConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data
    async_add_entities([ConnectionSensor(coordinator, entry)])
    known: set[str] = set()

    @callback
    def sync_entities() -> None:
        if coordinator.data is None:
            return
        entities = []
        for key, row in coordinator.data.sensors.items():
            if row.kind == "flag" and key not in known:
                known.add(key)
                entities.append(FlagSensor(coordinator, entry, row))
        if entities:
            async_add_entities(entities)

    sync_entities()
    entry.async_on_unload(coordinator.async_add_listener(sync_entities))


class FlagSensor(WosmeigeldEntity, BinarySensorEntity):
    """On while wosmeigeld reports the condition (budget exceeded, payment due, ...)."""

    def __init__(
        self,
        coordinator: WosmeigeldCoordinator,
        entry: WosmeigeldConfigEntry,
        row: SensorValue,
    ) -> None:
        super().__init__(
            coordinator,
            entry,
            platform="binary_sensor",
            key=row.key,
            object_id=row.object_id,
        )
        if row.translation_key in FLAG_TRANSLATION_KEYS:
            self._attr_translation_key = row.translation_key
        else:
            self._attr_name = row.name
            self._attr_icon = row.icon
        if row.translation_key in _PROBLEM_FLAGS:
            self._attr_device_class = BinarySensorDeviceClass.PROBLEM

    @property
    def _row(self) -> SensorValue | None:
        if self.coordinator.data is None:
            return None
        row = self.coordinator.data.sensors.get(self._key)
        return row if row is not None and row.kind == "flag" else None

    @property
    def available(self) -> bool:
        return super().available and self._row is not None

    @property
    def is_on(self) -> bool | None:
        row = self._row
        return row.value if row is not None and isinstance(row.value, bool) else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        row = self._row
        if row is None:
            return {}
        attributes: dict[str, Any] = dict(row.attributes)
        attributes["category"] = row.category
        if (link := safe_link(self.coordinator.client.base_url, row.path)) is not None:
            attributes["source_url"] = link
        return attributes


class ConnectionSensor(WosmeigeldEntity, BinarySensorEntity):
    """Connection state, also for an action-only setup without finance sensors."""

    _attr_translation_key = "connection"
    _attr_entity_category = EntityCategory.DIAGNOSTIC
    _attr_device_class = BinarySensorDeviceClass.CONNECTIVITY

    def __init__(self, coordinator: WosmeigeldCoordinator, entry: WosmeigeldConfigEntry) -> None:
        super().__init__(
            coordinator,
            entry,
            platform="binary_sensor",
            key="connection",
            object_id="verbindung",
        )

    @property
    def available(self) -> bool:
        return True

    @property
    def is_on(self) -> bool:
        return self.coordinator.last_update_success

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        data = self.coordinator.data
        if data is None:
            return {}
        return {
            "capabilities": sorted(data.status.capabilities),
            "role": data.status.role,
            "token_name": data.status.token_name,
            "server_version": data.status.server_version,
            "last_snapshot": data.generated_at.isoformat() if data.generated_at else None,
        }
