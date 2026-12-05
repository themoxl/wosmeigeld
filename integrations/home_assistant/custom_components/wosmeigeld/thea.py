"""Shared Thea helpers for services and the Assist conversation agent.

Thea answers run asynchronously in wosmeigeld's worker. Home Assistant polls the
run until it is final. Questions and answers are never logged or stored in states.
"""

from __future__ import annotations

import time
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError

from . import coordinator as coordinator_module
from .client import BridgeError
from .const import DOMAIN, EVENT_THEA_ANSWER, THEA_POLL_INTERVAL, THEA_TIMEOUT
from .coordinator import WosmeigeldCoordinator
from .protocol import ProtocolError, Status, TheaRun

_AI_MODE_ERRORS = {
    "no_scope": "ai_no_scope",
    "disabled": "ai_disabled",
    "not_configured": "ai_not_configured",
    "unreachable": "ai_unreachable",
    "cloud_consent_required": "ai_cloud_consent_required",
}
_AI_ERROR_CODES = {
    "ha_ai_disabled": "ai_disabled",
    "ha_ai_not_configured": "ai_not_configured",
    "ha_ai_unreachable": "ai_unreachable",
    "ha_ai_cloud_consent_required": "ai_cloud_consent_required",
    "ha_ai_busy": "ai_busy",
}


def error(key: str, *, validation: bool = False, **placeholders: str) -> HomeAssistantError:
    cls = ServiceValidationError if validation else HomeAssistantError
    return cls(
        translation_domain=DOMAIN,
        translation_key=key,
        translation_placeholders=placeholders or None,
    )


def safe_error(err: BridgeError | ProtocolError, base_url: str) -> HomeAssistantError:
    """Map known failures to translated messages; never copy server bodies into logs."""
    if isinstance(err, ProtocolError):
        if str(err) == "identity_changed":
            return error("auth_failed")
        return error("invalid_response")
    if err.code in _AI_ERROR_CODES:
        return error(_AI_ERROR_CODES[err.code], url=f"{base_url}/einstellungen?tab=ki")
    if err.code == "ha_rate_limited" or err.status == 429:
        return error("rate_limited")
    if err.code == "ha_account_required":
        return error("account_required", validation=True)
    if err.code == "ha_account_not_found":
        return error("account_not_found", validation=True)
    if err.code == "ha_category_not_found":
        return error("category_not_found", validation=True)
    if err.code in ("insufficient_scope", "household_role_readonly"):
        return error("missing_scope", validation=True)
    if err.auth_failed:
        return error("auth_failed")
    if err.status in (400, 404, 409, 422):
        return error("rejected", validation=True)
    if err.code == "timeout":
        return error("timeout")
    return error("request_failed")


def ensure_ai_ready(status: Status, base_url: str) -> None:
    if status.ai_mode == "ready":
        return
    key = _AI_MODE_ERRORS.get(status.ai_mode, "ai_unreachable")
    raise error(key, url=f"{base_url}/einstellungen?tab=ki")


async def async_wait_for_run(
    coordinator: WosmeigeldCoordinator, run: TheaRun, *, max_seconds: float = THEA_TIMEOUT
) -> TheaRun:
    """Poll a Thea run until it is final; a timeout returns the last known state."""
    deadline = time.monotonic() + max_seconds
    while not run.final and run.run_id is not None and time.monotonic() < deadline:
        await coordinator_module.async_sleep(THEA_POLL_INTERVAL)
        try:
            run = await coordinator.client.thea_run(run.run_id)
        except BridgeError as err:
            if err.status == 404 or err.auth_failed:
                raise safe_error(err, coordinator.client.base_url) from None
            # Transient network problems: keep waiting until the deadline.
            continue
        except ProtocolError as err:
            raise safe_error(err, coordinator.client.base_url) from None
    return run


def fire_answer(
    hass: HomeAssistant,
    coordinator: WosmeigeldCoordinator,
    run: TheaRun,
    *,
    question: str | None,
    kind: str = "question",
) -> None:
    data: dict[str, Any] = {
        "config_entry_id": coordinator.config_entry.entry_id,
        "kind": kind,
        "question": question,
        **run.as_response(coordinator.client.base_url),
    }
    hass.bus.async_fire(EVENT_THEA_ANSWER, data)


async def async_follow_run(
    hass: HomeAssistant,
    coordinator: WosmeigeldCoordinator,
    run: TheaRun,
    *,
    question: str | None,
    kind: str = "question",
) -> None:
    """Background task for wait=false: fire the answer event when the run is final."""
    try:
        final = await async_wait_for_run(coordinator, run)
    except HomeAssistantError:
        return
    if final.final:
        fire_answer(hass, coordinator, final, question=question, kind=kind)
