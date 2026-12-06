"""Einmal-Anmeldelink fuer das Home-Assistant-Panel, ohne Datenbank.

Prueft den Aufruf von Supabase Auth (GoTrue) mit einem httpx.MockTransport:
zurueck kommt nur der gehashte Code und seine Art, Fehler bleiben stabile
Codes ohne GoTrue-Text. Freigabe, Bremse und die echte Anmeldung gegen ein
lokales Supabase stehen in test_home_assistant.py.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException

from app.auth.ha_token import HaPrincipal
from app.services import ha_login_service

HASH = "0123456789abcdef" * 3 + "01234567"  # 56 Hex-Zeichen wie bei GoTrue
EMAIL = "person@finanzplaner.test"


@pytest.fixture(autouse=True)
def _fresh_limits() -> None:
    ha_login_service.reset_login_rate_limits()


def _serve(
    monkeypatch: pytest.MonkeyPatch, handler: Callable[[httpx.Request], httpx.Response]
) -> None:
    monkeypatch.setattr(ha_login_service, "_transport", httpx.MockTransport(handler))


def _principal() -> HaPrincipal:
    return HaPrincipal(
        token_id=uuid4(),
        token_name="Home Assistant",
        household_id=uuid4(),
        household_label="Musterhaushalt",
        user_id=uuid4(),
        user_label="Alex",
        role="viewer",
        currency="EUR",
        capabilities=frozenset({"ha.read", "ha.login"}),
    )


def _configure(monkeypatch: pytest.MonkeyPatch, *, key: str = "service-key") -> None:
    monkeypatch.setattr(
        ha_login_service,
        "get_settings",
        lambda: SimpleNamespace(supabase_url="http://caddy:80/", supabase_service_role_key=key),
    )

    async def email(_user_id: object) -> str:
        return EMAIL

    monkeypatch.setattr(ha_login_service, "_account_email", email)


async def test_only_hash_and_type_leave_the_server(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200,
            json={
                "id": str(uuid4()),
                "email": EMAIL,
                "action_link": f"http://auth:9999/verify?token={HASH}&type=magiclink",
                "email_otp": "123456",
                "hashed_token": HASH,
                "verification_type": "magiclink",
                "redirect_to": "http://localhost:5173",
            },
        )

    _serve(monkeypatch, handler)
    link = await ha_login_service.generate_magic_link("http://caddy:80", "service-key", EMAIL)
    assert link.model_dump() == {"token_hash": HASH, "type": "magiclink"}
    request = seen[0]
    assert request.method == "POST"
    assert (request.url.host, request.url.path) == ("caddy", "/auth/v1/admin/generate_link")
    assert request.headers["authorization"] == "Bearer service-key"
    assert request.headers["apikey"] == "service-key"
    assert json.loads(request.content) == {"type": "magiclink", "email": EMAIL}


async def test_unconfirmed_accounts_and_missing_type(monkeypatch: pytest.MonkeyPatch) -> None:
    answers = iter(
        [
            {"hashed_token": HASH, "verification_type": "signup"},
            {"hashed_token": HASH},
        ]
    )
    _serve(monkeypatch, lambda _request: httpx.Response(200, json=next(answers)))
    first = await ha_login_service.generate_magic_link("http://caddy:80", "k", EMAIL)
    assert first.type == "signup"
    second = await ha_login_service.generate_magic_link("http://caddy:80", "k", EMAIL)
    assert second.type == "magiclink"


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(422, json={"msg": "Benutzer geheim@example.org nicht gefunden"}),
        httpx.Response(500, text="geheim@example.org"),
        httpx.Response(302, headers={"location": "http://geheim.example/"}),
        httpx.Response(200, text="kein json geheim"),
        httpx.Response(200, json=["geheim"]),
        httpx.Response(200, json={"hashed_token": "kurz"}),
        httpx.Response(200, json={"hashed_token": "a/b?c=geheim&x=" + "a" * 20}),
        httpx.Response(200, json={"hashed_token": HASH, "verification_type": "recovery"}),
    ],
)
async def test_gotrue_failures_become_one_stable_code(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, response: httpx.Response
) -> None:
    _serve(monkeypatch, lambda _request: response)
    with caplog.at_level(logging.DEBUG), pytest.raises(HTTPException) as raised:
        await ha_login_service.generate_magic_link("http://caddy:80", "service-key", EMAIL)
    assert raised.value.status_code == 502
    assert raised.value.detail == "ha_login_failed"
    assert "geheim" not in caplog.text
    assert EMAIL not in caplog.text and "service-key" not in caplog.text


async def test_unreachable_gotrue(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("verbindung abgelehnt", request=request)

    _serve(monkeypatch, handler)
    with pytest.raises(HTTPException) as raised:
        await ha_login_service.generate_magic_link("http://caddy:80", "service-key", EMAIL)
    assert raised.value.status_code == 502 and raised.value.detail == "ha_login_failed"


async def test_without_service_key_there_are_no_links(monkeypatch: pytest.MonkeyPatch) -> None:
    _configure(monkeypatch, key="  ")
    _serve(monkeypatch, lambda _request: pytest.fail("GoTrue darf nicht gefragt werden"))
    with pytest.raises(HTTPException) as raised:
        await ha_login_service.create_login_link(_principal())
    assert raised.value.status_code == 503 and raised.value.detail == "ha_login_unavailable"


async def test_rate_limit_per_token_and_accounts_without_email(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure(monkeypatch)
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return httpx.Response(200, json={"hashed_token": HASH, "verification_type": "magiclink"})

    _serve(monkeypatch, handler)
    monkeypatch.setattr(ha_login_service._login_limiter, "limit", 2)
    principal = _principal()
    for _ in range(2):
        link = await ha_login_service.create_login_link(principal)
        assert link.token_hash == HASH
    assert calls == ["/auth/v1/admin/generate_link"] * 2
    with pytest.raises(HTTPException) as limited:
        await ha_login_service.create_login_link(principal)
    assert limited.value.status_code == 429 and limited.value.detail == "ha_rate_limited"
    # Ein anderer Zugang hat sein eigenes Kontingent.
    assert (await ha_login_service.create_login_link(_principal())).token_hash == HASH

    async def no_email(_user_id: object) -> None:
        return None

    monkeypatch.setattr(ha_login_service, "_account_email", no_email)
    with pytest.raises(HTTPException) as missing:
        await ha_login_service.create_login_link(_principal())
    assert missing.value.status_code == 409 and missing.value.detail == "ha_login_no_email"
