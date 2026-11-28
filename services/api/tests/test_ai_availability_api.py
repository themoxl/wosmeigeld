"""KI-Betrieb ohne CUDA ueber die API - gegen die echte Datenbank, Netz gemockt.

* GET /v1/ai/availability: Format und Zustaende (docs/THEA.md, 4.6); bei
  ausgeschalteter KI ohne Serverkontakt.
* Datenschutz: ein NEUES Ziel ausserhalb des Heimnetzes (Anthropic,
  https://api.openai.com ...) verlangt die Bestaetigung des Owners
  (confirm_remote, sonst 409; Editor 403). Adressen im Heimnetz brauchen sie
  nie, ein schon wirksames Ziel (Bestand) laeuft ohne neue Bestaetigung weiter.
* Freiwilliger API-Schluessel fuer einen OpenAI-kompatiblen Dienst: an die
  Adresse gebunden, nie im Klartext zurueck.
* Laufzeitanzeige: laeuft das Modell auf einem anderen Rechner, wird die GPU
  dieses Rechners nicht als die des Modells ausgegeben.
"""

import uuid
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import psycopg
import pytest
from fastapi.testclient import TestClient

from app.core.config import get_settings
from app.llm import availability, reasons
from app.llm.discovery import Target, TargetResult
from app.llm.settings import LLMSettings
from app.llm.window import WindowInfo
from app.main import app
from app.schemas.ai import AIModelInfo
from app.services import ai_settings_service
from tests.test_household_isolation import _auth_headers, _invite_member, _signup

client = TestClient(app)

_DSN = get_settings().database_url.replace("postgresql+psycopg://", "postgresql://")
OPENAI = "https://api.openai.com/v1"
KEY = "sk-proj-test-key-0123456789-WXYZ"


def _household(prefix: str) -> dict[str, str]:
    token = _signup(f"{prefix}-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-8")
    household = client.post(
        "/v1/households", json={"name": "KI-Betrieb-Testhaushalt"}, headers=_auth_headers(token)
    ).json()
    return {**_auth_headers(token), "X-Household-Id": household["id"]}


@pytest.fixture()
def owner() -> dict[str, str]:
    return _household("aibetrieb")


@pytest.fixture(autouse=True)
def _fresh_availability() -> Any:
    availability.reset_cache()
    yield
    availability.reset_cache()


def _confirmation_stored() -> bool:
    """Hat die Datenbank die Spalten remote_confirmed_* (0001_schema.sql)?
    Ohne sie gilt die Pflicht je Anfrage, gespeichert wird nichts."""
    with psycopg.connect(_DSN) as conn:
        row = conn.execute(
            "select count(*) from information_schema.columns where table_schema = 'public' "
            "and table_name = 'ai_household_settings' and column_name = 'remote_confirmed_target'"
        ).fetchone()
    return bool(row and row[0])


def _settings_put(headers: dict[str, str], **payload: Any) -> Any:
    return client.put("/v1/ai/settings", json=payload, headers=headers)


# ---------------------------------------------------------------------------
# Verfuegbarkeit
# ---------------------------------------------------------------------------


def test_availability_is_disabled_without_asking_a_server(owner: dict[str, str]) -> None:
    assert _settings_put(owner, is_enabled=False).status_code == 200
    never = AsyncMock(side_effect=AssertionError("kein Serverkontakt erwartet"))
    with patch("app.llm.availability.locate_target", never):
        response = client.get("/v1/ai/availability", headers=owner)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["state"] == "disabled"
    assert body["reason_code"] == reasons.AI_DISABLED
    assert body["provider"] == "local"
    assert never.await_count == 0


def test_availability_reports_the_contract_fields(owner: dict[str, str]) -> None:
    model = AIModelInfo(id="qwen3-14b", kind="llm", state="loaded")
    window = WindowInfo(loaded=32768, cap=None, effective=32768, source="/api/v1/models")
    found = TargetResult(
        target=Target(
            base_url="http://127.0.0.1:1234/v1", model=model.id, window=window, selected=model
        ),
        base_url="http://127.0.0.1:1234/v1",
        models=[model],
        detailed=True,
    )
    with patch("app.llm.availability.locate_target", AsyncMock(return_value=found)):
        body = client.get("/v1/ai/availability", headers=owner).json()

    assert set(body) >= {
        "state",
        "provider",
        "model",
        "local",
        "vision",
        "context_window",
        "message",
        "reason_code",
        "checked_at",
    }
    assert body["state"] == "ready"
    assert body["provider"] == "local"
    assert body["model"] == "qwen3-14b"
    assert body["local"] is True
    assert body["vision"] is False
    assert body["context_window"] == 32768
    assert body["reason_code"] is None


def test_availability_unreachable_when_the_model_computer_is_off(owner: dict[str, str]) -> None:
    assert _settings_put(owner, base_url="http://192.168.178.40:1234/v1").status_code == 200
    down = TargetResult(
        target=None,
        base_url=None,
        models=[],
        detailed=False,
        reason_code=reasons.MODEL_UNAVAILABLE,
        message=reasons.describe(reasons.MODEL_UNAVAILABLE, "Keine der Adressen antwortet."),
    )
    with patch("app.llm.availability.locate_target", AsyncMock(return_value=down)):
        body = client.get("/v1/ai/availability", headers=owner).json()
    assert body["state"] == "unreachable"
    assert body["local"] is True
    assert body["context_window"] is None


# ---------------------------------------------------------------------------
# Datenschutz: Daten verlassen das Heimnetz
# ---------------------------------------------------------------------------


def test_home_network_addresses_need_no_confirmation(owner: dict[str, str]) -> None:
    for url in (
        "http://192.168.178.40:11434/v1",
        "http://ki-rechner:1234/v1",
        "http://host.docker.internal:1234/v1",
    ):
        response = _settings_put(owner, base_url=url)
        assert response.status_code == 200, (url, response.text)
        assert response.json()["privacy"]["leaves_home"] is False


def test_a_cloud_address_needs_the_owners_confirmation(owner: dict[str, str]) -> None:
    editor = _invite_member(client, owner, owner["X-Household-Id"], "editor", "aibetrieb-ed")

    refused = _settings_put(owner, base_url=OPENAI)
    assert refused.status_code == 409
    assert "Heimnetz" in refused.json()["detail"]
    assert "https://api.openai.com" in refused.json()["detail"]
    # Nichts gespeichert.
    assert client.get("/v1/ai/settings", headers=owner).json()["privacy"]["leaves_home"] is False

    assert _settings_put(editor, base_url=OPENAI, confirm_remote=True).status_code == 403

    accepted = _settings_put(owner, base_url=OPENAI, confirm_remote=True)
    assert accepted.status_code == 200, accepted.text
    privacy = accepted.json()["privacy"]
    assert privacy["leaves_home"] is True
    assert privacy["target"] == "https://api.openai.com"
    assert "Gesundheitsdokumente" in privacy["message"]
    if _confirmation_stored():
        assert privacy["confirmed"] is True and privacy["confirmed_at"]

    # Unveraendertes Ziel: weitere Aenderungen brauchen keine Bestaetigung,
    # auch nicht vom Editor.
    assert _settings_put(editor, temperature=0.4).status_code == 200
    # Zurueck ins Heimnetz geht immer.
    back = _settings_put(editor, base_url="http://192.168.178.40:1234/v1")
    assert back.status_code == 200
    assert back.json()["privacy"]["leaves_home"] is False
    # Wieder zum schon bestaetigten Ziel: nur mit gespeicherter Bestaetigung
    # ohne neue Rueckfrage.
    again = _settings_put(owner, base_url=OPENAI)
    assert again.status_code == (200 if _confirmation_stored() else 409)


def test_switching_to_anthropic_needs_confirmation(owner: dict[str, str]) -> None:
    refused = _settings_put(owner, provider="anthropic")
    assert refused.status_code == 409
    assert "an Anthropic" in refused.json()["detail"]
    accepted = _settings_put(owner, provider="anthropic", confirm_remote=True)
    assert accepted.status_code == 200
    assert accepted.json()["privacy"]["target"] == "https://api.anthropic.com"


def test_an_existing_remote_address_keeps_working(owner: dict[str, str]) -> None:
    """Bestand: eine schon wirksame entfernte Adresse (von vor der
    Bestaetigungspflicht) bricht nicht - nur ein Hinweis, der sich
    nachholen laesst."""
    with psycopg.connect(_DSN) as conn:
        conn.execute(
            "update ai_household_settings set custom_base_url = %s where household_id = %s",
            ("https://api.mistral.ai/v1", owner["X-Household-Id"]),
        )

    assert _settings_put(owner, model_name="mistral-small-latest").status_code == 200
    privacy = client.get("/v1/ai/settings", headers=owner).json()["privacy"]
    assert privacy["leaves_home"] is True and privacy["confirmed"] is False
    assert "nachholen" in privacy["message"]

    confirmed = _settings_put(owner, confirm_remote=True)
    assert confirmed.status_code == 200
    if _confirmation_stored():
        assert confirmed.json()["privacy"]["confirmed"] is True


# ---------------------------------------------------------------------------
# Freiwilliger Schluessel eines OpenAI-kompatiblen Dienstes
# ---------------------------------------------------------------------------


async def _resolved(household_id: str) -> LLMSettings:
    from app.core.db import get_session_factory

    async with get_session_factory()() as session:
        return await ai_settings_service.resolve(session, uuid.UUID(household_id))


async def test_local_key_is_bound_to_the_address(owner: dict[str, str]) -> None:
    editor = _invite_member(client, owner, owner["X-Household-Id"], "editor", "aibetrieb-k")
    # Ohne Adresse kein Ziel.
    assert (
        client.put("/v1/ai/provider-keys/local", json={"api_key": KEY}, headers=owner).status_code
        == 400
    )
    assert (
        client.put(
            "/v1/ai/provider-keys/local",
            json={"api_key": KEY, "base_url": OPENAI},
            headers=editor,
        ).status_code
        == 403
    )

    # Vor dem Speichern der Adresse hinterlegbar - gebunden an ihr Ziel.
    stored = client.put(
        "/v1/ai/provider-keys/local", json={"api_key": KEY, "base_url": OPENAI}, headers=owner
    )
    assert stored.status_code == 200, stored.text
    assert stored.json()["target"] == "https://api.openai.com"
    assert stored.json()["stored"] is True and stored.json()["ending"] == "…WXYZ"
    assert KEY not in stored.text

    assert _settings_put(owner, base_url=OPENAI, confirm_remote=True).status_code == 200
    view = client.get("/v1/ai/settings", headers=owner)
    assert KEY not in view.text
    local = next(item for item in view.json()["provider_keys"] if item["provider"] == "local")
    assert local["stored"] is True and local["target"] == "https://api.openai.com"

    resolved = await _resolved(owner["X-Household-Id"])
    assert resolved.api_key is not None and resolved.api_key.reveal() == KEY
    assert resolved.auth_headers(OPENAI) == {"Authorization": f"Bearer {KEY}"}
    assert resolved.auth_headers("http://127.0.0.1:1234/v1") == {}

    removed = client.delete(
        "/v1/ai/provider-keys/local", params={"base_url": OPENAI}, headers=owner
    )
    assert removed.status_code == 200 and removed.json()["stored"] is False
    assert (await _resolved(owner["X-Household-Id"])).api_key is None


def test_a_broken_address_is_no_key_target(owner: dict[str, str]) -> None:
    response = client.put(
        "/v1/ai/provider-keys/local",
        json={"api_key": KEY, "base_url": "api.openai.com"},
        headers=owner,
    )
    assert response.status_code == 400
    assert "keine gültige Server-Adresse" in response.json()["detail"]


# ---------------------------------------------------------------------------
# Laufzeitanzeige: GPU nur, wenn das Modell hier laeuft
# ---------------------------------------------------------------------------


def test_runtime_does_not_report_this_gpu_for_a_model_elsewhere(owner: dict[str, str]) -> None:
    resolved = SimpleNamespace(
        provider="local",
        model_name=None,
        reasoning=None,
        reasoning_effort=lambda: None,
        candidate_urls=lambda: ["http://192.168.178.40:11434/v1", "http://127.0.0.1:1234/v1"],
        context_cap_tokens=8192,
    )
    probe = AsyncMock(side_effect=AssertionError("GPU dieses Rechners nicht fragen"))
    with (
        patch(
            "app.api.v1.routes.ai.ai_settings_service.resolve", AsyncMock(return_value=resolved)
        ),
        patch("app.api.v1.routes.ai.ai_runtime.list_models", AsyncMock(return_value=[])),
        patch(
            "app.api.v1.routes.ai.discover",
            AsyncMock(return_value=("http://192.168.178.40:11434/v1", [], False)),
        ),
        patch("app.api.v1.routes.ai.gpu_probe.probe", probe),
    ):
        data = client.get("/v1/ai/runtime", headers=owner).json()

    assert probe.await_count == 0
    assert data["gpus"] == []
    assert "anderen Rechner" in data["gpu_detail"]
    assert data["message"].startswith("Ollama antwortet")
    assert data["window"]["effective"] == 8192
