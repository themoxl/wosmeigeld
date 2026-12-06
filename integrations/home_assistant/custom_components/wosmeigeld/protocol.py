"""Validate the wosmeigeld bridge protocol without depending on Home Assistant.

The server URL is entered by the user; a URL returned by the server is never
requested. The parsers fail closed when the token suddenly belongs to another
household or person, drop categories that were not selected and bound every
string and attribute before it reaches Home Assistant's state machine.
"""

from __future__ import annotations

import ipaddress
import json
import math
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any
from urllib.parse import quote, urlencode, urlsplit

from .const import (
    AI_MODES,
    CATEGORIES,
    LOGIN_LINK_TYPES,
    MAX_ATTRIBUTE_BYTES,
    MAX_LIST_ITEMS,
    NOTIFICATION_KINDS,
    SCOPE_READ,
    SENSOR_KINDS,
    SEVERITIES,
    THEA_STATUSES,
)

TOKEN_PATTERN = re.compile(r"^wmg_ha_[A-Za-z0-9_-]{43}$")
PREFIX_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,30}$")
MONTH_PATTERN = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_KEY = re.compile(r"^[a-z0-9_:.-]{1,128}$")
_OBJECT_ID = re.compile(r"^[a-z0-9_]{1,64}$")
_TRANSLATION_KEY = re.compile(r"^[a-z0-9_]{1,64}$")
_NOTIFICATION_ID = re.compile(r"^[A-Za-z0-9_:.-]{1,160}$")
_CURSOR = re.compile(r"^[0-9a-f]{1,64}$")
_ICON = re.compile(r"^mdi:[a-z0-9-]{1,64}$")
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_LABEL = re.compile(r"^[a-z0-9-]{1,64}$")
_LOGIN_TOKEN_HASH = re.compile(r"^[A-Za-z0-9_-]{16,256}$")


class ProtocolError(ValueError):
    """The peer did not return valid bridge data, or the input is invalid."""


# --------------------------------------------------------------------- inputs


def normalize_url(value: Any, *, allow_http: bool = False) -> str:
    """Validate an instance origin; reject user info, paths, queries and fragments.

    Plain HTTP is accepted for loopback addresses (Home Assistant and wosmeigeld
    on the same machine) and otherwise only after an explicit confirmation.
    """
    if not isinstance(value, str):
        raise ProtocolError("invalid_url")
    value = value.strip()
    if (
        not value
        or len(value) > 2048
        or any(ch.isspace() or ord(ch) < 32 for ch in value)
        or "\\" in value
    ):
        raise ProtocolError("invalid_url")
    try:
        parsed = urlsplit(value)
        port = parsed.port
        host = parsed.hostname
        if (
            parsed.scheme.lower() not in ("http", "https")
            or not parsed.netloc
            or not host
            or parsed.username is not None
            or parsed.password is not None
            or parsed.path not in ("", "/")
            or "?" in value
            or "#" in value
            or port == 0
        ):
            raise ValueError
        scheme = parsed.scheme.lower()
        if ":" in host:
            if "%" in host:
                raise ValueError
            address = f"[{ipaddress.IPv6Address(host).compressed}]"
        else:
            address = host.encode("idna").decode("ascii").lower().rstrip(".")
            labels = address.split(".")
            if len(address) > 253 or not all(
                re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels
            ):
                raise ValueError
    except (ValueError, UnicodeError):
        raise ProtocolError("invalid_url") from None
    if scheme == "http" and not allow_http and not is_loopback_host(address):
        raise ProtocolError("http_not_confirmed")
    default_port = 443 if scheme == "https" else 80
    port_suffix = f":{port}" if port is not None and port != default_port else ""
    return f"{scheme}://{address}{port_suffix}"


def is_loopback_host(host: str) -> bool:
    """True for localhost and loopback IP addresses (also bracketed IPv6)."""
    host = host.strip("[]").lower()
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def validate_token(value: Any) -> str:
    if not isinstance(value, str) or not TOKEN_PATTERN.fullmatch(value.strip()):
        raise ProtocolError("invalid_auth")
    return value.strip()


def validate_prefix(value: Any) -> str:
    if not isinstance(value, str) or not PREFIX_PATTERN.fullmatch(value.strip()):
        raise ProtocolError("invalid_prefix")
    return value.strip()


def entry_unique_id(household_id: str, user_id: str) -> str:
    """One configuration entry per household and person."""
    return f"{household_id}_{user_id}"


def allowed_categories(capabilities: Iterable[str]) -> tuple[str, ...]:
    available = set(capabilities)
    return tuple(c for c in CATEGORIES if f"ha.{c}" in available)


def safe_path(value: Any) -> str | None:
    if (
        isinstance(value, str)
        and value.startswith("/")
        and not value.startswith("//")
        and "\\" not in value
        and len(value) <= 2048
        and not any(ord(ch) < 32 or ord(ch) == 127 for ch in value)
    ):
        return value
    return None


def safe_link(base_url: str, path: Any) -> str | None:
    route = safe_path(path)
    return base_url + route if route else None


# --------------------------------------------------------------- primitives


def _text(value: Any, *, limit: int = 255, allow_newlines: bool = False) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ProtocolError("invalid_response")
    allowed = {"\n", "\r", "\t"} if allow_newlines else set()
    if any(ord(ch) < 32 and ch not in allowed for ch in value):
        raise ProtocolError("invalid_response")
    return value


def _optional_text(value: Any, *, limit: int = 255, **kwargs: Any) -> str | None:
    if value is None or value == "":
        return None
    return _text(value, limit=limit, **kwargs)


def _uuid(value: Any) -> str:
    if not isinstance(value, str) or not _UUID.fullmatch(value):
        raise ProtocolError("invalid_response")
    return value.lower()


def _optional_uuid(value: Any) -> str | None:
    return None if value is None else _uuid(value)


def _timestamp(value: Any) -> datetime:
    text = _text(value, limit=64)
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        raise ProtocolError("invalid_response") from None
    if parsed.tzinfo is None:
        raise ProtocolError("invalid_response")
    return parsed


def _optional_timestamp(value: Any) -> datetime | None:
    return None if value is None else _timestamp(value)


def _number(value: Any) -> int | float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ProtocolError("invalid_response")
    if isinstance(value, float) and not math.isfinite(value):
        raise ProtocolError("invalid_response")
    return value


def _bounded(value: Any, depth: int = 0) -> Any:
    """Copy JSON-like attribute data, truncating lists and long strings."""
    if depth > 4:
        return None
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value if not isinstance(value, float) or math.isfinite(value) else None
    if isinstance(value, str):
        return "".join(ch for ch in value[:500] if ord(ch) >= 32 or ch in "\n\t")
    if isinstance(value, list):
        return [_bounded(item, depth + 1) for item in value[:MAX_LIST_ITEMS]]
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for key, item in list(value.items())[:40]:
            if isinstance(key, str) and _LABEL.fullmatch(key.replace("_", "-")):
                result[key] = _bounded(item, depth + 1)
        return result
    return None


def _attributes(value: Any) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ProtocolError("invalid_response")
    attributes = _bounded(value)
    # Oversized attribute blobs would bloat the recorder; keep them out entirely.
    if len(json.dumps(attributes, default=str)) > MAX_ATTRIBUTE_BYTES:
        return {}
    return attributes


# ------------------------------------------------------------------ models


@dataclass(frozen=True)
class Status:
    household_id: str
    household_label: str
    user_id: str
    user_label: str
    role: str
    token_id: str
    token_name: str
    currency: str
    capabilities: frozenset[str]
    ai_mode: str
    change_cursor: str
    server_version: str
    integration_version: str

    @property
    def unique_id(self) -> str:
        return entry_unique_id(self.household_id, self.user_id)

    def has(self, *scopes: str) -> bool:
        return all(scope in self.capabilities for scope in scopes)


@dataclass(frozen=True)
class SensorValue:
    key: str
    object_id: str
    translation_key: str
    name: str
    placeholder: str | None
    category: str
    kind: str
    value: int | float | str | bool | date | datetime | None
    unit: str | None
    icon: str | None
    path: str | None
    attributes: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Notification:
    id: str
    kind: str
    severity: str
    title: str
    message: str
    at: datetime | None
    amount: float | None
    path: str | None

    def as_event_data(self, base_url: str) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "severity": self.severity,
            "title": self.title,
            "message": self.message,
            "at": self.at.isoformat() if self.at else None,
            "amount": self.amount,
            "path": self.path,
            "url": safe_link(base_url, self.path),
        }


@dataclass(frozen=True)
class Snapshot:
    status: Status
    generated_at: datetime | None
    sensors: dict[str, SensorValue]
    notifications: tuple[Notification, ...]


@dataclass(frozen=True)
class Changes:
    change_cursor: str
    changed: bool


@dataclass(frozen=True)
class TheaRun:
    run_id: str | None
    chat_id: str | None
    status: str
    text: str | None
    path: str | None
    error: str | None

    @property
    def final(self) -> bool:
        return self.status in {"done", "failed", "cancelled"}

    def as_response(self, base_url: str) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "status": self.status,
            "text": self.text,
            "path": self.path,
            "url": safe_link(base_url, self.path),
            "error": self.error,
        }


# ----------------------------------------------------------------- parsers


def parse_status(
    raw: Any,
    *,
    expected_household: str | None = None,
    expected_user: str | None = None,
) -> Status:
    if not isinstance(raw, dict) or type(raw.get("api_version")) is not int:
        raise ProtocolError("incompatible_version")
    if raw["api_version"] != 1:
        raise ProtocolError("incompatible_version")
    household_id = _uuid(raw.get("household_id"))
    user_id = _uuid(raw.get("user_id"))
    if (expected_household is not None and household_id != expected_household) or (
        expected_user is not None and user_id != expected_user
    ):
        raise ProtocolError("identity_changed")
    capabilities = raw.get("capabilities")
    if (
        not isinstance(capabilities, list)
        or len(capabilities) > 64
        or not all(isinstance(s, str) and 0 < len(s) <= 64 for s in capabilities)
        or SCOPE_READ not in capabilities
    ):
        raise ProtocolError("invalid_response")
    ai_mode = raw.get("ai_mode")
    if ai_mode not in AI_MODES:
        # Unknown future modes are treated as "not usable" rather than failing.
        ai_mode = "unreachable" if isinstance(ai_mode, str) else None
        if ai_mode is None:
            raise ProtocolError("invalid_response")
    cursor = raw.get("change_cursor")
    if not isinstance(cursor, str) or not _CURSOR.fullmatch(cursor):
        raise ProtocolError("invalid_response")
    currency = raw.get("currency")
    if not isinstance(currency, str) or not re.fullmatch(r"[A-Z]{3}", currency):
        raise ProtocolError("invalid_response")
    return Status(
        household_id=household_id,
        household_label=_text(raw.get("household_label"), limit=160),
        user_id=user_id,
        user_label=_text(raw.get("user_label"), limit=160),
        role=_text(raw.get("role"), limit=32),
        token_id=_uuid(raw.get("token_id")),
        token_name=_text(raw.get("token_name"), limit=80),
        currency=currency,
        capabilities=frozenset(capabilities),
        ai_mode=ai_mode,
        change_cursor=cursor,
        server_version=_text(raw.get("server_version"), limit=32),
        integration_version=_text(raw.get("integration_version"), limit=32),
    )


def _sensor_value(kind: str, value: Any) -> Any:
    if value is None:
        return None
    if kind == "flag":
        if not isinstance(value, bool):
            raise ProtocolError("invalid_response")
        return value
    if kind in ("money", "percent", "number"):
        return _number(value)
    if kind == "count":
        number = _number(value)
        if isinstance(number, float):
            if not number.is_integer():
                raise ProtocolError("invalid_response")
            number = int(number)
        return number
    if kind == "date":
        text = _text(value, limit=10)
        try:
            return date.fromisoformat(text)
        except ValueError:
            raise ProtocolError("invalid_response") from None
    if kind == "timestamp":
        return _timestamp(value)
    # text: Home Assistant states are limited to 255 characters.
    if not isinstance(value, str):
        raise ProtocolError("invalid_response")
    return value[:255] if value.strip() else None


def parse_sensor(row: Any) -> SensorValue | None:
    """Parse one sensor; unknown kinds/categories are skipped for forward compatibility."""
    if not isinstance(row, dict):
        raise ProtocolError("invalid_response")
    kind, category = row.get("kind"), row.get("category")
    if kind not in SENSOR_KINDS or category not in CATEGORIES:
        return None
    key = row.get("key")
    object_id = row.get("object_id")
    translation_key = row.get("translation_key")
    if (
        not isinstance(key, str)
        or not _KEY.fullmatch(key)
        or not isinstance(object_id, str)
        or not _OBJECT_ID.fullmatch(object_id)
        or not isinstance(translation_key, str)
        or not _TRANSLATION_KEY.fullmatch(translation_key)
    ):
        raise ProtocolError("invalid_response")
    icon = row.get("icon")
    return SensorValue(
        key=key,
        object_id=object_id,
        translation_key=translation_key,
        name=_text(row.get("name"), limit=255),
        placeholder=_optional_text(row.get("placeholder"), limit=160),
        category=category,
        kind=kind,
        value=_sensor_value(kind, row.get("value")),
        unit=_optional_text(row.get("unit"), limit=32),
        icon=icon if isinstance(icon, str) and _ICON.fullmatch(icon) else None,
        path=safe_path(row.get("path")),
        attributes=_attributes(row.get("attributes")),
    )


def parse_notification(row: Any) -> Notification | None:
    if not isinstance(row, dict):
        raise ProtocolError("invalid_response")
    if row.get("kind") not in NOTIFICATION_KINDS:
        return None
    notification_id = row.get("id")
    if not isinstance(notification_id, str) or not _NOTIFICATION_ID.fullmatch(notification_id):
        raise ProtocolError("invalid_response")
    severity = row.get("severity")
    if severity not in SEVERITIES:
        raise ProtocolError("invalid_response")
    amount = _number(row.get("amount"))
    return Notification(
        id=notification_id,
        kind=row["kind"],
        severity=severity,
        title=_text(row.get("title"), limit=200),
        message=_text(row.get("message"), limit=1000, allow_newlines=True),
        at=_optional_timestamp(row.get("at")),
        amount=float(amount) if amount is not None else None,
        path=safe_path(row.get("path")),
    )


def parse_snapshot(
    raw: Any,
    *,
    expected_household: str,
    expected_user: str,
    categories: Iterable[str],
) -> Snapshot:
    status = parse_status(raw, expected_household=expected_household, expected_user=expected_user)
    selected = set(categories) & set(allowed_categories(status.capabilities))
    if not isinstance(raw.get("sensors"), list) or not isinstance(raw.get("notifications"), list):
        raise ProtocolError("invalid_response")
    sensors: dict[str, SensorValue] = {}
    object_ids: set[str] = set()
    for row in raw["sensors"]:
        sensor = parse_sensor(row)
        if sensor is None or sensor.category not in selected:
            continue
        if sensor.key in sensors or sensor.object_id in object_ids:
            raise ProtocolError("invalid_response")
        sensors[sensor.key] = sensor
        object_ids.add(sensor.object_id)
    notifications: list[Notification] = []
    seen: set[str] = set()
    for row in raw["notifications"]:
        notification = parse_notification(row)
        if notification is None or notification.id in seen:
            continue
        seen.add(notification.id)
        notifications.append(notification)
    return Snapshot(
        status=status,
        generated_at=_optional_timestamp(raw.get("generated_at")),
        sensors=sensors,
        notifications=tuple(notifications),
    )


def parse_changes(raw: Any) -> Changes:
    if not isinstance(raw, dict):
        raise ProtocolError("invalid_response")
    cursor, changed = raw.get("change_cursor"), raw.get("changed")
    if (
        not isinstance(cursor, str)
        or not _CURSOR.fullmatch(cursor)
        or not isinstance(changed, bool)
    ):
        raise ProtocolError("invalid_response")
    return Changes(cursor, changed)


def parse_thea_run(raw: Any) -> TheaRun:
    if not isinstance(raw, dict) or raw.get("status") not in THEA_STATUSES:
        raise ProtocolError("invalid_response")
    text = raw.get("text")
    if text is not None and (not isinstance(text, str) or len(text) > 100_000):
        raise ProtocolError("invalid_response")
    error = raw.get("error")
    return TheaRun(
        run_id=_optional_uuid(raw.get("run_id")),
        chat_id=_optional_uuid(raw.get("chat_id")),
        status=raw["status"],
        text=text,
        path=safe_path(raw.get("path")),
        error=error[:200] if isinstance(error, str) else None,
    )


def parse_options(raw: Any) -> dict[str, list[dict[str, str | None]]]:
    if not isinstance(raw, dict):
        raise ProtocolError("invalid_response")
    result: dict[str, list[dict[str, str | None]]] = {}
    for list_key, fields in (
        ("accounts", ("id", "name", "account_type")),
        ("categories", ("id", "name", "group")),
    ):
        rows = raw.get(list_key)
        if not isinstance(rows, list):
            raise ProtocolError("invalid_response")
        parsed: list[dict[str, str | None]] = []
        for row in rows[:500]:
            if not isinstance(row, Mapping):
                raise ProtocolError("invalid_response")
            entry: dict[str, str | None] = {"id": _uuid(row.get("id"))}
            entry["name"] = _text(row.get("name"), limit=160)
            extra = fields[2]
            entry[extra] = _optional_text(row.get(extra), limit=160)
            parsed.append(entry)
        result[list_key] = parsed
    return result


def parse_write_result(raw: Any) -> dict[str, Any]:
    """Pass a write confirmation through with bounded, JSON-safe values only."""
    if not isinstance(raw, dict) or not isinstance(raw.get("id"), str):
        raise ProtocolError("invalid_response")
    _uuid(raw["id"])
    result = _bounded(raw)
    if not isinstance(result, dict):
        raise ProtocolError("invalid_response")
    if "path" in result:
        result["path"] = safe_path(result.get("path"))
    return result


def parse_login_link(raw: Any) -> tuple[str, str]:
    """``POST /login-link``: only a hashed one-time code and its type, never a URL."""
    if not isinstance(raw, dict):
        raise ProtocolError("invalid_response")
    token_hash = raw.get("token_hash")
    link_type = raw.get("type")
    if (
        not isinstance(token_hash, str)
        or not _LOGIN_TOKEN_HASH.fullmatch(token_hash)
        or link_type not in LOGIN_LINK_TYPES
    ):
        raise ProtocolError("invalid_response")
    return token_hash, link_type


def login_url(panel_url: str, token_hash: str, link_type: str) -> str:
    """Browser address that verifies the one-time code and returns to the web app.

    Built from the configured browser address only; Supabase Auth answers
    under ``/auth/v1`` of that address and redirects to ``<panel_url>/``.
    """
    query = urlencode(
        {"token": token_hash, "type": link_type, "redirect_to": f"{panel_url}/"},
        quote_via=quote,
    )
    return f"{panel_url}/auth/v1/verify?{query}"
