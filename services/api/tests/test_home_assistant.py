"""Home-Assistant-Anbindung: Zugaenge, Bruecke, Schreibaktionen, Paket.

Laeuft wie test_household_isolation.py gegen ein echtes lokales Supabase mit
real registrierten Nutzern. Kernaussagen:

- Ein Schluessel wirkt nur mit den AKTUELLEN Rechten seiner Person (Rolle
  herabgestuft -> Schreibfreigaben weg; Mitglied entfernt -> kein Zugriff).
- Freigaben schraenken ein: nicht freigegebene Bereiche kommen nie heraus.
- Der Hash ist fuer die Anwendungsrolle nicht lesbar; der Klartext erscheint
  genau einmal.
- Lesende Bruecken-Endpunkte veraendern nichts (READ ONLY).
- Schreibaktionen sind idempotent je request_id und landen ohne Kategorie in
  der Review-Inbox.
- Die Anmeldung der ganzen App (ha.login) gibt es nur mit eigener Freigabe;
  der Einmal-Code meldet genau die Person des Schluessels an.
"""

from __future__ import annotations

import base64
import io
import json
import os
import uuid
import zipfile
from datetime import date, timedelta
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import psycopg
import pytest
import yaml
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app.auth import ha_token
from app.auth.ha_token import reset_rate_limits
from app.core.db import get_session_factory
from app.main import app
from app.services import ha_login_service, ha_snapshot_service
from app.services.ha_login_service import reset_login_rate_limits
from app.services.ha_package_service import build_dashboard, to_yaml
from app.services.ha_snapshot_service import display_text
from app.services.ha_thea_service import reset_thea_rate_limits
from app.services.ha_token_service import effective_scopes, looks_like_token, normalize_scopes

SUPABASE_URL = os.environ["SUPABASE_URL"]
SUPABASE_ANON_KEY = (
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."
    "eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9."
    "CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0"
)
# Oeffentlicher Demo-Schluessel jedes lokalen Supabase (siehe .env.example).
SUPABASE_SERVICE_ROLE_KEY = (
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."
    "eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0."
    "EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU"
)
DSN = os.environ["DATABASE_URL"].replace("+psycopg", "")
ALL_READ = [
    "ha.accounts",
    "ha.cashflow",
    "ha.budgets",
    "ha.contracts",
    "ha.payments",
    "ha.savings",
    "ha.wealth",
    "ha.forecast",
    "ha.notifications",
    "ha.notes",
]


def _signup(prefix: str) -> tuple[str, str]:
    response = httpx.post(
        f"{SUPABASE_URL}/auth/v1/signup",
        headers={"apikey": SUPABASE_ANON_KEY, "Content-Type": "application/json"},
        json={
            "email": f"{prefix}-{uuid.uuid4().hex}@finanzplaner.test",
            "password": "correct-horse-battery-staple-9",
        },
        timeout=10,
    )
    response.raise_for_status()
    body = response.json()
    return str(body["access_token"]), str(body["user"]["id"])


def _jwt(token: str, household_id: str | None = None) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {token}"}
    if household_id:
        headers["X-Household-Id"] = household_id
    return headers


def _ha(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "User-Agent": "wosmeigeld-home-assistant/1.0.0"}


def _sql(statement: str, params: dict[str, Any] | None = None) -> list[Any]:
    with psycopg.connect(DSN, autocommit=True) as connection:
        cursor = connection.execute(statement, params or {})
        return cursor.fetchall() if cursor.description else []


@pytest.fixture(autouse=True)
def _fresh_limits() -> None:
    reset_rate_limits()
    reset_thea_rate_limits()
    reset_login_rate_limits()


@pytest.fixture(scope="module")
def client() -> TestClient:
    return TestClient(app)


@pytest.fixture(scope="module")
def world(client: TestClient) -> dict[str, Any]:
    """Haushalt mit owner/editor/viewer, einem Konto, Buchungen und Budget."""
    owner_token, owner_id = _signup("ha-owner")
    household = client.post(
        "/v1/households", json={"name": "HA-Testhaushalt"}, headers=_jwt(owner_token)
    ).json()
    hid = household["id"]
    owner = _jwt(owner_token, hid)

    members: dict[str, dict[str, Any]] = {}
    for role in ("editor", "viewer"):
        invite = client.post("/v1/households/invites", json={"role": role}, headers=owner).json()
        token, user_id = _signup(f"ha-{role}")
        redeemed = client.post(
            "/v1/households/invites/redeem", json={"code": invite["code"]}, headers=_jwt(token)
        )
        assert redeemed.status_code == 200
        members[role] = {"headers": _jwt(token, hid), "user_id": user_id}

    account = client.post(
        "/v1/accounts",
        json={"name": "Bargeld Test", "account_type": "cash", "opening_balance_minor": 50_000},
        headers=owner,
    ).json()
    today = date.today()
    tx = client.post(
        "/v1/transactions",
        json={
            "account_id": account["id"],
            "booked_date": today.isoformat(),
            "amount_minor": -2_500,
            "payee_label": "Bäckerei",
        },
        headers=owner,
    )
    assert tx.status_code == 201
    groups = client.get("/v1/categories", headers=owner).json()
    expense_category = next(
        cat
        for group in groups
        for cat in group["categories"]
        if cat.get("default_type") not in ("income", "transfer")
    )
    return {
        "hid": hid,
        "owner": owner,
        "owner_id": owner_id,
        "editor": members["editor"],
        "viewer": members["viewer"],
        "account": account,
        "category": expense_category,
    }


def _create_token(client: TestClient, headers: dict[str, str], scopes: list[str]) -> dict[str, Any]:
    response = client.post(
        "/v1/home-assistant/tokens",
        json={"name": "Home Assistant", "scopes": scopes},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return dict(response.json())


# ---------------------------------------------------------------- reine Logik


def test_scope_rules() -> None:
    assert normalize_scopes(["ha.budgets", "ha.accounts"], role="viewer") == [
        "ha.read",
        "ha.accounts",
        "ha.budgets",
    ]
    with pytest.raises(Exception) as unknown:
        normalize_scopes(["ha.everything"], role="owner")
    assert "ha_unknown_scope" in str(unknown.value.detail)  # type: ignore[attr-defined]
    with pytest.raises(Exception) as dependency:
        normalize_scopes(["ha.thea.cloud"], role="owner")
    assert "ha_scope_dependency" in str(dependency.value.detail)  # type: ignore[attr-defined]
    with pytest.raises(Exception) as writer:
        normalize_scopes(["ha.write.expense"], role="viewer")
    assert "ha_write_scope_requires_editor" in str(writer.value.detail)  # type: ignore[attr-defined]
    # Heute wirksam: Schreiben faellt bei Herabstufung weg, unbekanntes nie dabei.
    assert effective_scopes(["ha.read", "ha.write.note", "ha.legacy"], role="viewer") == ["ha.read"]
    assert effective_scopes(["ha.read", "ha.thea.cloud"], role="owner") == ["ha.read"]
    assert effective_scopes(["ha.read"], role=None) == []
    # Anmeldung der ganzen App: fuer jede Rolle, ohne Bearbeitungsrecht.
    assert normalize_scopes(["ha.login"], role="viewer") == ["ha.read", "ha.login"]
    assert effective_scopes(["ha.read", "ha.login"], role="child") == ["ha.read", "ha.login"]
    assert looks_like_token("wmg_ha_" + "A" * 43)
    assert not looks_like_token("wmg_ha_" + "A" * 42)
    assert not looks_like_token("eyJhbGciOiJIUzI1NiJ9.e30.x")


def test_yaml_emitter_round_trip() -> None:
    data = {
        "title": "wosmeigeld",
        "views": [
            {
                "path": "on",
                "cards": [{"type": "markdown", "content": "Zeile 1\n{{ 'x' }}: ja"}],
                "empty": [],
                "number": 1.5,
                "flag": True,
                "text": "Prognose: Minus ab 03.12.",
            }
        ],
    }
    assert yaml.safe_load(to_yaml(data)) == data


# ---------------------------------------------------------------- Zugaenge


def test_token_lifecycle_and_secret_handling(client: TestClient, world: dict[str, Any]) -> None:
    created = _create_token(client, world["owner"], ["ha.accounts"])
    assert looks_like_token(created["token"])
    assert created["scopes"] == ["ha.read", "ha.accounts"]
    assert created["status"] == "active" and created["is_own"] is True
    assert created["token_hint"] == created["token"][-4:]

    listing = client.get("/v1/home-assistant/tokens", headers=world["owner"]).json()["items"]
    row = next(item for item in listing if item["id"] == created["id"])
    assert "token" not in row

    # Nur der Hash liegt in der Datenbank.
    stored = _sql(
        "select token_hash from ha_access_tokens where id = %(id)s", {"id": created["id"]}
    )
    assert stored and created["token"] not in stored[0][0] and len(stored[0][0]) == 64

    renamed = client.patch(
        f"/v1/home-assistant/tokens/{created['id']}",
        json={"name": "  Wohnzimmer  ", "scopes": ["ha.accounts", "ha.budgets"]},
        headers=world["owner"],
    ).json()
    assert renamed["name"] == "Wohnzimmer"
    assert renamed["scopes"] == ["ha.read", "ha.accounts", "ha.budgets"]

    revoked = client.post(
        f"/v1/home-assistant/tokens/{created['id']}/revoke", headers=world["owner"]
    ).json()
    assert revoked["status"] == "revoked"
    response = client.get("/v1/home-assistant/status", headers=_ha(created["token"]))
    assert response.status_code == 401 and response.json()["detail"] == "ha_token_revoked"

    assert (
        client.delete(
            f"/v1/home-assistant/tokens/{created['id']}", headers=world["owner"]
        ).status_code
        == 204
    )


@pytest.mark.asyncio
async def test_token_hash_not_readable_by_application_role(world: dict[str, Any]) -> None:
    session_factory = get_session_factory()
    async with session_factory() as session:
        await session.begin()
        await session.execute(text("SET LOCAL ROLE authenticated"))
        await session.execute(
            text("select set_config('request.jwt.claims', :c, true)"),
            {"c": json.dumps({"sub": world["owner_id"], "role": "authenticated"})},
        )
        await session.execute(
            text("select set_config('app.household_id', :h, true)"), {"h": world["hid"]}
        )
        with pytest.raises(DBAPIError):
            await session.execute(text("select token_hash from ha_access_tokens"))
        await session.rollback()


def test_viewer_gets_read_only_tokens(client: TestClient, world: dict[str, Any]) -> None:
    viewer = world["viewer"]["headers"]
    denied = client.post(
        "/v1/home-assistant/tokens",
        json={"name": "HA", "scopes": ["ha.accounts", "ha.write.note"]},
        headers=viewer,
    )
    assert denied.status_code == 403
    assert denied.json()["detail"] == "ha_write_scope_requires_editor"
    setup = client.get("/v1/home-assistant/setup", headers=viewer).json()
    assert setup["role"] == "viewer" and setup["can_write"] is False
    assert any(item["scope"] == "ha.write.expense" for item in setup["scopes"])
    created = _create_token(client, viewer, ["ha.accounts"])
    status = client.get("/v1/home-assistant/status", headers=_ha(created["token"])).json()
    assert status["role"] == "viewer"


def test_owner_sees_and_revokes_member_tokens(client: TestClient, world: dict[str, Any]) -> None:
    editor = world["editor"]["headers"]
    created = _create_token(client, editor, ["ha.accounts"])
    own = client.get("/v1/home-assistant/tokens", headers=editor).json()["items"]
    assert all(item["is_own"] for item in own)

    owner_view = client.get("/v1/home-assistant/tokens", headers=world["owner"]).json()["items"]
    foreign = next(item for item in owner_view if item["id"] == created["id"])
    assert foreign["is_own"] is False

    # Der Betrachter sieht fremde Zugaenge nicht und kann sie nicht widerrufen.
    viewer = world["viewer"]["headers"]
    assert all(
        item["id"] != created["id"]
        for item in client.get("/v1/home-assistant/tokens", headers=viewer).json()["items"]
    )
    assert (
        client.post(f"/v1/home-assistant/tokens/{created['id']}/revoke", headers=viewer).status_code
        == 404
    )
    revoked = client.post(
        f"/v1/home-assistant/tokens/{created['id']}/revoke", headers=world["owner"]
    )
    assert revoked.status_code == 200 and revoked.json()["status"] == "revoked"


# ---------------------------------------------------------------- Bruecke


def test_bridge_rejects_missing_wrong_and_jwt_credentials(
    client: TestClient, world: dict[str, Any]
) -> None:
    assert client.get("/v1/home-assistant/status").json()["detail"] == "missing_bearer_token"
    wrong = client.get("/v1/home-assistant/status", headers=_ha("wmg_ha_" + "x" * 43))
    assert wrong.status_code == 401 and wrong.json()["detail"] == "invalid_token"
    # Ein Supabase-JWT ist an der Bruecke kein Schluessel.
    jwt_only = client.get("/v1/home-assistant/status", headers=world["owner"])
    assert jwt_only.status_code == 401
    # Und ein HA-Schluessel nicht an der normalen API.
    created = _create_token(client, world["owner"], ["ha.accounts"])
    normal = client.get(
        "/v1/accounts", headers={**_ha(created["token"]), "X-Household-Id": world["hid"]}
    )
    assert normal.status_code == 401


def test_status_and_snapshot_respect_scopes(client: TestClient, world: dict[str, Any]) -> None:
    created = _create_token(client, world["owner"], ["ha.accounts", "ha.cashflow"])
    status = client.get("/v1/home-assistant/status", headers=_ha(created["token"])).json()
    assert status["api_version"] == 1
    assert status["household_id"] == world["hid"]
    assert status["household_label"] == "HA-Testhaushalt"
    assert status["capabilities"] == ["ha.accounts", "ha.cashflow", "ha.read"]
    assert status["ai_mode"] == "no_scope"
    assert len(status["change_cursor"]) == 32

    snapshot = client.get(
        "/v1/home-assistant/snapshot",
        params=[("category", "accounts"), ("category", "budgets")],
        headers=_ha(created["token"]),
    ).json()
    categories = {sensor["category"] for sensor in snapshot["sensors"]}
    assert categories == {"accounts"}  # budgets nicht freigegeben, cashflow nicht angefragt
    by_key = {sensor["key"]: sensor for sensor in snapshot["sensors"]}
    account_key = f"account_balance:{world['account']['id']}"
    assert by_key[account_key]["value"] == 475.0
    assert by_key[account_key]["placeholder"] == "Bargeld Test"
    assert by_key[account_key]["unit"] == "EUR" and by_key[account_key]["kind"] == "money"
    assert by_key["balance_total"]["object_id"] == "kontostand_gesamt"
    assert snapshot["notifications"] == []

    full = client.get("/v1/home-assistant/snapshot", headers=_ha(created["token"])).json()
    keys = {sensor["key"] for sensor in full["sensors"]}
    assert {"expenses_month", "income_month", "savings_rate_month"} <= keys
    expenses = next(sensor for sensor in full["sensors"] if sensor["key"] == "expenses_month")
    assert len(expenses["attributes"]["months"]) == 6

    invalid = client.get(
        "/v1/home-assistant/snapshot", params={"category": "secrets"}, headers=_ha(created["token"])
    )
    assert invalid.status_code == 422


def test_full_snapshot_is_read_only_and_complete(client: TestClient, world: dict[str, Any]) -> None:
    created = _create_token(client, world["owner"], ALL_READ)
    today = date.today()
    before = _sql("select count(*) from budgets where household_id = %(h)s", {"h": world["hid"]})[
        0
    ][0]
    response = client.get("/v1/home-assistant/snapshot", headers=_ha(created["token"]))
    assert response.status_code == 200, response.text
    body = response.json()
    after = _sql("select count(*) from budgets where household_id = %(h)s", {"h": world["hid"]})[0][
        0
    ]
    assert before == after, "Lesen darf keine budgets-Zeile anlegen"
    keys = {sensor["key"] for sensor in body["sensors"]}
    for expected in (
        "liquidity",
        "budget_remaining",
        "fixed_costs_monthly",
        "payment_next",
        "goals_progress",
        "net_worth",
        "forecast_status",
        "review_open",
        "notifications_open",
        "notes_open",
    ):
        assert expected in keys, expected
    object_ids = [sensor["object_id"] for sensor in body["sensors"]]
    assert len(object_ids) == len(set(object_ids)), "object_ids muessen eindeutig sein"
    # Die Bäckerei-Buchung hat keine Kategorie -> Review-Inbox -> Hinweis.
    review = next(sensor for sensor in body["sensors"] if sensor["key"] == "review_open")
    assert review["value"] >= 1
    assert any(item["kind"] == "review_pending" for item in body["notifications"])
    assert body["generated_at"] and today.isoformat()[:4] in body["generated_at"]


def test_change_cursor_moves_with_data(client: TestClient, world: dict[str, Any]) -> None:
    created = _create_token(client, world["owner"], ["ha.accounts"])
    first = client.get("/v1/home-assistant/changes", headers=_ha(created["token"])).json()
    again = client.get(
        "/v1/home-assistant/changes",
        params={"since": first["change_cursor"]},
        headers=_ha(created["token"]),
    ).json()
    assert again == {"change_cursor": first["change_cursor"], "changed": False}
    client.post(
        "/v1/transactions",
        json={
            "account_id": world["account"]["id"],
            "booked_date": date.today().isoformat(),
            "amount_minor": -100,
        },
        headers=world["owner"],
    )
    moved = client.get(
        "/v1/home-assistant/changes",
        params={"since": first["change_cursor"]},
        headers=_ha(created["token"]),
    ).json()
    assert moved["changed"] is True and moved["change_cursor"] != first["change_cursor"]


# ---------------------------------------------------------------- Schreiben


def test_expense_capture_is_scoped_idempotent_and_reviewable(
    client: TestClient, world: dict[str, Any]
) -> None:
    reader = _create_token(client, world["owner"], ["ha.accounts"])
    denied = client.post(
        "/v1/home-assistant/expenses",
        json={"amount": 4.5, "description": "Kaffee"},
        headers=_ha(reader["token"]),
    )
    assert denied.status_code == 403 and denied.json()["detail"] == "insufficient_scope"

    writer = _create_token(client, world["owner"], ["ha.write.expense"])
    payload = {"amount": "4.50", "description": "Kaffee", "request_id": "knopf-1"}
    first = client.post("/v1/home-assistant/expenses", json=payload, headers=_ha(writer["token"]))
    assert first.status_code == 201, first.text
    body = first.json()
    assert body["created"] is True and body["amount"] == 4.5 and body["kind"] == "expense"
    assert body["account_name"] == "Bargeld Test" and body["needs_review"] is True

    replay = client.post("/v1/home-assistant/expenses", json=payload, headers=_ha(writer["token"]))
    assert replay.status_code == 200 and replay.json()["id"] == body["id"]
    assert replay.json()["created"] is False

    stored = _sql(
        "select amount_minor, note, payee_label from transactions where id = %(id)s",
        {"id": body["id"]},
    )
    assert stored[0][0] == -450 and "Home Assistant" in stored[0][1] and stored[0][2] == "Kaffee"

    categorized = client.post(
        "/v1/home-assistant/expenses",
        json={
            "amount": 12,
            "description": "Wocheneinkauf",
            "category": world["category"]["name"].upper(),
            "account": "bargeld",
        },
        headers=_ha(writer["token"]),
    ).json()
    assert categorized["category_name"] == world["category"]["name"]
    assert categorized["needs_review"] is False

    unknown = client.post(
        "/v1/home-assistant/expenses",
        json={"amount": 1, "description": "x", "category": "Gibt es nicht"},
        headers=_ha(writer["token"]),
    )
    assert unknown.status_code == 404 and unknown.json()["detail"] == "ha_category_not_found"

    options = client.get("/v1/home-assistant/options", headers=_ha(writer["token"])).json()
    assert any(item["name"] == "Bargeld Test" for item in options["accounts"])


def test_role_downgrade_and_removal_take_effect_immediately(
    client: TestClient, world: dict[str, Any]
) -> None:
    editor = world["editor"]
    created = _create_token(client, editor["headers"], ["ha.accounts", "ha.write.note"])
    ok = client.post(
        "/v1/home-assistant/notes", json={"text": "Rechnung kommt"}, headers=_ha(created["token"])
    )
    assert ok.status_code == 201

    _sql(
        "update household_members set role = 'viewer' where household_id = %(h)s "
        "and user_id = %(u)s",
        {"h": world["hid"], "u": editor["user_id"]},
    )
    try:
        status = client.get("/v1/home-assistant/status", headers=_ha(created["token"])).json()
        assert "ha.write.note" not in status["capabilities"]
        denied = client.post(
            "/v1/home-assistant/notes", json={"text": "nochmal"}, headers=_ha(created["token"])
        )
        assert denied.status_code == 403

        _sql(
            "update household_members set status = 'removed' where household_id = %(h)s "
            "and user_id = %(u)s",
            {"h": world["hid"], "u": editor["user_id"]},
        )
        gone = client.get("/v1/home-assistant/status", headers=_ha(created["token"]))
        assert gone.status_code == 403 and gone.json()["detail"] == "ha_member_inactive"
    finally:
        _sql(
            "update household_members set role = 'editor', status = 'active' "
            "where household_id = %(h)s and user_id = %(u)s",
            {"h": world["hid"], "u": editor["user_id"]},
        )


def test_expired_token_is_rejected(client: TestClient, world: dict[str, Any]) -> None:
    created = _create_token(client, world["owner"], ["ha.accounts"])
    _sql(
        "update ha_access_tokens set expires_at = now() - interval '1 minute' where id = %(id)s",
        {"id": created["id"]},
    )
    response = client.get("/v1/home-assistant/status", headers=_ha(created["token"]))
    assert response.status_code == 401 and response.json()["detail"] == "ha_token_expired"


def test_notes_web_api_and_ha_counter(client: TestClient, world: dict[str, Any]) -> None:
    owner = world["owner"]
    note = client.post("/v1/notes", json={"body": "  Handwerker anrufen "}, headers=owner)
    assert note.status_code == 201 and note.json()["body"] == "Handwerker anrufen"
    assert note.json()["source"] == "web"
    viewer = world["viewer"]["headers"]
    assert client.post("/v1/notes", json={"body": "x"}, headers=viewer).status_code == 403
    assert client.get("/v1/notes", headers=viewer).status_code == 200

    writer = _create_token(client, owner, ["ha.notes", "ha.write.note"])
    created = client.post(
        "/v1/home-assistant/notes",
        json={"text": "50 Euro bar an Oma", "request_id": "n-1"},
        headers=_ha(writer["token"]),
    ).json()
    listing = client.get("/v1/notes", headers=owner).json()
    sources = {item["id"]: item["source"] for item in listing["items"]}
    assert sources[created["id"]] == "home_assistant"

    snapshot = client.get(
        "/v1/home-assistant/snapshot", params={"category": "notes"}, headers=_ha(writer["token"])
    ).json()
    counter = next(sensor for sensor in snapshot["sensors"] if sensor["key"] == "notes_open")
    assert counter["value"] == listing["open_count"]

    done = client.patch(f"/v1/notes/{created['id']}", json={"done": True}, headers=owner).json()
    assert done["done_at"] is not None
    assert client.delete(f"/v1/notes/{created['id']}", headers=owner).status_code == 204


# ---------------------------------------------------------------- KI


def test_thea_requires_scope_configuration_and_cloud_consent(
    client: TestClient, world: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    no_ai = _create_token(client, world["owner"], ["ha.accounts"])
    denied = client.post(
        "/v1/home-assistant/thea/ask", json={"question": "Wie viel?"}, headers=_ha(no_ai["token"])
    )
    assert denied.status_code == 403

    from app.llm import availability

    class _Ready:
        state = "ready"
        local = False

    async def fake_check(*_args: Any, **_kwargs: Any) -> _Ready:
        return _Ready()

    async def fake_resolve(*_args: Any, **_kwargs: Any) -> object:
        return object()

    monkeypatch.setattr(availability, "check", fake_check)
    monkeypatch.setattr("app.services.ai_settings_service.resolve", fake_resolve)

    thea = _create_token(client, world["owner"], ["ha.thea"])
    status = client.get("/v1/home-assistant/status", headers=_ha(thea["token"])).json()
    assert status["ai_mode"] == "cloud_consent_required"
    refused = client.post(
        "/v1/home-assistant/thea/ask", json={"question": "Wie viel?"}, headers=_ha(thea["token"])
    )
    assert refused.status_code == 409
    assert refused.json()["detail"] == "ha_ai_cloud_consent_required"

    cloud = _create_token(client, world["owner"], ["ha.thea", "ha.thea.cloud"])
    assert (
        client.get("/v1/home-assistant/status", headers=_ha(cloud["token"])).json()["ai_mode"]
        == "ready"
    )


def test_numbers_report_without_ai(client: TestClient, world: dict[str, Any]) -> None:
    created = _create_token(client, world["owner"], ["ha.cashflow", "ha.budgets", "ha.wealth"])
    response = client.post(
        "/v1/home-assistant/thea/report",
        json={"period": "month", "use_ai": False},
        headers=_ha(created["token"]),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "done" and body["run_id"] is None
    assert body["text"].startswith("# Finanzbericht")
    assert "## Einnahmen und Ausgaben" in body["text"]
    assert "## Vermögen und Schulden" in body["text"]
    assert "## Prognose" not in body["text"]  # nicht freigegeben
    needs_thea = client.post(
        "/v1/home-assistant/thea/report", json={"use_ai": True}, headers=_ha(created["token"])
    )
    assert needs_thea.status_code == 403


def test_rate_limit(
    client: TestClient, world: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    created = _create_token(client, world["owner"], ["ha.accounts"])
    monkeypatch.setattr(ha_token._token_limiter, "limit", 2)
    codes = [
        client.get("/v1/home-assistant/changes", headers=_ha(created["token"])).status_code
        for _ in range(3)
    ]
    assert codes == [200, 200, 429]


def test_failed_attempts_are_throttled_and_memory_bounded(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(ha_token._failure_limiter, "limit", 3)
    guesses = [f"wmg_ha_{uuid.uuid4().hex}{uuid.uuid4().hex[:11]}" for _ in range(5)]
    codes = [
        client.get("/v1/home-assistant/status", headers=_ha(guess)).status_code for guess in guesses
    ]
    assert codes == [401, 401, 401, 429, 429]
    # Erfundene Schluessel fuellen den Speicher nicht: gezaehlt wird je Absender.
    assert len(ha_token._token_limiter._hits) == 0
    window = ha_token.SlidingWindow(limit=1, window=60, max_keys=10)
    for index in range(50):
        window.record(f"absender-{index}")
    assert len(window._hits) <= 10


def test_disabled_account_loses_access(client: TestClient, world: dict[str, Any]) -> None:
    editor = world["editor"]
    created = _create_token(client, editor["headers"], ["ha.accounts"])
    _sql(
        "update auth.users set banned_until = now() + interval '1 day' where id = %(u)s",
        {"u": editor["user_id"]},
    )
    try:
        response = client.get("/v1/home-assistant/status", headers=_ha(created["token"]))
        assert response.status_code == 403
        assert response.json()["detail"] == "ha_member_inactive"
    finally:
        _sql("update auth.users set banned_until = null where id = %(u)s", {"u": editor["user_id"]})


def test_owner_may_only_narrow_foreign_tokens(client: TestClient, world: dict[str, Any]) -> None:
    editor_token = _create_token(client, world["editor"]["headers"], ["ha.accounts", "ha.budgets"])
    widen = client.patch(
        f"/v1/home-assistant/tokens/{editor_token['id']}",
        json={"scopes": ["ha.accounts", "ha.budgets", "ha.thea", "ha.thea.cloud"]},
        headers=world["owner"],
    )
    assert widen.status_code == 403 and widen.json()["detail"] == "ha_foreign_token_narrow_only"
    login = client.patch(
        f"/v1/home-assistant/tokens/{editor_token['id']}",
        json={"scopes": ["ha.accounts", "ha.budgets", "ha.login"]},
        headers=world["owner"],
    )
    assert login.status_code == 403 and login.json()["detail"] == "ha_foreign_token_narrow_only"
    narrow = client.patch(
        f"/v1/home-assistant/tokens/{editor_token['id']}",
        json={"scopes": ["ha.accounts"]},
        headers=world["owner"],
    )
    assert narrow.status_code == 200 and narrow.json()["scopes"] == ["ha.read", "ha.accounts"]
    # Die eigene Person darf ihren Zugang weiterhin erweitern.
    own = client.patch(
        f"/v1/home-assistant/tokens/{editor_token['id']}",
        json={"scopes": ["ha.accounts", "ha.budgets"]},
        headers=world["editor"]["headers"],
    )
    assert own.status_code == 200
    # Ein widerrufener Zugang bleibt widerrufen - auch an der API vorbei.
    client.post(f"/v1/home-assistant/tokens/{editor_token['id']}/revoke", headers=world["owner"])
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        _sql(
            "update ha_access_tokens set revoked_at = null where id = %(id)s",
            {"id": editor_token["id"]},
        )


def test_change_cursor_ignores_categories_outside_the_grant(
    client: TestClient, world: dict[str, Any]
) -> None:
    notes_only = _create_token(client, world["owner"], ["ha.notes"])
    first = client.get("/v1/home-assistant/changes", headers=_ha(notes_only["token"])).json()
    client.post(
        "/v1/transactions",
        json={
            "account_id": world["account"]["id"],
            "booked_date": date.today().isoformat(),
            "amount_minor": -200,
        },
        headers=world["owner"],
    )
    after_booking = client.get(
        "/v1/home-assistant/changes",
        params={"since": first["change_cursor"]},
        headers=_ha(notes_only["token"]),
    ).json()
    assert after_booking["changed"] is False
    client.post("/v1/notes", json={"body": "Cursor-Test"}, headers=world["owner"])
    after_note = client.get(
        "/v1/home-assistant/changes",
        params={"since": first["change_cursor"]},
        headers=_ha(notes_only["token"]),
    ).json()
    assert after_note["changed"] is True


def test_display_text_and_hostile_names() -> None:
    assert (
        display_text("![x](https://example.invalid/p.png)\n<b>Miete</b>|\x7fZ")
        == "!(x)(https://example.invalid/p.png) ‹b›Miete‹/b›/ Z"
    )
    hostile = [("konto_1", "Giro\n  - type: iframe\x85 [x](y)")]
    yaml_text = build_dashboard(
        prefix="wosmeigeld",
        categories={"accounts"},
        accounts=hostile,
        budgets=[],
        goals=[],
        debts=[],
        thea=False,
        write_expense=False,
        write_note=False,
        charts="builtin",
    )
    dump = json.dumps(yaml.safe_load(yaml_text))
    assert "iframe" in dump and '"type": "iframe"' not in dump
    assert yaml.safe_load(to_yaml({"t": "a\x7fb\x85c"})) == {"t": "a\x7fb\x85c"}
    assert yaml.safe_load(to_yaml({"t": "  eingerueckt\nzweite"})) == {"t": "  eingerueckt\nzweite"}


def test_report_period_validation(client: TestClient, world: dict[str, Any]) -> None:
    created = _create_token(client, world["owner"], ["ha.cashflow"])
    response = client.post(
        "/v1/home-assistant/thea/report",
        json={"period": "quarter", "month": "0001-01", "use_ai": False},
        headers=_ha(created["token"]),
    )
    assert response.status_code == 422


# ---------------------------------------------------------------- Anmeldung (Panel)


def _service_key(monkeypatch: pytest.MonkeyPatch, key: str = SUPABASE_SERVICE_ROLE_KEY) -> None:
    monkeypatch.setattr(
        ha_login_service,
        "get_settings",
        lambda: SimpleNamespace(supabase_url=SUPABASE_URL, supabase_service_role_key=key),
    )


def _jwt_claims(token: str) -> dict[str, Any]:
    payload = token.split(".")[1]
    return dict(json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))))


def test_login_link_needs_its_own_scope_and_the_service_key(
    client: TestClient, world: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Keine Voreinstellung und kein anderer Bereich oeffnet die Anmeldung.
    everything = _create_token(
        client, world["owner"], [*ALL_READ, "ha.thea", "ha.write.expense", "ha.write.note"]
    )
    denied = client.post("/v1/home-assistant/login-link", headers=_ha(everything["token"]))
    assert denied.status_code == 403 and denied.json()["detail"] == "insufficient_scope"

    # Jede Rolle darf die Freigabe vergeben - die Sitzung hat ohnehin nur ihre Rechte.
    viewer_login = _create_token(client, world["viewer"]["headers"], ["ha.login"])
    assert viewer_login["effective_scopes"] == ["ha.read", "ha.login"]
    status = client.get("/v1/home-assistant/status", headers=_ha(viewer_login["token"])).json()
    assert "ha.login" in status["capabilities"]

    _service_key(monkeypatch, key="")
    unavailable = client.post("/v1/home-assistant/login-link", headers=_ha(viewer_login["token"]))
    assert unavailable.status_code == 503
    assert unavailable.json()["detail"] == "ha_login_unavailable"


def test_login_link_is_rate_limited_and_hides_gotrue_errors(
    client: TestClient, world: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    created = _create_token(client, world["owner"], ["ha.login"])
    _service_key(monkeypatch)
    answers = iter(
        [
            httpx.Response(200, json={"hashed_token": "f" * 56, "verification_type": "magiclink"}),
            httpx.Response(500, text="interner Fehler mit geheim@example.org"),
        ]
    )
    monkeypatch.setattr(
        ha_login_service, "_transport", httpx.MockTransport(lambda _request: next(answers))
    )
    monkeypatch.setattr(ha_login_service._login_limiter, "limit", 2)
    first = client.post("/v1/home-assistant/login-link", headers=_ha(created["token"]))
    assert first.status_code == 200
    assert first.json() == {"token_hash": "f" * 56, "type": "magiclink"}
    failed = client.post("/v1/home-assistant/login-link", headers=_ha(created["token"]))
    assert failed.status_code == 502 and failed.json() == {"detail": "ha_login_failed"}
    limited = client.post("/v1/home-assistant/login-link", headers=_ha(created["token"]))
    assert limited.status_code == 429 and limited.json()["detail"] == "ha_rate_limited"


def test_login_link_signs_in_exactly_the_token_owner(
    client: TestClient, world: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Ende zu Ende gegen das echte lokale Supabase Auth: Code holen, wie Home
    Assistant die Verify-Adresse bauen, Weiterleitung mit Sitzung pruefen."""
    created = _create_token(client, world["editor"]["headers"], ["ha.login"])
    _service_key(monkeypatch)
    response = client.post("/v1/home-assistant/login-link", headers=_ha(created["token"]))
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert set(body) == {"token_hash", "type"} and body["type"] == "magiclink"
    assert "@" not in response.text and "verify" not in response.text

    # Gleiche Adresse wie in der Integration (panel.py), redirect_to = Web-App.
    query = urlencode(
        {"token": body["token_hash"], "type": body["type"], "redirect_to": "http://localhost:5173/"}
    )
    verify = httpx.get(f"{SUPABASE_URL}/auth/v1/verify?{query}", timeout=10)
    assert verify.status_code in (302, 303), verify.text
    location = urlsplit(verify.headers["location"])
    assert f"{location.scheme}://{location.netloc}{location.path}" == "http://localhost:5173/"
    session = parse_qs(location.fragment)
    assert session["refresh_token"][0]
    assert _jwt_claims(session["access_token"][0])["sub"] == world["editor"]["user_id"]

    # Einmalig: derselbe Code meldet kein zweites Mal an.
    again = httpx.get(f"{SUPABASE_URL}/auth/v1/verify?{query}", timeout=10)
    assert "access_token" not in again.headers.get("location", "")


# ---------------------------------------------------------------- Paket, Dashboard


def test_package_contains_integration_only(client: TestClient, world: dict[str, Any]) -> None:
    response = client.get("/v1/home-assistant/package", headers=world["owner"])
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert "wosmeigeld-home-assistant-" in response.headers["content-disposition"]
    names = zipfile.ZipFile(io.BytesIO(response.content)).namelist()
    assert "custom_components/wosmeigeld/manifest.json" in names
    assert "custom_components/wosmeigeld/__init__.py" in names
    assert "custom_components/wosmeigeld/frontend/wosmeigeld-panel.js" in names
    assert "WOSMEIGELD-HOME-ASSISTANT.txt" in names
    assert any(name.startswith("blueprints/automation/wosmeigeld/") for name in names)
    assert not any("__pycache__" in name or "/tests/" in name for name in names)
    assert client.get("/v1/home-assistant/package").status_code == 401


def test_dashboard_matches_entity_ids(client: TestClient, world: dict[str, Any]) -> None:
    response = client.get(
        "/v1/home-assistant/dashboard",
        params={"prefix": "haushalt", "charts": "apexcharts"},
        headers=world["owner"],
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/yaml")
    dashboard = yaml.safe_load(response.text)
    dump = json.dumps(dashboard)
    account_object = f"konto_{ha_snapshot_service.short_id(world['account']['id'])}"
    assert f"sensor.haushalt_{account_object}" in dump
    assert "sensor.haushalt_kontostand_gesamt" in dump
    assert [view["path"] for view in dashboard["views"]] == ["uebersicht", "verlauf", "diagramme"]

    limited = _create_token(client, world["owner"], ["ha.accounts"])
    narrow = yaml.safe_load(
        client.get(
            "/v1/home-assistant/dashboard",
            params={"token_id": limited["id"]},
            headers=world["owner"],
        ).text
    )
    assert "budget_verfuegbar" not in json.dumps(narrow)
    bad = client.get(
        "/v1/home-assistant/dashboard", params={"prefix": "Böse Präfix"}, headers=world["owner"]
    )
    assert bad.status_code == 422


def test_open_bills_sensors(client: TestClient, world: dict[str, Any]) -> None:
    today = date.today()
    for title, amount, due, kind in (
        ("Handwerker", 42000, today - timedelta(days=2), "transfer"),
        ("Stadtwerke", 8950, today + timedelta(days=5), "transfer"),
        ("Abo", 999, today + timedelta(days=5), "direct_debit"),
    ):
        response = client.post(
            "/v1/open-payments",
            json={"title": title, "creditor_name": title, "amount_minor": amount,
                  "due_date": due.isoformat(), "kind": kind},
            headers=world["owner"],
        )
        assert response.status_code == 201, response.text
    created = _create_token(client, world["owner"], ["ha.payments"])
    snapshot = client.get(
        "/v1/home-assistant/snapshot", params={"category": "payments"},
        headers=_ha(created["token"]),
    ).json()
    by_key = {sensor["key"]: sensor for sensor in snapshot["sensors"]}
    # Lastschriften zaehlen nicht - die kommen von selbst.
    assert by_key["open_bills"]["value"] == 2
    assert by_key["open_bills"]["path"] == "/zahlungen"
    assert [bill["label"] for bill in by_key["open_bills"]["attributes"]["bills"]] == [
        "Handwerker", "Stadtwerke"]
    assert by_key["open_bills_total"]["value"] == 509.5
    assert by_key["open_bills_overdue"]["value"] == 1
