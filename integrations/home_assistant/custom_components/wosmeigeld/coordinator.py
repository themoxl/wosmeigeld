"""Snapshot polling, change watcher and notification events for one connection."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import datetime, timedelta

from awesomeversion import AwesomeVersion, AwesomeVersionException
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers import issue_registry as ir
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.helpers.storage import Store
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .client import BridgeError, WosmeigeldClient
from .const import (
    CONF_CATEGORIES,
    CONF_HOUSEHOLD_ID,
    CONF_PREFIX,
    CONF_SCAN_INTERVAL,
    CONF_SYNC_INTERVAL,
    CONF_USER_ID,
    DEFAULT_PREFIX,
    DEFAULT_SCAN_INTERVAL,
    DEFAULT_SYNC_INTERVAL,
    DOMAIN,
    EVENT_NOTIFICATION,
    INTEGRATION_VERSION,
    MAX_SEEN_NOTIFICATIONS,
)
from .protocol import Notification, ProtocolError, Snapshot

_LOGGER = logging.getLogger(__name__)
STORAGE_VERSION = 1

type WosmeigeldConfigEntry = ConfigEntry[WosmeigeldCoordinator]
NotificationListener = Callable[[Notification], None]


class WosmeigeldCoordinator(DataUpdateCoordinator[Snapshot]):
    """The only polling client of one household/person connection."""

    config_entry: WosmeigeldConfigEntry

    def __init__(
        self,
        hass: HomeAssistant,
        entry: WosmeigeldConfigEntry,
        client: WosmeigeldClient,
    ) -> None:
        super().__init__(
            hass,
            _LOGGER,
            config_entry=entry,
            name=DOMAIN,
            update_interval=timedelta(
                seconds=entry.options.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL)
            ),
        )
        self.client = client
        self.household_id: str = entry.data[CONF_HOUSEHOLD_ID]
        self.user_id: str = entry.data[CONF_USER_ID]
        self.prefix: str = entry.data.get(CONF_PREFIX, DEFAULT_PREFIX)
        self.categories: tuple[str, ...] = tuple(entry.options.get(CONF_CATEGORIES, []))
        self.sync_interval = timedelta(
            seconds=entry.options.get(CONF_SYNC_INTERVAL, DEFAULT_SYNC_INTERVAL)
        )
        self._store: Store[dict[str, list[str]]] = Store(
            hass, STORAGE_VERSION, f"{DOMAIN}.{entry.entry_id}.notifications"
        )
        self._seen: set[str] | None = None
        self._listeners_notification: list[NotificationListener] = []
        self._unsub_watch: CALLBACK_TYPE | None = None
        self._checking = False

    # ------------------------------------------------------------ polling

    async def _async_update_data(self) -> Snapshot:
        try:
            snapshot = await self.client.snapshot(
                household_id=self.household_id,
                user_id=self.user_id,
                categories=self.categories,
            )
        except BridgeError as err:
            if err.auth_failed:
                raise ConfigEntryAuthFailed(
                    "The wosmeigeld token was revoked, expired or lost its access"
                ) from None
            raise UpdateFailed(f"wosmeigeld is unavailable ({err.code})") from None
        except ProtocolError as err:
            if str(err) == "identity_changed":
                raise ConfigEntryAuthFailed(
                    "The wosmeigeld token now belongs to a different household or person"
                ) from None
            raise UpdateFailed("wosmeigeld returned an incompatible response") from None
        await self._async_process_notifications(snapshot)
        self._async_check_version(snapshot.status.integration_version)
        return snapshot

    # ------------------------------------------------------- change watch

    @callback
    def async_start_change_watcher(self) -> CALLBACK_TYPE:
        """Ask the cheap /changes endpoint regularly and refresh only on changes."""
        self._unsub_watch = async_track_time_interval(
            self.hass,
            self._async_check_changes,
            self.sync_interval,
            name=f"{DOMAIN} change watcher",
            cancel_on_shutdown=True,
        )
        return self.async_stop_change_watcher

    @callback
    def async_stop_change_watcher(self) -> None:
        if self._unsub_watch is not None:
            self._unsub_watch()
            self._unsub_watch = None

    async def _async_check_changes(self, _now: datetime | None = None) -> None:
        if self._checking or self.data is None:
            return
        self._checking = True
        try:
            changes = await self.client.changes(self.data.status.change_cursor)
        except BridgeError as err:
            if err.auth_failed:
                # Widerrufen, abgelaufen oder kein Mitglied mehr: nicht weiter
                # alle paar Sekunden anklopfen, sondern einmal regulaer abrufen.
                # Der Abruf scheitert mit ConfigEntryAuthFailed - Home Assistant
                # markiert die Entitaeten als nicht verfuegbar (kein veralteter
                # Kontostand als "aktuell") und bietet "Neu authentifizieren" an.
                # Nach erfolgreicher Neuanmeldung wird der Eintrag neu geladen.
                self.async_stop_change_watcher()
                self._checking = False
                await self.async_refresh()
            else:
                _LOGGER.debug("wosmeigeld change check failed: %s", err.code)
            return
        except ProtocolError:
            _LOGGER.debug("wosmeigeld change check returned an invalid response")
            return
        finally:
            self._checking = False
        if changes.changed:
            await self.async_request_refresh()

    # ------------------------------------------------------ notifications

    @callback
    def async_add_notification_listener(self, listener: NotificationListener) -> CALLBACK_TYPE:
        self._listeners_notification.append(listener)

        @callback
        def remove() -> None:
            if listener in self._listeners_notification:
                self._listeners_notification.remove(listener)

        return remove

    async def _async_process_notifications(self, snapshot: Snapshot) -> None:
        current = {n.id: n for n in snapshot.notifications}
        if self._seen is None:
            stored = await self._store.async_load()
            if stored is None:
                # First snapshot of a new connection: existing notices are not news.
                self._seen = set(list(current)[:MAX_SEEN_NOTIFICATIONS])
                await self._store.async_save({"seen": sorted(self._seen)})
                return
            self._seen = set(stored.get("seen", []))
        new = [n for notification_id, n in current.items() if notification_id not in self._seen]
        if new:
            for notification in new:
                self.hass.bus.async_fire(
                    EVENT_NOTIFICATION,
                    {
                        "config_entry_id": self.config_entry.entry_id,
                        **notification.as_event_data(self.client.base_url),
                    },
                )
                for listener in list(self._listeners_notification):
                    listener(notification)
        # Only currently open notices are remembered: one that disappears and
        # comes back later (e.g. the review inbox fills again) is reported again.
        remembered = set(list(current)[:MAX_SEEN_NOTIFICATIONS])
        if remembered != self._seen:
            self._seen = remembered
            await self._store.async_save({"seen": sorted(remembered)})

    async def async_remove_store(self) -> None:
        await self._store.async_remove()

    # ------------------------------------------------------------ version

    @callback
    def _async_check_version(self, available: str) -> None:
        issue_id = f"integration_outdated_{self.config_entry.entry_id}"
        try:
            outdated = AwesomeVersion(available) > AwesomeVersion(INTEGRATION_VERSION)
        except AwesomeVersionException:
            outdated = False
        if outdated:
            ir.async_create_issue(
                self.hass,
                DOMAIN,
                issue_id,
                is_fixable=False,
                severity=ir.IssueSeverity.WARNING,
                translation_key="integration_outdated",
                translation_placeholders={
                    "installed": INTEGRATION_VERSION,
                    "available": available[:32],
                    "url": f"{self.client.base_url}/einstellungen?tab=homeassistant",
                },
            )
        else:
            ir.async_delete_issue(self.hass, DOMAIN, issue_id)

    async def async_shutdown(self) -> None:
        self.async_stop_change_watcher()
        await super().async_shutdown()


async def async_sleep(seconds: float) -> None:
    """Indirection so tests can speed up polling loops."""
    await asyncio.sleep(seconds)
