"""Setup wizard: connect one household/person token, then choose data and intervals."""

from __future__ import annotations

from typing import Any

import voluptuous as vol
from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlow,
)
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.selector import (
    BooleanSelector,
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    SelectSelector,
    SelectSelectorConfig,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)

from . import create_client
from .client import BridgeError
from .const import (
    CONF_ALLOW_HTTP,
    CONF_ALLOW_WRITE,
    CONF_BASE_URL,
    CONF_CATEGORIES,
    CONF_HOUSEHOLD_ID,
    CONF_HOUSEHOLD_LABEL,
    CONF_PANEL,
    CONF_PANEL_URL,
    CONF_PREFIX,
    CONF_SCAN_INTERVAL,
    CONF_SYNC_INTERVAL,
    CONF_TOKEN,
    CONF_USER_ID,
    CONF_USER_LABEL,
    DEFAULT_PREFIX,
    DEFAULT_SCAN_INTERVAL,
    DEFAULT_SYNC_INTERVAL,
    DOMAIN,
    MAX_SCAN_INTERVAL,
    MAX_SYNC_INTERVAL,
    MIN_SCAN_INTERVAL,
    MIN_SYNC_INTERVAL,
    SCOPE_LOGIN,
    WRITE_SCOPES,
)
from .protocol import (
    ProtocolError,
    Status,
    allowed_categories,
    normalize_url,
    validate_prefix,
    validate_token,
)

_KNOWN_PROTOCOL_ERRORS = frozenset(
    {
        "invalid_url",
        "http_not_confirmed",
        "incompatible_version",
        "invalid_auth",
        "identity_changed",
        "invalid_prefix",
    }
)


def _connection_error(err: Exception) -> str:
    if isinstance(err, ProtocolError):
        code = str(err)
        return code if code in _KNOWN_PROTOCOL_ERRORS else "invalid_response"
    if isinstance(err, BridgeError):
        if err.auth_failed:
            return "invalid_auth"
        if err.code == "insufficient_scope":
            return "missing_read_scope"
        if err.code == "redirect_not_allowed":
            return "redirect_not_allowed"
        if err.code == "ha_rate_limited":
            return "rate_limited"
    return "cannot_connect"


def _used_prefixes(hass: HomeAssistant, exclude_entry_id: str | None = None) -> set[str]:
    return {
        entry.data.get(CONF_PREFIX, DEFAULT_PREFIX)
        for entry in hass.config_entries.async_entries(DOMAIN)
        if entry.entry_id != exclude_entry_id
    }


def _suggested_prefix(hass: HomeAssistant) -> str:
    used = _used_prefixes(hass)
    if DEFAULT_PREFIX not in used:
        return DEFAULT_PREFIX
    number = 2
    while f"{DEFAULT_PREFIX}_{number}" in used:
        number += 1
    return f"{DEFAULT_PREFIX}_{number}"


def _password() -> TextSelector:
    return TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD))


def _seconds(minimum: int, maximum: int) -> NumberSelector:
    return NumberSelector(
        NumberSelectorConfig(
            min=minimum,
            max=maximum,
            step=1,
            mode=NumberSelectorMode.BOX,
            unit_of_measurement="s",
        )
    )


def _data_schema(
    status: Status,
    current: dict[str, Any],
    *,
    prefix: str | None,
    base_url: str,
) -> vol.Schema:
    """Categories, intervals and (if granted) the write switch and the sidebar panel."""
    available = allowed_categories(status.capabilities)
    fields: dict[Any, Any] = {}
    if available:
        selected = current.get(CONF_CATEGORIES)
        default = (
            [c for c in selected if c in available] if selected is not None else list(available)
        )
        fields[vol.Optional(CONF_CATEGORIES, default=default)] = SelectSelector(
            SelectSelectorConfig(options=list(available), multiple=True, translation_key="category")
        )
    if prefix is not None:
        fields[vol.Required(CONF_PREFIX, default=prefix)] = str
    fields[
        vol.Required(
            CONF_SYNC_INTERVAL,
            default=current.get(CONF_SYNC_INTERVAL, DEFAULT_SYNC_INTERVAL),
        )
    ] = _seconds(MIN_SYNC_INTERVAL, MAX_SYNC_INTERVAL)
    fields[
        vol.Required(
            CONF_SCAN_INTERVAL,
            default=current.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL),
        )
    ] = _seconds(MIN_SCAN_INTERVAL, MAX_SCAN_INTERVAL)
    if any(scope in status.capabilities for scope in WRITE_SCOPES):
        fields[vol.Required(CONF_ALLOW_WRITE, default=current.get(CONF_ALLOW_WRITE, False))] = (
            BooleanSelector()
        )
    if SCOPE_LOGIN in status.capabilities:
        fields[vol.Optional(CONF_PANEL, default=current.get(CONF_PANEL, False))] = BooleanSelector()
        fields[vol.Optional(CONF_PANEL_URL, default=current.get(CONF_PANEL_URL) or base_url)] = (
            TextSelector(TextSelectorConfig(type=TextSelectorType.URL))
        )
    return vol.Schema(fields)


def _panel_options(user_input: dict[str, Any], status: Status) -> dict[str, Any]:
    """Sidebar panel only with the explicit ``ha.login`` grant.

    The panel address is the one the *browser* opens - often not the one Home
    Assistant uses (e.g. http://wosmeigeld:8080 internally, an HTTPS name outside).
    """
    if SCOPE_LOGIN not in status.capabilities:
        return {}
    options: dict[str, Any] = {CONF_PANEL: False}
    raw_url = user_input.get(CONF_PANEL_URL)
    if isinstance(raw_url, str) and raw_url.strip():
        try:
            options[CONF_PANEL_URL] = normalize_url(raw_url, allow_http=True)
        except ProtocolError:
            raise ProtocolError("invalid_panel_url") from None
    if user_input.get(CONF_PANEL):
        if CONF_PANEL_URL not in options:
            raise ProtocolError("invalid_panel_url")
        options[CONF_PANEL] = True
    return options


def _options_from_input(user_input: dict[str, Any], status: Status) -> dict[str, Any]:
    available = allowed_categories(status.capabilities)
    selected = user_input.get(CONF_CATEGORIES, [])
    if not isinstance(selected, list) or any(c not in available for c in selected):
        raise ProtocolError("invalid_options")
    sync = int(user_input[CONF_SYNC_INTERVAL])
    scan = int(user_input[CONF_SCAN_INTERVAL])
    if not (
        MIN_SYNC_INTERVAL <= sync <= MAX_SYNC_INTERVAL
        and MIN_SCAN_INTERVAL <= scan <= MAX_SCAN_INTERVAL
    ):
        raise ProtocolError("invalid_options")
    write_granted = any(scope in status.capabilities for scope in WRITE_SCOPES)
    return {
        CONF_CATEGORIES: [c for c in available if c in selected],
        CONF_SYNC_INTERVAL: sync,
        CONF_SCAN_INTERVAL: scan,
        CONF_ALLOW_WRITE: bool(user_input.get(CONF_ALLOW_WRITE, False)) and write_granted,
        **_panel_options(user_input, status),
    }


def _options_error(err: ProtocolError) -> str:
    return "invalid_panel_url" if str(err) == "invalid_panel_url" else "invalid_options"


class WosmeigeldConfigFlow(ConfigFlow, domain=DOMAIN):
    """No finance data is fetched before the user confirmed categories."""

    VERSION = 1

    def __init__(self) -> None:
        self._connection: dict[str, Any] | None = None
        self._status: Status | None = None

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                base_url = normalize_url(
                    user_input[CONF_BASE_URL],
                    allow_http=user_input.get(CONF_ALLOW_HTTP, False),
                )
                token = validate_token(user_input[CONF_TOKEN])
                connection = {
                    CONF_BASE_URL: base_url,
                    CONF_TOKEN: token,
                    CONF_ALLOW_HTTP: bool(user_input.get(CONF_ALLOW_HTTP, False)),
                }
                status = await create_client(self.hass, connection).status()
            except (BridgeError, ProtocolError) as err:
                errors["base"] = _connection_error(err)
            else:
                await self.async_set_unique_id(status.unique_id)
                self._abort_if_unique_id_configured()
                self._connection = {
                    **connection,
                    CONF_HOUSEHOLD_ID: status.household_id,
                    CONF_HOUSEHOLD_LABEL: status.household_label,
                    CONF_USER_ID: status.user_id,
                    CONF_USER_LABEL: status.user_label,
                }
                self._status = status
                return await self.async_step_data()
        current = user_input or {}
        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema(
                {
                    vol.Required(
                        CONF_BASE_URL, default=current.get(CONF_BASE_URL, "")
                    ): TextSelector(TextSelectorConfig(type=TextSelectorType.URL)),
                    vol.Required(CONF_TOKEN): _password(),
                    vol.Optional(
                        CONF_ALLOW_HTTP, default=current.get(CONF_ALLOW_HTTP, False)
                    ): BooleanSelector(),
                }
            ),
            errors=errors,
        )

    async def async_step_data(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if self._connection is None or self._status is None:
            return await self.async_step_user()
        status = self._status
        errors: dict[str, str] = {}
        prefix = _suggested_prefix(self.hass)
        if user_input is not None:
            try:
                prefix = validate_prefix(user_input.get(CONF_PREFIX, ""))
                if prefix in _used_prefixes(self.hass):
                    raise ProtocolError("prefix_in_use")
                options = _options_from_input(user_input, status)
            except ProtocolError as err:
                errors["base"] = (
                    str(err)
                    if str(err) in ("invalid_prefix", "prefix_in_use")
                    else _options_error(err)
                )
                prefix = str(user_input.get(CONF_PREFIX, prefix))
            else:
                return self.async_create_entry(
                    title=f"{status.household_label} ({status.user_label})",
                    data={**self._connection, CONF_PREFIX: prefix},
                    options=options,
                )
        return self.async_show_form(
            step_id="data",
            data_schema=_data_schema(
                status,
                user_input or {},
                prefix=prefix,
                base_url=self._connection[CONF_BASE_URL],
            ),
            errors=errors,
            description_placeholders={
                "household": status.household_label,
                "person": status.user_label,
                "role": status.role,
                "token": status.token_name,
            },
        )

    async def async_step_reauth(self, entry_data: dict[str, Any]) -> ConfigFlowResult:
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        entry = self._get_reauth_entry()
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                token = validate_token(user_input[CONF_TOKEN])
                status = await create_client(self.hass, {**entry.data, CONF_TOKEN: token}).status(
                    expected_household=entry.data[CONF_HOUSEHOLD_ID],
                    expected_user=entry.data[CONF_USER_ID],
                )
            except (BridgeError, ProtocolError) as err:
                errors["base"] = _connection_error(err)
            else:
                return self.async_update_reload_and_abort(
                    entry,
                    data_updates={
                        CONF_TOKEN: token,
                        CONF_HOUSEHOLD_LABEL: status.household_label,
                        CONF_USER_LABEL: status.user_label,
                    },
                )
        return self.async_show_form(
            step_id="reauth_confirm",
            data_schema=vol.Schema({vol.Required(CONF_TOKEN): _password()}),
            errors=errors,
            description_placeholders={
                "household": entry.data.get(CONF_HOUSEHOLD_LABEL, ""),
                "person": entry.data.get(CONF_USER_LABEL, ""),
            },
        )

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        entry = self._get_reconfigure_entry()
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                base_url = normalize_url(
                    user_input[CONF_BASE_URL],
                    allow_http=user_input.get(CONF_ALLOW_HTTP, False),
                )
                data = {
                    **entry.data,
                    CONF_BASE_URL: base_url,
                    CONF_ALLOW_HTTP: bool(user_input.get(CONF_ALLOW_HTTP, False)),
                }
                await create_client(self.hass, data).status(
                    expected_household=entry.data[CONF_HOUSEHOLD_ID],
                    expected_user=entry.data[CONF_USER_ID],
                )
            except (BridgeError, ProtocolError) as err:
                errors["base"] = _connection_error(err)
            else:
                return self.async_update_reload_and_abort(
                    entry,
                    data_updates={
                        CONF_BASE_URL: base_url,
                        CONF_ALLOW_HTTP: data[CONF_ALLOW_HTTP],
                    },
                )
        current = user_input or entry.data
        return self.async_show_form(
            step_id="reconfigure",
            data_schema=vol.Schema(
                {
                    vol.Required(
                        CONF_BASE_URL, default=current.get(CONF_BASE_URL, "")
                    ): TextSelector(TextSelectorConfig(type=TextSelectorType.URL)),
                    vol.Optional(
                        CONF_ALLOW_HTTP, default=current.get(CONF_ALLOW_HTTP, False)
                    ): BooleanSelector(),
                }
            ),
            errors=errors,
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> WosmeigeldOptionsFlow:
        return WosmeigeldOptionsFlow()


class WosmeigeldOptionsFlow(OptionsFlow):
    """Change categories, intervals, the write switch and the panel without a new token."""

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        entry = self.config_entry
        try:
            status = await create_client(self.hass, dict(entry.data)).status(
                expected_household=entry.data[CONF_HOUSEHOLD_ID],
                expected_user=entry.data[CONF_USER_ID],
            )
        except (BridgeError, ProtocolError) as err:
            return self.async_abort(reason=_connection_error(err))
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                options = _options_from_input(user_input, status)
            except ProtocolError as err:
                errors["base"] = _options_error(err)
            else:
                return self.async_create_entry(title="", data=options)
        return self.async_show_form(
            step_id="init",
            data_schema=_data_schema(
                status,
                user_input or dict(entry.options),
                prefix=None,
                base_url=entry.data[CONF_BASE_URL],
            ),
            errors=errors,
            description_placeholders={
                "household": status.household_label,
                "person": status.user_label,
                "prefix": entry.data.get(CONF_PREFIX, DEFAULT_PREFIX),
            },
        )
