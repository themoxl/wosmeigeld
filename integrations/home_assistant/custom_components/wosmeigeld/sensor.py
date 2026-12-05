"""Finance sensors created dynamically from the granted and selected categories."""

from __future__ import annotations

from datetime import date, datetime
from typing import Any

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorStateClass,
)
from homeassistant.const import PERCENTAGE, EntityCategory
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import (
    AI_MODES,
    DYNAMIC_TRANSLATION_KEYS,
    FORECAST_STATES,
    SCOPE_THEA,
    SENSOR_TRANSLATION_KEYS,
)
from .coordinator import WosmeigeldConfigEntry, WosmeigeldCoordinator
from .entity import WosmeigeldEntity
from .protocol import SensorValue, safe_link

PARALLEL_UPDATES = 0


async def async_setup_entry(
    hass: HomeAssistant,
    entry: WosmeigeldConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data
    known: set[str] = set()

    @callback
    def sync_entities() -> None:
        if coordinator.data is None:
            return
        entities: list[SensorEntity] = []
        for key, row in coordinator.data.sensors.items():
            if row.kind != "flag" and key not in known:
                known.add(key)
                entities.append(WosmeigeldSensor(coordinator, entry, row))
        if "__thea" not in known and coordinator.data.status.has(SCOPE_THEA):
            known.add("__thea")
            entities.append(TheaStatusSensor(coordinator, entry))
        if entities:
            async_add_entities(entities)

    sync_entities()
    entry.async_on_unload(coordinator.async_add_listener(sync_entities))


class WosmeigeldSensor(WosmeigeldEntity, SensorEntity):
    """A figure from wosmeigeld; texts and lists stay small, reports never go into states."""

    # Lists are useful on the dashboard but would bloat the long-term history.
    _unrecorded_attributes = frozenset(
        {
            "items",
            "list",
            "series",
            "monthly",
            "months",
            "top_categories",
            "categories",
            "payments",
            "notes",
            "warnings",
            "accounts",
            "goals",
            "pots",
            "contracts",
            "by_type",
        }
    )

    def __init__(
        self,
        coordinator: WosmeigeldCoordinator,
        entry: WosmeigeldConfigEntry,
        row: SensorValue,
    ) -> None:
        super().__init__(
            coordinator, entry, platform="sensor", key=row.key, object_id=row.object_id
        )
        self._kind = row.kind
        self._enum = row.kind == "text" and row.translation_key == "forecast_status"
        known = row.translation_key in SENSOR_TRANSLATION_KEYS
        dynamic = row.translation_key in DYNAMIC_TRANSLATION_KEYS
        if known and (not dynamic or row.placeholder):
            self._attr_translation_key = row.translation_key
            if dynamic:
                self._attr_translation_placeholders = {"name": row.placeholder or ""}
        else:
            self._attr_name = row.name
            self._attr_icon = row.icon
        currency = coordinator.data.status.currency if coordinator.data else "EUR"
        if row.kind == "money":
            self._attr_device_class = SensorDeviceClass.MONETARY
            self._attr_state_class = SensorStateClass.TOTAL
            self._attr_native_unit_of_measurement = currency
            self._attr_suggested_display_precision = 2
        elif row.kind == "percent":
            self._attr_state_class = SensorStateClass.MEASUREMENT
            self._attr_native_unit_of_measurement = PERCENTAGE
            self._attr_suggested_display_precision = 1
        elif row.kind == "count":
            self._attr_state_class = SensorStateClass.MEASUREMENT
        elif row.kind == "number":
            self._attr_state_class = SensorStateClass.MEASUREMENT
            self._attr_native_unit_of_measurement = row.unit
            self._attr_suggested_display_precision = 1
        elif row.kind == "date":
            self._attr_device_class = SensorDeviceClass.DATE
        elif row.kind == "timestamp":
            self._attr_device_class = SensorDeviceClass.TIMESTAMP
        elif self._enum:
            self._attr_device_class = SensorDeviceClass.ENUM
            self._attr_options = list(FORECAST_STATES)

    @property
    def _row(self) -> SensorValue | None:
        if self.coordinator.data is None:
            return None
        row = self.coordinator.data.sensors.get(self._key)
        return row if row is not None and row.kind == self._kind else None

    @property
    def available(self) -> bool:
        return super().available and self._row is not None

    @property
    def native_value(self) -> Any:
        row = self._row
        if row is None:
            return None
        value = row.value
        if self._kind == "date":
            return value if isinstance(value, date) and not isinstance(value, datetime) else None
        if self._kind == "timestamp":
            return value if isinstance(value, datetime) else None
        if self._enum:
            return value if value in FORECAST_STATES else None
        if self._kind == "money" and isinstance(value, (int, float)):
            return round(float(value), 2)
        return value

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


class TheaStatusSensor(WosmeigeldEntity, SensorEntity):
    """Whether Thea can answer from Home Assistant; never stores questions or answers."""

    _attr_translation_key = "thea_status"
    _attr_device_class = SensorDeviceClass.ENUM
    _attr_options = list(AI_MODES)
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, coordinator: WosmeigeldCoordinator, entry: WosmeigeldConfigEntry) -> None:
        super().__init__(
            coordinator, entry, platform="sensor", key="thea_status", object_id="thea_status"
        )

    @property
    def native_value(self) -> str | None:
        if self.coordinator.data is None:
            return None
        mode = self.coordinator.data.status.ai_mode
        return mode if mode in AI_MODES else None
