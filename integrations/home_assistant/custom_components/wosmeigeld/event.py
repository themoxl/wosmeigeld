"""One event entity that fires for every new wosmeigeld notice (budget, payment, forecast ...)."""

from __future__ import annotations

from homeassistant.components.event import EventEntity
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import NOTIFICATION_KINDS
from .coordinator import WosmeigeldConfigEntry, WosmeigeldCoordinator
from .entity import WosmeigeldEntity
from .protocol import Notification

PARALLEL_UPDATES = 0


async def async_setup_entry(
    hass: HomeAssistant,
    entry: WosmeigeldConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    async_add_entities([NotificationEvent(entry.runtime_data, entry)])


class NotificationEvent(WosmeigeldEntity, EventEntity):
    """The state is the time of the latest new notice; the kind is the event type."""

    _attr_translation_key = "notification"
    _attr_event_types = list(NOTIFICATION_KINDS)

    def __init__(self, coordinator: WosmeigeldCoordinator, entry: WosmeigeldConfigEntry) -> None:
        super().__init__(
            coordinator, entry, platform="event", key="notification", object_id="hinweise"
        )

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self.async_on_remove(
            self.coordinator.async_add_notification_listener(self._handle_notification)
        )

    @callback
    def _handle_notification(self, notification: Notification) -> None:
        self._trigger_event(
            notification.kind,
            {
                "notification_id": notification.id,
                "severity": notification.severity,
                "title": notification.title,
                "message": notification.message,
                "amount": notification.amount,
                "at": notification.at.isoformat() if notification.at else None,
                "url": (
                    f"{self.coordinator.client.base_url}{notification.path}"
                    if notification.path
                    else None
                ),
            },
        )
        self.async_write_ha_state()
