"""Explicit actions. Polling never writes and never calls Thea.

Every call is limited by the token's household, person and current permissions in
wosmeigeld. Writes additionally need the Home Assistant option "allow write
actions"; calls by a Home Assistant user require an administrator. No payment or
bank transfer can be triggered: add_expense only records a booking.
Questions, answers, notes and expense texts are never logged.
"""

from __future__ import annotations

import uuid
from typing import Any

import voluptuous as vol
from homeassistant.components import persistent_notification
from homeassistant.config_entries import ConfigEntryState
from homeassistant.const import ATTR_CONFIG_ENTRY_ID
from homeassistant.core import HomeAssistant, ServiceCall, SupportsResponse, callback
from homeassistant.helpers import config_validation as cv

from .client import BridgeError
from .const import (
    CONF_ALLOW_WRITE,
    DOMAIN,
    REPORT_PERIODS,
    SCOPE_THEA,
    SCOPE_WRITE_EXPENSE,
    SCOPE_WRITE_NOTE,
)
from .coordinator import WosmeigeldCoordinator
from .protocol import MONTH_PATTERN, ProtocolError, Status, TheaRun
from .thea import (
    async_follow_run,
    async_wait_for_run,
    ensure_ai_ready,
    error,
    fire_answer,
    safe_error,
)

_ENTRY = {vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string}
_TEXT_160 = vol.All(cv.string, vol.Length(min=1, max=160))
# Eigene Kennung einer Automation: derselbe Wert legt nichts doppelt an
# (z. B. doppelt gelesener NFC-Tag). Ohne Angabe gilt jeder Aufruf als neu.
_REQUEST_ID = vol.Match(r"^[A-Za-z0-9_.:-]{1,64}$")


async def _coordinator(hass: HomeAssistant, call: ServiceCall) -> WosmeigeldCoordinator:
    entry_id = call.data.get(ATTR_CONFIG_ENTRY_ID)
    if entry_id:
        entry = hass.config_entries.async_get_entry(entry_id)
        if entry is None or entry.domain != DOMAIN:
            raise error("entry_not_found", validation=True)
    else:
        loaded = [
            e
            for e in hass.config_entries.async_entries(DOMAIN)
            if e.state is ConfigEntryState.LOADED
        ]
        if not loaded:
            raise error("entry_not_found", validation=True)
        if len(loaded) > 1:
            raise error("entry_required", validation=True)
        entry = loaded[0]
    if entry.state is not ConfigEntryState.LOADED or not isinstance(
        getattr(entry, "runtime_data", None), WosmeigeldCoordinator
    ):
        raise error("entry_not_loaded", validation=True)
    return entry.runtime_data


async def _require_admin(hass: HomeAssistant, call: ServiceCall) -> None:
    if call.context.user_id is None:
        return  # Automations and scripts configured by an administrator.
    user = await hass.auth.async_get_user(call.context.user_id)
    if user is None or not user.is_admin:
        raise error("admin_required", validation=True)


async def _live_status(coordinator: WosmeigeldCoordinator, *scopes: str) -> Status:
    """Check the token's current permissions instead of trusting cached capabilities."""
    try:
        status = await coordinator.client.status(
            expected_household=coordinator.household_id,
            expected_user=coordinator.user_id,
        )
    except (BridgeError, ProtocolError) as err:
        raise safe_error(err, coordinator.client.base_url) from None
    if not status.has(*scopes):
        raise error("missing_scope", validation=True, scopes=", ".join(scopes))
    return status


def _require_write_option(coordinator: WosmeigeldCoordinator) -> None:
    if not coordinator.config_entry.options.get(CONF_ALLOW_WRITE, False):
        raise error("write_not_enabled", validation=True)


def _thea_response(coordinator: WosmeigeldCoordinator, run: TheaRun) -> dict[str, Any]:
    return run.as_response(coordinator.client.base_url)


@callback
def async_setup_services(hass: HomeAssistant) -> None:
    """Register once per domain; every call targets one configuration entry."""
    if hass.services.has_service(DOMAIN, "refresh"):
        return

    async def refresh(call: ServiceCall) -> None:
        coordinator = await _coordinator(hass, call)
        await coordinator.async_refresh()

    async def add_expense(call: ServiceCall) -> dict[str, Any] | None:
        await _require_admin(hass, call)
        coordinator = await _coordinator(hass, call)
        _require_write_option(coordinator)
        await _live_status(coordinator, SCOPE_WRITE_EXPENSE)
        data = call.data
        payload: dict[str, Any] = {
            "amount": round(float(data["amount"]), 2),
            "kind": "income" if data.get("income") else "expense",
            "description": data["description"].strip(),
            "request_id": data.get("request_id") or uuid.uuid4().hex,
        }
        for field, remote in (("account", "account"), ("category", "category"), ("note", "note")):
            if (value := data.get(field)) and str(value).strip():
                payload[remote] = str(value).strip()
        if data.get("date"):
            payload["booked_date"] = data["date"].isoformat()
        try:
            result = await coordinator.client.add_expense(payload)
        except (BridgeError, ProtocolError) as err:
            raise safe_error(err, coordinator.client.base_url) from None
        await coordinator.async_request_refresh()
        return result if call.return_response else None

    async def add_note(call: ServiceCall) -> dict[str, Any] | None:
        await _require_admin(hass, call)
        coordinator = await _coordinator(hass, call)
        _require_write_option(coordinator)
        await _live_status(coordinator, SCOPE_WRITE_NOTE)
        text = call.data["text"].strip()
        if not text:
            raise error("empty_text", validation=True)
        try:
            result = await coordinator.client.add_note(
                {"text": text, "request_id": call.data.get("request_id") or uuid.uuid4().hex}
            )
        except (BridgeError, ProtocolError) as err:
            raise safe_error(err, coordinator.client.base_url) from None
        await coordinator.async_request_refresh()
        return result if call.return_response else None

    async def get_options(call: ServiceCall) -> dict[str, Any]:
        await _require_admin(hass, call)
        coordinator = await _coordinator(hass, call)
        await _live_status(coordinator, SCOPE_WRITE_EXPENSE)
        try:
            return await coordinator.client.options()
        except (BridgeError, ProtocolError) as err:
            raise safe_error(err, coordinator.client.base_url) from None

    async def ask_thea(call: ServiceCall) -> dict[str, Any] | None:
        await _require_admin(hass, call)
        coordinator = await _coordinator(hass, call)
        status = await _live_status(coordinator, SCOPE_THEA)
        ensure_ai_ready(status, coordinator.client.base_url)
        question = call.data["question"].strip()
        if not question:
            raise error("empty_text", validation=True)
        try:
            run = await coordinator.client.thea_ask(
                {"question": question, "wait_seconds": 0, "request_id": uuid.uuid4().hex}
            )
        except (BridgeError, ProtocolError) as err:
            raise safe_error(err, coordinator.client.base_url) from None
        if not call.data.get("wait", True):
            if run.final:
                fire_answer(hass, coordinator, run, question=question)
            else:
                coordinator.config_entry.async_create_background_task(
                    hass,
                    async_follow_run(hass, coordinator, run, question=question),
                    f"{DOMAIN} thea run",
                )
            return _thea_response(coordinator, run) if call.return_response else None
        run = await async_wait_for_run(coordinator, run)
        if run.final:
            fire_answer(hass, coordinator, run, question=question)
        else:
            coordinator.config_entry.async_create_background_task(
                hass,
                async_follow_run(hass, coordinator, run, question=question),
                f"{DOMAIN} thea run",
            )
        return _thea_response(coordinator, run) if call.return_response else None

    async def create_report(call: ServiceCall) -> dict[str, Any] | None:
        await _require_admin(hass, call)
        coordinator = await _coordinator(hass, call)
        use_ai = bool(call.data.get("use_ai", False))
        status = await _live_status(coordinator, *((SCOPE_THEA,) if use_ai else ()))
        if use_ai:
            ensure_ai_ready(status, coordinator.client.base_url)
        payload: dict[str, Any] = {
            "period": call.data.get("period", "month"),
            "use_ai": use_ai,
            "wait_seconds": 0,
        }
        if call.data.get("month"):
            payload["month"] = call.data["month"]
        try:
            run = await coordinator.client.thea_report(payload)
        except (BridgeError, ProtocolError) as err:
            raise safe_error(err, coordinator.client.base_url) from None
        run = await async_wait_for_run(coordinator, run)
        if run.run_id is not None and run.final:
            fire_answer(hass, coordinator, run, question=None, kind="report")
        if run.status == "done" and run.text and call.data.get("notify", False):
            persistent_notification.async_create(
                hass,
                run.text,
                title="wosmeigeld · Finanzbericht",
                notification_id=f"{DOMAIN}_report_{coordinator.config_entry.entry_id}",
            )
        if run.status in ("failed", "cancelled"):
            raise error("ai_failed")
        return _thea_response(coordinator, run) if call.return_response else None

    hass.services.async_register(DOMAIN, "refresh", refresh, schema=vol.Schema(_ENTRY))
    hass.services.async_register(
        DOMAIN,
        "add_expense",
        add_expense,
        schema=vol.Schema(
            {
                **_ENTRY,
                vol.Required("amount"): vol.All(
                    vol.Coerce(float), vol.Range(min=0.01, max=1_000_000)
                ),
                vol.Required("description"): _TEXT_160,
                vol.Optional("account"): vol.All(cv.string, vol.Length(max=160)),
                vol.Optional("category"): vol.All(cv.string, vol.Length(max=160)),
                vol.Optional("date"): cv.date,
                vol.Optional("note"): vol.All(cv.string, vol.Length(max=500)),
                vol.Optional("income", default=False): cv.boolean,
                vol.Optional("request_id"): _REQUEST_ID,
            }
        ),
        supports_response=SupportsResponse.OPTIONAL,
    )
    hass.services.async_register(
        DOMAIN,
        "add_note",
        add_note,
        schema=vol.Schema(
            {
                **_ENTRY,
                vol.Required("text"): vol.All(cv.string, vol.Length(min=1, max=2000)),
                vol.Optional("request_id"): _REQUEST_ID,
            }
        ),
        supports_response=SupportsResponse.OPTIONAL,
    )
    hass.services.async_register(
        DOMAIN,
        "get_options",
        get_options,
        schema=vol.Schema(_ENTRY),
        supports_response=SupportsResponse.ONLY,
    )
    hass.services.async_register(
        DOMAIN,
        "ask_thea",
        ask_thea,
        schema=vol.Schema(
            {
                **_ENTRY,
                vol.Required("question"): vol.All(cv.string, vol.Length(min=1, max=2000)),
                vol.Optional("wait", default=True): cv.boolean,
            }
        ),
        supports_response=SupportsResponse.OPTIONAL,
    )
    hass.services.async_register(
        DOMAIN,
        "create_report",
        create_report,
        schema=vol.Schema(
            {
                **_ENTRY,
                vol.Optional("period", default="month"): vol.In(REPORT_PERIODS),
                vol.Optional("month"): vol.Match(MONTH_PATTERN),
                vol.Optional("use_ai", default=False): cv.boolean,
                vol.Optional("notify", default=False): cv.boolean,
            }
        ),
        supports_response=SupportsResponse.OPTIONAL,
    )
