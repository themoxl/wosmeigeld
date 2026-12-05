"""Manual synchronisation button."""

from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .coordinator import WosmeigeldConfigEntry, WosmeigeldCoordinator
from .entity import WosmeigeldEntity

PARALLEL_UPDATES = 1


async def async_setup_entry(
    hass: HomeAssistant,
    entry: WosmeigeldConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    async_add_entities([SyncButton(entry.runtime_data, entry)])


class SyncButton(WosmeigeldEntity, ButtonEntity):
    _attr_translation_key = "sync_now"
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, coordinator: WosmeigeldCoordinator, entry: WosmeigeldConfigEntry) -> None:
        super().__init__(
            coordinator, entry, platform="button", key="sync_now", object_id="synchronisieren"
        )

    @property
    def available(self) -> bool:
        return True

    async def async_press(self) -> None:
        await self.coordinator.async_refresh()
