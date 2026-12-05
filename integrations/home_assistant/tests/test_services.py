"""Explicit actions: write approvals, Thea answers and reports."""

from __future__ import annotations

from unittest.mock import patch

import pytest
from homeassistant.components import conversation
from homeassistant.core import Context, HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.setup import async_setup_component
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    MockUser,
    async_capture_events,
)
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from custom_components.wosmeigeld.const import DOMAIN, EVENT_THEA_ANSWER

from .conftest import (
    ACCOUNT,
    ALL_READ,
    API,
    RUN_ID,
    make_entry,
    snapshot_json,
    status_json,
)

WRITE_CAPS = [*ALL_READ, "ha.write.expense", "ha.write.note"]
THEA_CAPS = [*ALL_READ, "ha.thea"]


async def _setup(
    hass: HomeAssistant,
    aioclient_mock: AiohttpClientMocker,
    capabilities: list[str],
    ai_mode: str = "no_scope",
    **options,
) -> MockConfigEntry:
    aioclient_mock.get(
        f"{API}/snapshot", json=snapshot_json(capabilities=capabilities, ai_mode=ai_mode)
    )
    aioclient_mock.get(
        f"{API}/status", json=status_json(capabilities=capabilities, ai_mode=ai_mode)
    )
    entry = make_entry(**options)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


def _posts(aioclient_mock: AiohttpClientMocker, suffix: str) -> list:
    return [
        call
        for call in aioclient_mock.mock_calls
        if call[0].lower() == "post" and str(call[1]).endswith(suffix)
    ]


async def test_add_expense_needs_option(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, WRITE_CAPS, allow_write_actions=False)
    with pytest.raises(ServiceValidationError) as err:
        await hass.services.async_call(
            DOMAIN,
            "add_expense",
            {"amount": 4.5, "description": "Bäckerei"},
            blocking=True,
        )
    assert err.value.translation_key == "write_not_enabled"
    assert _posts(aioclient_mock, "/expenses") == []


async def test_add_expense_needs_scope(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, ALL_READ, allow_write_actions=True)
    with pytest.raises(ServiceValidationError) as err:
        await hass.services.async_call(
            DOMAIN, "add_expense", {"amount": 4.5, "description": "Bäckerei"}, blocking=True
        )
    assert err.value.translation_key == "missing_scope"


async def test_add_expense_records_booking(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, WRITE_CAPS, allow_write_actions=True)
    aioclient_mock.post(
        f"{API}/expenses",
        status=201,
        json={
            "id": ACCOUNT,
            "created": True,
            "amount": 4.5,
            "kind": "expense",
            "account_name": "Bargeld",
            "category_name": None,
            "booked_date": "2026-12-05",
            "needs_review": True,
            "path": "/buchungen",
        },
    )
    result = await hass.services.async_call(
        DOMAIN,
        "add_expense",
        {"amount": "4.499", "description": " Bäckerei ", "account": "Bargeld"},
        blocking=True,
        return_response=True,
    )
    assert result["needs_review"] is True
    posts = _posts(aioclient_mock, "/expenses")
    assert len(posts) == 1
    payload = posts[0][2]
    assert payload["amount"] == 4.5
    assert payload["kind"] == "expense"
    assert payload["description"] == "Bäckerei"
    assert payload["account"] == "Bargeld"
    assert len(payload["request_id"]) == 32
    assert "category" not in payload


async def test_add_expense_maps_server_errors(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, WRITE_CAPS, allow_write_actions=True)
    aioclient_mock.post(f"{API}/expenses", status=422, json={"detail": "ha_account_required"})
    with pytest.raises(ServiceValidationError) as err:
        await hass.services.async_call(
            DOMAIN, "add_expense", {"amount": 1, "description": "Kaffee"}, blocking=True
        )
    assert err.value.translation_key == "account_required"


async def test_non_admin_user_is_refused(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, hass_read_only_user: MockUser
) -> None:
    await _setup(hass, aioclient_mock, WRITE_CAPS, allow_write_actions=True)
    user = hass_read_only_user
    with pytest.raises(ServiceValidationError) as err:
        await hass.services.async_call(
            DOMAIN,
            "add_note",
            {"text": "Rechnung kommt noch"},
            blocking=True,
            context=Context(user_id=user.id),
        )
    assert err.value.translation_key == "admin_required"


async def test_add_note(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    await _setup(hass, aioclient_mock, WRITE_CAPS, allow_write_actions=True)
    aioclient_mock.post(
        f"{API}/notes", status=201, json={"id": ACCOUNT, "created": True, "path": "/notizen"}
    )
    await hass.services.async_call(
        DOMAIN, "add_note", {"text": "Rechnung kommt noch"}, blocking=True
    )
    assert _posts(aioclient_mock, "/notes")[0][2]["text"] == "Rechnung kommt noch"


async def test_ask_thea_waits_and_fires_event(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, THEA_CAPS, ai_mode="ready")
    events = async_capture_events(hass, EVENT_THEA_ANSWER)
    aioclient_mock.post(
        f"{API}/thea/ask",
        json={"run_id": RUN_ID, "chat_id": None, "status": "queued", "text": None, "path": None},
    )
    aioclient_mock.get(
        f"{API}/thea/runs/{RUN_ID}",
        json={
            "run_id": RUN_ID,
            "chat_id": None,
            "status": "done",
            "text": "Ihr habt 312 € für Lebensmittel ausgegeben.",
            "path": "/assistent",
        },
    )
    result = await hass.services.async_call(
        DOMAIN,
        "ask_thea",
        {"question": "Wie viel für Lebensmittel?"},
        blocking=True,
        return_response=True,
    )
    assert result["status"] == "done"
    assert result["text"].startswith("Ihr habt")
    assert result["url"] == "https://wosmeigeld.example/assistent"
    await hass.async_block_till_done()
    assert len(events) == 1
    assert events[0].data["question"] == "Wie viel für Lebensmittel?"
    assert events[0].data["run_id"] == RUN_ID


async def test_ask_thea_without_waiting_fires_event_later(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, THEA_CAPS, ai_mode="ready")
    events = async_capture_events(hass, EVENT_THEA_ANSWER)
    aioclient_mock.post(
        f"{API}/thea/ask",
        json={"run_id": RUN_ID, "chat_id": None, "status": "running", "text": None},
    )
    aioclient_mock.get(
        f"{API}/thea/runs/{RUN_ID}",
        json={"run_id": RUN_ID, "status": "done", "text": "Antwort"},
    )
    result = await hass.services.async_call(
        DOMAIN,
        "ask_thea",
        {"question": "Frage", "wait": False},
        blocking=True,
        return_response=True,
    )
    assert result["status"] == "running"
    await hass.async_block_till_done()
    assert len(events) == 1
    assert events[0].data["text"] == "Antwort"


@pytest.mark.parametrize(
    ("ai_mode", "key"),
    [
        ("cloud_consent_required", "ai_cloud_consent_required"),
        ("not_configured", "ai_not_configured"),
        ("disabled", "ai_disabled"),
    ],
)
async def test_ask_thea_respects_ai_mode(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, ai_mode: str, key: str
) -> None:
    await _setup(hass, aioclient_mock, THEA_CAPS, ai_mode=ai_mode)
    with pytest.raises(HomeAssistantError) as err:
        await hass.services.async_call(
            DOMAIN, "ask_thea", {"question": "Frage"}, blocking=True, return_response=True
        )
    assert err.value.translation_key == key
    assert _posts(aioclient_mock, "/thea/ask") == []


async def test_report_without_ai_and_notification(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, ALL_READ)
    aioclient_mock.post(
        f"{API}/thea/report",
        json={"run_id": None, "chat_id": None, "status": "done", "text": "# Bericht\n- Einnahmen"},
    )
    with patch(
        "custom_components.wosmeigeld.services.persistent_notification.async_create"
    ) as create:
        result = await hass.services.async_call(
            DOMAIN,
            "create_report",
            {"period": "previous_month", "notify": True},
            blocking=True,
            return_response=True,
        )
    assert result["text"].startswith("# Bericht")
    payload = _posts(aioclient_mock, "/thea/report")[0][2]
    assert payload == {"period": "previous_month", "use_ai": False, "wait_seconds": 0}
    create.assert_called_once()
    assert create.call_args.args[1].startswith("# Bericht")


async def test_report_with_ai_needs_thea(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, ALL_READ)
    with pytest.raises(ServiceValidationError) as err:
        await hass.services.async_call(
            DOMAIN, "create_report", {"use_ai": True}, blocking=True, return_response=True
        )
    assert err.value.translation_key == "missing_scope"


async def test_entry_selection(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    assert await async_setup_component(hass, DOMAIN, {})
    with pytest.raises(ServiceValidationError) as err:
        await hass.services.async_call(DOMAIN, "refresh", {}, blocking=True)
    assert err.value.translation_key == "entry_not_found"
    entry = await _setup(hass, aioclient_mock, ALL_READ)
    await hass.services.async_call(
        DOMAIN, "refresh", {"config_entry_id": entry.entry_id}, blocking=True
    )
    with pytest.raises(ServiceValidationError):
        await hass.services.async_call(
            DOMAIN, "refresh", {"config_entry_id": "unknown"}, blocking=True
        )


async def test_get_options(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    await _setup(hass, aioclient_mock, WRITE_CAPS)
    aioclient_mock.get(
        f"{API}/options",
        json={
            "accounts": [{"id": ACCOUNT, "name": "Bargeld", "account_type": "cash"}],
            "categories": [{"id": ACCOUNT, "name": "Lebensmittel", "group": "Alltag"}],
        },
    )
    result = await hass.services.async_call(
        DOMAIN, "get_options", {}, blocking=True, return_response=True
    )
    assert result["accounts"][0]["name"] == "Bargeld"
    assert result["categories"][0]["group"] == "Alltag"


async def test_thea_conversation_agent(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, THEA_CAPS, ai_mode="ready")
    aioclient_mock.post(
        f"{API}/thea/ask",
        json={"run_id": RUN_ID, "status": "done", "text": "Noch 120 € im Budget."},
    )
    result = await conversation.async_converse(
        hass, "Wie viel ist noch frei?", None, Context(), agent_id="conversation.wosmeigeld_thea"
    )
    assert result.response.speech["plain"]["speech"] == "Noch 120 € im Budget."


async def test_thea_conversation_agent_reports_cloud_consent(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    await _setup(hass, aioclient_mock, THEA_CAPS, ai_mode="cloud_consent_required")
    result = await conversation.async_converse(
        hass, "Frage", None, Context(), agent_id="conversation.wosmeigeld_thea"
    )
    assert result.response.response_type.value == "error"
    assert _posts(aioclient_mock, "/thea/ask") == []
