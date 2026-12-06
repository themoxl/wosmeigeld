"""Pure protocol tests: no Home Assistant instance, token or network needed."""

from __future__ import annotations

from datetime import date

import pytest

from custom_components.wosmeigeld import protocol
from custom_components.wosmeigeld.protocol import ProtocolError

from .conftest import HOUSEHOLD, NOTIFICATION, USER, sensor, snapshot_json, status_json


def test_https_url_is_normalized() -> None:
    assert protocol.normalize_url("https://WosmeiGeld.Example:443/") == "https://wosmeigeld.example"
    assert protocol.normalize_url("https://[::1]:9443") == "https://[::1]:9443"


def test_loopback_http_needs_no_confirmation_but_lan_http_does() -> None:
    assert protocol.normalize_url("http://127.0.0.1:8080") == "http://127.0.0.1:8080"
    assert protocol.normalize_url("http://localhost") == "http://localhost"
    with pytest.raises(ProtocolError, match="http_not_confirmed"):
        protocol.normalize_url("http://192.168.0.10:8080")
    assert (
        protocol.normalize_url("http://192.168.0.10:8080", allow_http=True)
        == "http://192.168.0.10:8080"
    )


@pytest.mark.parametrize(
    "value",
    [
        "ftp://wosmeigeld.example",
        "https://user@wosmeigeld.example",
        "https://wosmeigeld.example/v1/home-assistant",
        "https://wosmeigeld.example?token=x",
        "https://wosmeigeld.example/#x",
        "https://wosmeigeld.example\\@evil.example",
        "https://wosmei geld.example",
        "https://wosmeigeld.example:0",
        "",
        None,
    ],
)
def test_invalid_urls_are_rejected(value: object) -> None:
    with pytest.raises(ProtocolError, match="invalid_url"):
        protocol.normalize_url(value)


def test_token_and_prefix_validation() -> None:
    token = "wmg_ha_" + "a" * 43
    assert protocol.validate_token(f"  {token} ") == token
    for bad in ("ga_x", "wmg_ha_short", "wmg_ha_" + "a" * 44, None):
        with pytest.raises(ProtocolError, match="invalid_auth"):
            protocol.validate_token(bad)
    assert protocol.validate_prefix("wosmeigeld_2") == "wosmeigeld_2"
    for bad in ("2abc", "Wosmeigeld", "a" * 32, "a-b", ""):
        with pytest.raises(ProtocolError, match="invalid_prefix"):
            protocol.validate_prefix(bad)


def test_status_is_parsed_and_identity_is_enforced() -> None:
    status = protocol.parse_status(status_json())
    assert status.unique_id == f"{HOUSEHOLD}_{USER}"
    assert status.has("ha.read", "ha.accounts")
    with pytest.raises(ProtocolError, match="identity_changed"):
        protocol.parse_status(status_json(), expected_household=USER)
    with pytest.raises(ProtocolError, match="identity_changed"):
        protocol.parse_status(status_json(), expected_user=HOUSEHOLD)


@pytest.mark.parametrize(
    "overrides",
    [
        {"api_version": 2},
        {"api_version": "1"},
    ],
)
def test_incompatible_versions(overrides: dict) -> None:
    with pytest.raises(ProtocolError, match="incompatible_version"):
        protocol.parse_status(status_json(**overrides))


@pytest.mark.parametrize(
    "overrides",
    [
        {"capabilities": ["ha.accounts"]},
        {"capabilities": "ha.read"},
        {"change_cursor": "NOT-HEX"},
        {"currency": "euro"},
        {"household_id": "not-a-uuid"},
        {"household_label": ""},
        {"household_label": "x" * 500},
    ],
)
def test_invalid_status_fails_closed(overrides: dict) -> None:
    with pytest.raises(ProtocolError, match="invalid_response"):
        protocol.parse_status(status_json(**overrides))


def test_unknown_ai_mode_is_treated_as_unreachable() -> None:
    assert protocol.parse_status(status_json(ai_mode="future_mode")).ai_mode == "unreachable"


def test_snapshot_keeps_only_selected_and_granted_categories() -> None:
    snapshot = protocol.parse_snapshot(
        snapshot_json(notifications=[NOTIFICATION]),
        expected_household=HOUSEHOLD,
        expected_user=USER,
        categories=("accounts", "budgets", "payments", "wealth"),
    )
    categories = {row.category for row in snapshot.sensors.values()}
    # wealth was selected but is not granted; cashflow is granted but not selected.
    assert categories == {"accounts", "budgets", "payments"}
    assert snapshot.sensors["payment_next"].value == date(2026, 12, 7)
    assert snapshot.sensors["budget_exceeded_any"].value is True
    assert snapshot.notifications[0].kind == "budget_exceeded"


def test_snapshot_rejects_duplicates_and_bad_values() -> None:
    duplicate = snapshot_json(
        sensors=[
            sensor("a", "same", "liquidity", "accounts", "money", 1),
            sensor("b", "same", "liquidity", "accounts", "money", 2),
        ]
    )
    with pytest.raises(ProtocolError):
        protocol.parse_snapshot(
            duplicate, expected_household=HOUSEHOLD, expected_user=USER, categories=["accounts"]
        )
    for bad in (
        sensor("a", "a", "liquidity", "accounts", "money", "1"),
        sensor("a", "a", "liquidity", "accounts", "money", float("nan")),
        sensor("a", "a", "liquidity", "accounts", "flag", 1),
        sensor("a", "a", "liquidity", "accounts", "count", 1.5),
        sensor("a", "a", "liquidity", "accounts", "date", "07.12.2026"),
        sensor("A", "a", "liquidity", "accounts", "money", 1),
        sensor("a", "sensor.a", "liquidity", "accounts", "money", 1),
    ):
        with pytest.raises(ProtocolError):
            protocol.parse_snapshot(
                snapshot_json(sensors=[bad]),
                expected_household=HOUSEHOLD,
                expected_user=USER,
                categories=["accounts"],
            )


def test_unknown_kinds_and_notification_kinds_are_skipped() -> None:
    snapshot = protocol.parse_snapshot(
        snapshot_json(
            sensors=[sensor("x", "x", "x", "accounts", "hologram", 1)],
            notifications=[{**NOTIFICATION, "kind": "future_kind"}],
        ),
        expected_household=HOUSEHOLD,
        expected_user=USER,
        categories=["accounts"],
    )
    assert snapshot.sensors == {}
    assert snapshot.notifications == ()


def test_attributes_and_texts_are_bounded() -> None:
    row = sensor(
        "a",
        "a",
        "liquidity",
        "accounts",
        "text",
        "x" * 1000,
        attributes={"items": [{"label": "y" * 900}] * 50, "Bad Key": 1},
        path="//evil.example",
    )
    parsed = protocol.parse_sensor(row)
    assert parsed is not None
    assert len(parsed.value) == 255
    assert len(parsed.attributes["items"]) == 15
    assert "Bad Key" not in parsed.attributes
    assert parsed.path is None
    huge = sensor("b", "b", "liquidity", "accounts", "money", 1, attributes={"t": "z" * 400})
    huge["attributes"] = {f"k{i}": "z" * 400 for i in range(40)}
    assert protocol.parse_sensor(huge).attributes == {}


def test_changes_and_thea_runs() -> None:
    assert protocol.parse_changes({"change_cursor": "ff", "changed": True}).changed is True
    with pytest.raises(ProtocolError):
        protocol.parse_changes({"change_cursor": "ff", "changed": "yes"})
    run = protocol.parse_thea_run(
        {"run_id": None, "chat_id": None, "status": "done", "text": "Bericht", "path": None}
    )
    assert run.final and run.text == "Bericht"
    with pytest.raises(ProtocolError):
        protocol.parse_thea_run({"status": "thinking"})


def test_safe_links_never_leave_the_instance() -> None:
    base = "https://wosmeigeld.example"
    assert protocol.safe_link(base, "/budget") == f"{base}/budget"
    for bad in ("https://evil.example", "//evil.example", "budget", "/a\\b", None):
        assert protocol.safe_link(base, bad) is None


def test_write_result_and_options() -> None:
    result = protocol.parse_write_result(
        {
            "id": "66666666-6666-4666-8666-666666666666",
            "created": True,
            "path": "https://evil.example",
        }
    )
    assert result["path"] is None
    options = protocol.parse_options(
        {
            "accounts": [
                {
                    "id": "66666666-6666-4666-8666-666666666666",
                    "name": "Bargeld",
                    "account_type": "cash",
                }
            ],
            "categories": [],
        }
    )
    assert options["accounts"][0]["name"] == "Bargeld"


def test_login_link_is_only_a_hashed_code() -> None:
    code = "0123456789abcdef" * 3 + "01234567"
    assert protocol.parse_login_link({"token_hash": code, "type": "magiclink"}) == (
        code,
        "magiclink",
    )
    assert protocol.parse_login_link({"token_hash": code, "type": "signup"})[1] == "signup"
    for bad in (
        None,
        [],
        {"token_hash": code},
        {"token_hash": code, "type": "recovery"},
        {"token_hash": "short", "type": "magiclink"},
        {"token_hash": "a" * 300, "type": "magiclink"},
        {"token_hash": "https://evil.example/verify", "type": "magiclink"},
        {"token_hash": code + "&redirect_to=x", "type": "magiclink"},
        {"action_link": "https://evil.example", "type": "magiclink"},
    ):
        with pytest.raises(ProtocolError):
            protocol.parse_login_link(bad)


def test_login_url_uses_only_the_configured_browser_address() -> None:
    url = protocol.login_url("https://finanzplaner.example.ts.net:8444", "abc_DEF-123", "magiclink")
    assert url == (
        "https://finanzplaner.example.ts.net:8444/auth/v1/verify?token=abc_DEF-123&type=magiclink"
        "&redirect_to=https%3A%2F%2Ffinanzplaner.example.ts.net%3A8444%2F"
    )
