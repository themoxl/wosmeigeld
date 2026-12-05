"""Shared entity helpers: device, deterministic entity ids, availability."""

from __future__ import annotations

from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import CONF_HOUSEHOLD_LABEL, DOMAIN
from .coordinator import WosmeigeldConfigEntry, WosmeigeldCoordinator


def device_info(entry: WosmeigeldConfigEntry, coordinator: WosmeigeldCoordinator) -> DeviceInfo:
    status = coordinator.data.status if coordinator.data else None
    label = status.household_label if status else entry.data.get(CONF_HOUSEHOLD_LABEL, "")
    return DeviceInfo(
        identifiers={(DOMAIN, entry.unique_id or entry.entry_id)},
        name=f"wosmeigeld · {label}",
        manufacturer="wosmeigeld",
        model="Haushaltsbuch",
        sw_version=status.server_version if status else None,
        configuration_url=coordinator.client.base_url,
        entry_type=DeviceEntryType.SERVICE,
    )


class WosmeigeldEntity(CoordinatorEntity[WosmeigeldCoordinator]):
    """Base entity: one device per connection, entity id "<platform>.<prefix>_<object_id>"."""

    _attr_has_entity_name = True

    def __init__(
        self,
        coordinator: WosmeigeldCoordinator,
        entry: WosmeigeldConfigEntry,
        *,
        platform: str,
        key: str,
        object_id: str,
    ) -> None:
        super().__init__(coordinator)
        self._key = key
        self._attr_unique_id = f"{entry.unique_id or entry.entry_id}_{key}"
        self._attr_device_info = device_info(entry, coordinator)
        # Requested id for the first registration; renames in HA are respected afterwards.
        self.entity_id = f"{platform}.{coordinator.prefix}_{object_id}"
