"""Bounded JSON client for the token-authenticated wosmeigeld bridge API."""

from __future__ import annotations

import json
from collections.abc import Iterable
from typing import Any
from urllib.parse import quote

import aiohttp

from .const import API_ROOT, API_TIMEOUT, INTEGRATION_VERSION, MAX_RESPONSE_BYTES
from .protocol import (
    Changes,
    Snapshot,
    Status,
    TheaRun,
    normalize_url,
    parse_changes,
    parse_login_link,
    parse_options,
    parse_snapshot,
    parse_status,
    parse_thea_run,
    parse_write_result,
    validate_token,
)

# Server error codes that may be surfaced; anything else becomes "http_<status>".
SAFE_ERROR_CODES = frozenset(
    {
        "missing_bearer_token",
        "invalid_token",
        "ha_token_revoked",
        "ha_token_expired",
        "insufficient_scope",
        "ha_member_inactive",
        "household_role_readonly",
        "ha_rate_limited",
        "ha_account_required",
        "ha_account_not_found",
        "ha_category_not_found",
        "ha_ai_disabled",
        "ha_ai_not_configured",
        "ha_ai_unreachable",
        "ha_ai_cloud_consent_required",
        "ha_ai_busy",
        "ha_login_unavailable",
        "ha_login_failed",
        "ha_login_no_email",
        "not_found",
    }
)
_AUTH_CODES = frozenset(
    {
        "missing_bearer_token",
        "invalid_token",
        "ha_token_revoked",
        "ha_token_expired",
        "ha_member_inactive",
    }
)


class BridgeError(Exception):
    """A stable error without HTTP bodies, tokens or request payloads."""

    def __init__(self, code: str, *, status: int | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.status = status

    @property
    def auth_failed(self) -> bool:
        """The credential itself is unusable; a new token is required."""
        return self.status == 401 or self.code in _AUTH_CODES


class WosmeigeldClient:
    """One client for one household- and person-bound token. Never follows redirects."""

    def __init__(
        self,
        session: aiohttp.ClientSession,
        base_url: str,
        token: str,
        *,
        allow_http: bool = False,
        ha_version: str = "unknown",
    ) -> None:
        self._session = session
        self.base_url = normalize_url(base_url, allow_http=allow_http)
        self._token = validate_token(token)
        self._user_agent = (
            f"wosmeigeld-home-assistant/{INTEGRATION_VERSION} HomeAssistant/{ha_version}"
        )

    async def _json(
        self,
        method: str,
        suffix: str,
        *,
        params: list[tuple[str, str]] | None = None,
        payload: dict[str, Any] | None = None,
        request_timeout: float = API_TIMEOUT,
    ) -> dict[str, Any]:
        # The suffix is always a code-defined route, never a URL from the peer.
        url = f"{self.base_url}{API_ROOT}{suffix}"
        try:
            async with self._session.request(
                method,
                url,
                params=params,
                json=payload,
                headers={
                    "Authorization": f"Bearer {self._token}",
                    "Accept": "application/json",
                    "User-Agent": self._user_agent,
                },
                timeout=aiohttp.ClientTimeout(total=request_timeout),
                allow_redirects=False,
            ) as response:
                if 300 <= response.status < 400:
                    raise BridgeError("redirect_not_allowed", status=response.status)
                raw = bytearray()
                async for chunk in response.content.iter_chunked(65536):
                    raw.extend(chunk)
                    if len(raw) > MAX_RESPONSE_BYTES:
                        raise BridgeError("response_too_large", status=response.status)
                try:
                    result = json.loads(raw) if raw else None
                except (ValueError, UnicodeError):
                    result = None
                    if response.status < 400:
                        raise BridgeError("invalid_response", status=response.status) from None
                if response.status >= 400:
                    detail = result.get("detail") if isinstance(result, dict) else None
                    code = (
                        detail
                        if isinstance(detail, str) and detail in SAFE_ERROR_CODES
                        else f"http_{response.status}"
                    )
                    raise BridgeError(code, status=response.status)
                if not isinstance(result, dict):
                    raise BridgeError("invalid_response", status=response.status)
                return result
        except BridgeError:
            raise
        except TimeoutError:
            raise BridgeError("timeout") from None
        except aiohttp.ClientError:
            raise BridgeError("cannot_connect") from None

    async def status(
        self,
        *,
        expected_household: str | None = None,
        expected_user: str | None = None,
    ) -> Status:
        return parse_status(
            await self._json("GET", "/status"),
            expected_household=expected_household,
            expected_user=expected_user,
        )

    async def changes(self, since: str) -> Changes:
        return parse_changes(await self._json("GET", "/changes", params=[("since", since)]))

    async def snapshot(
        self, *, household_id: str, user_id: str, categories: Iterable[str]
    ) -> Snapshot:
        selected = tuple(categories)
        if not selected:
            # An action-only connection does not fetch finance data at all.
            status = await self.status(expected_household=household_id, expected_user=user_id)
            return Snapshot(status, None, {}, ())
        raw = await self._json("GET", "/snapshot", params=[("category", c) for c in selected])
        return parse_snapshot(
            raw,
            expected_household=household_id,
            expected_user=user_id,
            categories=selected,
        )

    async def add_expense(self, payload: dict[str, Any]) -> dict[str, Any]:
        return parse_write_result(await self._json("POST", "/expenses", payload=payload))

    async def add_note(self, payload: dict[str, Any]) -> dict[str, Any]:
        return parse_write_result(await self._json("POST", "/notes", payload=payload))

    async def options(self) -> dict[str, list[dict[str, str | None]]]:
        return parse_options(await self._json("GET", "/options"))

    async def thea_ask(self, payload: dict[str, Any]) -> TheaRun:
        return parse_thea_run(await self._json("POST", "/thea/ask", payload=payload))

    async def thea_report(self, payload: dict[str, Any]) -> TheaRun:
        return parse_thea_run(
            await self._json("POST", "/thea/report", payload=payload, request_timeout=90)
        )

    async def thea_run(self, run_id: str) -> TheaRun:
        return parse_thea_run(await self._json("GET", f"/thea/runs/{quote(run_id, safe='')}"))

    async def login_link(self) -> tuple[str, str]:
        """Hashed one-time code and its type for the sidebar panel (scope ``ha.login``)."""
        return parse_login_link(await self._json("POST", "/login-link"))
