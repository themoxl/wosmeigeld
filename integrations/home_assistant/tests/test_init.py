"""Setup, entities, change watcher, notification events and diagnostics."""

from __future__ import annotations

from datetime import timedelta

from homeassistant.components.sensor import SensorDeviceClass, SensorStateClass
from homeassistant.config_entries import ConfigEntryState
from homeassistant.const import ATTR_DEVICE_CLASS, ATTR_UNIT_OF_MEASUREMENT, STATE_UNAVAILABLE
from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import issue_registry as ir
from homeassistant.util import dt as dt_util
from pytest_homeassistant_custom_component.common import (
    async_capture_events,
    async_fire_time_changed,
)
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from custom_components.wosmeigeld.const import DOMAIN, EVENT_NOTIFICATION
from custom_components.wosmeigeld.diagnostics import async_get_config_entry_diagnostics

from .conftest import (
    API,
    NOTIFICATION,
    SENSORS,
    TOKEN,
    make_entry,
    sensor,
    snapshot_json,
)


async def _setup(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, **options):
    entry = make_entry(**options)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


async def test_setup_creates_entities_with_deterministic_ids(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    entry = await _setup(hass, aioclient_mock)
    assert entry.state is ConfigEntryState.LOADED

    liquidity = hass.states.get("sensor.wosmeigeld_liquiditaet")
    assert liquidity is not None
    assert liquidity.state == "2500.5"
    assert liquidity.attributes[ATTR_DEVICE_CLASS] == SensorDeviceClass.MONETARY
    assert liquidity.attributes[ATTR_UNIT_OF_MEASUREMENT] == "EUR"
    assert liquidity.attributes["state_class"] == SensorStateClass.TOTAL
    assert liquidity.attributes["source_url"] == "https://wosmeigeld.example/"
    assert liquidity.attributes["friendly_name"] == "wosmeigeld · Musterhaushalt Liquidity"

    account = hass.states.get("sensor.wosmeigeld_konto_44444444")
    assert account.attributes["friendly_name"] == "wosmeigeld · Musterhaushalt Balance Girokonto"
    assert account.attributes["account_type"] == "checking"

    assert (
        hass.states.get("sensor.wosmeigeld_sparquote_monat").attributes[ATTR_UNIT_OF_MEASUREMENT]
        == "%"
    )
    assert hass.states.get("sensor.wosmeigeld_naechste_zahlung").state == "2026-12-07"
    assert hass.states.get("sensor.wosmeigeld_prognose_status").state == "watch"
    assert (
        hass.states.get("sensor.wosmeigeld_reserve_ohne_einkommen").attributes[
            ATTR_UNIT_OF_MEASUREMENT
        ]
        == "Monate"
    )
    assert hass.states.get("binary_sensor.wosmeigeld_budget_ueberschritten").state == "on"
    assert hass.states.get("binary_sensor.wosmeigeld_verbindung").state == "on"
    assert hass.states.get("button.wosmeigeld_synchronisieren") is not None
    assert hass.states.get("event.wosmeigeld_hinweise") is not None
    # Not granted -> never created; Thea not granted -> no conversation agent.
    assert hass.states.get("sensor.wosmeigeld_nettovermoegen") is None
    assert hass.states.get("conversation.wosmeigeld_thea") is None
    assert hass.states.get("sensor.wosmeigeld_thea_status") is None

    device = dr.async_get(hass).async_get_device(identifiers={(DOMAIN, entry.unique_id)})
    assert device.name == "wosmeigeld · Musterhaushalt"
    assert device.entry_type is dr.DeviceEntryType.SERVICE
    assert device.sw_version == "0.4.0"

    # The snapshot request narrows to the selected categories.
    snapshot_calls = [call for call in aioclient_mock.mock_calls if "snapshot" in str(call[1])]
    assert "category=accounts" in str(snapshot_calls[0][1])
    assert "category=wealth" not in str(snapshot_calls[0][1])


async def test_dynamic_entities_and_disappearing_ones(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    entry = await _setup(hass, aioclient_mock)
    coordinator = entry.runtime_data
    new_account = sensor(
        "account_balance:77777777-7777-4777-8777-777777777777",
        "konto_77777777",
        "account_balance",
        "accounts",
        "money",
        50,
        placeholder="Bargeld",
    )
    remaining = [row for row in SENSORS if not row["key"].startswith("account_balance:")]
    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json(sensors=[*remaining, new_account]))
    await coordinator.async_refresh()
    await hass.async_block_till_done()
    assert hass.states.get("sensor.wosmeigeld_konto_77777777").state == "50.0"
    assert hass.states.get("sensor.wosmeigeld_konto_44444444").state == STATE_UNAVAILABLE


async def test_change_watcher_refreshes_only_on_change(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    await _setup(hass, aioclient_mock)
    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{API}/changes", json={"change_cursor": "abc123", "changed": False})
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=31))
    await hass.async_block_till_done()
    assert [c for c in aioclient_mock.mock_calls if "snapshot" in str(c[1])] == []
    assert "since=abc123" in str(aioclient_mock.mock_calls[0][1])

    changed = [{**row, "value": 10.0} if row["key"] == "liquidity" else row for row in SENSORS]
    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{API}/changes", json={"change_cursor": "def456", "changed": True})
    aioclient_mock.get(
        f"{API}/snapshot", json=snapshot_json(sensors=changed, change_cursor="def456")
    )
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=62))
    await hass.async_block_till_done()
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=75))
    await hass.async_block_till_done()
    assert hass.states.get("sensor.wosmeigeld_liquiditaet").state == "10.0"


async def test_notifications_fire_once_and_not_for_existing(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    events = async_capture_events(hass, EVENT_NOTIFICATION)
    existing = {**NOTIFICATION, "id": "review_pending", "kind": "review_pending"}
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json(notifications=[existing]))
    entry = await _setup(hass, aioclient_mock)
    coordinator = entry.runtime_data
    assert events == []

    aioclient_mock.clear_requests()
    aioclient_mock.get(
        f"{API}/snapshot", json=snapshot_json(notifications=[existing, NOTIFICATION])
    )
    await coordinator.async_refresh()
    await hass.async_block_till_done()
    assert len(events) == 1
    assert events[0].data["kind"] == "budget_exceeded"
    assert events[0].data["config_entry_id"] == entry.entry_id
    assert events[0].data["url"] == "https://wosmeigeld.example/budget"
    event_state = hass.states.get("event.wosmeigeld_hinweise")
    assert event_state.attributes["event_type"] == "budget_exceeded"
    assert event_state.attributes["message"] == NOTIFICATION["message"]

    # Same notice again: no second event.
    await coordinator.async_refresh()
    await hass.async_block_till_done()
    assert len(events) == 1

    # Gone and back again: reported again.
    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json(notifications=[existing]))
    await coordinator.async_refresh()
    aioclient_mock.clear_requests()
    aioclient_mock.get(
        f"{API}/snapshot", json=snapshot_json(notifications=[existing, NOTIFICATION])
    )
    await coordinator.async_refresh()
    await hass.async_block_till_done()
    assert len(events) == 2


async def test_revoked_token_starts_reauth(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", status=401, json={"detail": "ha_token_revoked"})
    entry = make_entry()
    entry.add_to_hass(hass)
    assert not await hass.config_entries.async_setup(entry.entry_id)
    assert entry.state is ConfigEntryState.SETUP_ERROR
    flows = hass.config_entries.flow.async_progress()
    assert any(flow["context"]["source"] == "reauth" for flow in flows)


async def test_revocation_seen_by_watcher_makes_entities_unavailable(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    await _setup(hass, aioclient_mock)
    assert hass.states.get("sensor.wosmeigeld_liquiditaet").state != STATE_UNAVAILABLE

    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{API}/changes", status=401, json={"detail": "ha_token_revoked"})
    aioclient_mock.get(f"{API}/snapshot", status=401, json={"detail": "ha_token_revoked"})
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=31))
    await hass.async_block_till_done()

    # Kein veralteter Kontostand als "aktuell", Verbindung getrennt, Neuanmeldung angeboten.
    assert hass.states.get("sensor.wosmeigeld_liquiditaet").state == STATE_UNAVAILABLE
    assert hass.states.get("binary_sensor.wosmeigeld_verbindung").state == "off"
    flows = hass.config_entries.flow.async_progress()
    assert any(flow["context"]["source"] == "reauth" for flow in flows)

    # Der Waechter klopft danach nicht weiter an.
    calls = len(aioclient_mock.mock_calls)
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=120))
    await hass.async_block_till_done()
    assert len([c for c in aioclient_mock.mock_calls if "changes" in str(c[1])]) == len(
        [c for c in aioclient_mock.mock_calls[:calls] if "changes" in str(c[1])]
    )


async def test_identity_change_starts_reauth(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(
        f"{API}/snapshot",
        json=snapshot_json(user_id="99999999-9999-4999-8999-999999999999"),
    )
    entry = make_entry()
    entry.add_to_hass(hass)
    assert not await hass.config_entries.async_setup(entry.entry_id)
    assert any(
        flow["context"]["source"] == "reauth" for flow in hass.config_entries.flow.async_progress()
    )


async def test_server_down_retries(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", status=502)
    entry = make_entry()
    entry.add_to_hass(hass)
    assert not await hass.config_entries.async_setup(entry.entry_id)
    assert entry.state is ConfigEntryState.SETUP_RETRY


async def test_outdated_integration_creates_repair_issue(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json(integration_version="1.2.0"))
    entry = await _setup(hass, aioclient_mock)
    issue = ir.async_get(hass).async_get_issue(DOMAIN, f"integration_outdated_{entry.entry_id}")
    assert issue is not None
    assert issue.translation_placeholders["available"] == "1.2.0"


async def test_thea_entities_when_granted(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(
        f"{API}/snapshot",
        json=snapshot_json(capabilities=["ha.read", "ha.accounts", "ha.thea"], ai_mode="ready"),
    )
    await _setup(hass, aioclient_mock, categories=["accounts"])
    assert hass.states.get("sensor.wosmeigeld_thea_status").state == "ready"
    assert hass.states.get("conversation.wosmeigeld_thea") is not None


async def test_unload_and_entity_registry(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json())
    entry = await _setup(hass, aioclient_mock)
    registry = er.async_get(hass)
    reg = registry.async_get("sensor.wosmeigeld_kontostand_gesamt")
    assert reg.unique_id == f"{entry.unique_id}_balance_total"
    assert await hass.config_entries.async_unload(entry.entry_id)
    assert entry.state is ConfigEntryState.NOT_LOADED


async def test_diagnostics_redacts_token_and_names(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    aioclient_mock.get(f"{API}/snapshot", json=snapshot_json(notifications=[NOTIFICATION]))
    entry = await _setup(hass, aioclient_mock)
    result = await async_get_config_entry_diagnostics(hass, entry)
    text = str(result)
    assert TOKEN not in text
    assert "Musterhaushalt" not in text
    assert "Alex" not in text
    assert "wosmeigeld.example" not in text
    assert "2500" not in text
    assert result["status"]["capabilities"]
    assert result["notifications_by_kind"] == {"budget_exceeded": 1}
