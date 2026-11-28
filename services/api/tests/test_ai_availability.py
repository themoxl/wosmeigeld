"""KI-Betrieb ohne CUDA: Anbieter, Datenschutz-Ziel und Verfuegbarkeit fuer Thea.

Reine Tests ohne Datenbank und ohne echtes Netz (httpx.MockTransport). Was
hier festgehalten wird (docs/KI-BETRIEB.md, docs/THEA.md 4.6):

* Ob Daten das Heimnetz verlassen, entscheidet die Adresse - nicht der
  Anbieter "lokal": Loopback, private Netze, Docker-Host, Rechnernamen ohne
  Punkt und .fritz.box bleiben drin, https://api.openai.com nicht.
* Ein freiwilliger API-Schluessel eines OpenAI-kompatiblen Dienstes geht nur
  an genau sein Ziel - nie an die Ersatzadressen der Kandidatenliste.
* Verweigert ein Dienst die Modellliste (401), heisst das "Schluessel
  fehlt/abgelehnt", nicht "nicht erreichbar".
* GET /v1/ai/availability ist billig: ausgeschaltete KI fragt keinen Server,
  Ergebnisse werden zwischengespeichert, und ohne Antwort wird nur kurz
  gewartet.
"""

import asyncio
import json
from collections.abc import Callable
from typing import Any

import httpx
import pytest

from app.llm import availability, providers, reasons
from app.llm.discovery import LocalDiscovery, Target, TargetResult, locate_target
from app.llm.gateway import ChatRequest, chat
from app.llm.keys import ApiKey
from app.llm.settings import LLMSettings
from app.llm.window import WindowInfo
from app.schemas.ai import AIModelInfo
from app.services import ai_runtime, ai_service

OPENAI = "https://api.openai.com/v1"
KEY = "sk-proj-test-0123456789-WXYZ"


def _settings(**overrides: Any) -> LLMSettings:
    values: dict[str, Any] = {
        "is_enabled": True,
        "min_confidence": 0.85,
        "custom_base_url": None,
        "model_name": None,
        "temperature": 1.0,
        "request_timeout_seconds": 30.0,
        "answer_reserve_share": 0.25,
        "start_chars_per_token": 3.0,
        "start_estimate_error": 0.15,
        "result_page_share": 0.1,
    }
    values.update(overrides)
    return LLMSettings(**values)


def _with_key(url: str = OPENAI, **overrides: Any) -> LLMSettings:
    return _settings(
        custom_base_url=url,
        api_key=ApiKey(KEY),
        api_key_target=providers.target_of(url),
        **overrides,
    )


def _server(
    handler: Callable[[httpx.Request], httpx.Response],
) -> tuple[httpx.AsyncClient, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    return httpx.AsyncClient(transport=httpx.MockTransport(handle)), seen


@pytest.fixture(autouse=True)
def _fresh_cache() -> Any:
    availability.reset_cache()
    yield
    availability.reset_cache()


# ---------------------------------------------------------------------------
# Heimnetz oder nicht
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:1234/v1",
        "http://127.0.0.1:11434/v1",
        "http://[::1]:1234/v1",
        "http://192.168.178.20:1234/v1",
        "http://10.0.0.5:8000/v1",
        "http://172.20.1.1:8000/v1",
        "http://100.101.1.2:1234/v1",  # Tailscale (CGNAT)
        "http://host.docker.internal:1234/v1",
        "http://ki-rechner:11434/v1",  # Rechnername im LAN
        "http://ki-rechner.fritz.box:1234/v1",
        "http://nas.local:8080/v1",
        "http://gpu.home.arpa:8000/v1",
        "http://3232281108:1234/v1",  # 192.168.178.20 als Zahl
        "http://0x7f000001:1234/v1",  # 127.0.0.1 hexadezimal
    ],
)
def test_addresses_in_the_home_network(url: str) -> None:
    assert providers.home_network(url) is True


@pytest.mark.parametrize(
    "url",
    [
        "https://api.openai.com/v1",
        "https://api.mistral.ai/v1",
        "https://openrouter.ai/api/v1",
        "https://api.groq.com/openai/v1",
        "http://8.8.8.8/v1",
        "https://gpu.example.com/v1",
        "",
        "kein-url",
        "http://[kaputt",
        # Zahlen-Hostnamen: inet_aton liest sie als 8.8.8.8 - kein Rechnername
        "http://134744072:443/v1",
        "http://0x08080808/v1",
        "http://01002004010/v1",
        "http://99999999999/v1",
    ],
)
def test_addresses_outside_or_unreadable_count_as_leaving(url: str) -> None:
    assert providers.home_network(url) is False


def test_remote_target_follows_provider_and_address() -> None:
    lm = "http://host.docker.internal:1234/v1"
    assert providers.remote_target("anthropic", None, lm) == "https://api.anthropic.com:443"
    assert providers.remote_target("local", None, lm) is None
    assert providers.remote_target("local", OPENAI, lm) == "https://api.openai.com:443"
    assert providers.remote_target("local", "http://192.168.1.9:1234/v1", lm) is None
    # Auch eine Servervorgabe ausserhalb des Heimnetzes wird benannt.
    assert providers.remote_target("local", None, OPENAI) == "https://api.openai.com:443"


def test_same_machine_is_only_this_computer() -> None:
    assert providers.same_machine("http://127.0.0.1:1234/v1")
    assert providers.same_machine("http://host.docker.internal:1234/v1")
    assert not providers.same_machine("http://192.168.1.20:1234/v1")
    assert not providers.same_machine(OPENAI)


def test_local_provider_takes_an_optional_key() -> None:
    entry = providers.provider("local")
    assert entry.key == "optional"
    assert entry.url is None and entry.leaves_house is False
    assert "OpenAI-kompatibel" in entry.name


# ---------------------------------------------------------------------------
# Schluessel nur an sein Ziel
# ---------------------------------------------------------------------------


def test_auth_header_only_for_the_bound_target() -> None:
    settings = _with_key()
    assert settings.auth_headers("https://api.openai.com/v1") == {
        "Authorization": f"Bearer {KEY}"
    }
    assert settings.auth_headers("https://api.openai.com:443/v1/") != {}
    # Ersatzadressen der Kandidatenliste bekommen ihn nie.
    for fallback in settings.candidate_urls()[1:]:
        assert settings.auth_headers(fallback) == {}
    assert settings.auth_headers("https://evil.example.com/v1") == {}
    # Ohne Schluessel und bei Anthropic (eigener Client) nichts.
    assert _settings(custom_base_url=OPENAI).auth_headers(OPENAI) == {}
    anthropic = _settings(
        provider="anthropic",
        api_key=ApiKey(KEY),
        api_key_target=providers.target_of("https://api.anthropic.com"),
    )
    assert anthropic.auth_headers("https://api.anthropic.com") == {}


def test_settings_never_show_the_key() -> None:
    assert KEY not in repr(_with_key())


async def test_discovery_and_window_send_the_key_to_the_cloud_service() -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        if request.headers.get("authorization") != f"Bearer {KEY}":
            return httpx.Response(401, json={"error": {"message": "Missing bearer"}})
        if request.url.path == "/v1/models":
            return httpx.Response(
                200, json={"data": [{"id": "gpt-test", "context_window": 128000}]}
            )
        return httpx.Response(404, json={"error": "not found"})

    client, seen = _server(handle)
    async with client:
        found = await locate_target(_with_key(model_name="gpt-test"), client=client)

    assert found.ready, found.message
    assert found.target is not None
    assert found.target.window.effective == 128000
    assert found.base_url == OPENAI
    assert all(request.url.host == "api.openai.com" for request in seen)


async def test_a_refused_model_list_names_the_missing_key() -> None:
    client, _seen = _server(lambda request: httpx.Response(401, json={"error": "no key"}))
    async with client:
        missing = await locate_target(
            _settings(custom_base_url=OPENAI, model_name="gpt-test"), client=client
        )
    assert missing.reason_code == reasons.MODEL_KEY_MISSING
    assert "https://api.openai.com" in (missing.message or "")

    client, _seen = _server(lambda request: httpx.Response(401, json={"error": "bad key"}))
    async with client:
        rejected = await locate_target(_with_key(model_name="gpt-test"), client=client)
    assert rejected.reason_code == reasons.MODEL_KEY_REJECTED
    assert KEY not in (rejected.message or "")


async def test_a_cloud_service_never_picks_a_model_by_itself() -> None:
    """Die Liste eines Cloud-Dienstes enthaelt teure und nicht chatfaehige
    Modelle - "Automatisch" gibt es nur im Heimnetz."""

    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/models") and "/api/" not in request.url.path:
            return httpx.Response(200, json={"data": [{"id": "dall-e-3"}, {"id": "gpt-test"}]})
        return httpx.Response(404)

    client, _seen = _server(handle)
    async with client:
        cloud = await locate_target(_with_key(), client=client)
        lan = await locate_target(
            _settings(custom_base_url="http://192.168.1.20:8000/v1"), client=client
        )

    assert cloud.reason_code == reasons.MODEL_NOT_CHOSEN
    assert cloud.base_url == OPENAI
    assert [model.id for model in cloud.models] == ["dall-e-3", "gpt-test"]
    assert lan.reason_code != reasons.MODEL_NOT_CHOSEN
    assert lan.target is not None and lan.target.model == "dall-e-3"


async def test_chat_sends_the_key_to_the_openai_compatible_endpoint() -> None:
    sent: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "Hallo"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 12, "completion_tokens": 2},
            },
        )

    window = WindowInfo(loaded=None, cap=8192, effective=8192, source="Kontext höchstens")
    target = Target(base_url=OPENAI, model="gpt-test", window=window)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        result = await chat(
            ChatRequest(messages=[{"role": "user", "content": "Hallo?"}]),
            target=target,
            settings=_with_key(),
            client=client,
        )

    assert result.ok, result.message
    assert sent[0].url == httpx.URL("https://api.openai.com/v1/chat/completions")
    assert sent[0].headers["authorization"] == f"Bearer {KEY}"
    assert json.loads(sent[0].content)["max_tokens"] > 0


async def test_chat_to_lm_studio_sends_no_authorization() -> None:
    sent: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(
            200, json={"choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}]}
        )

    window = WindowInfo(loaded=8192, cap=None, effective=8192, source="/api/v1/models")
    target = Target(base_url="http://127.0.0.1:1234/v1", model="qwen3-8b", window=window)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        await chat(
            ChatRequest(messages=[{"role": "user", "content": "Hallo?"}]),
            target=target,
            settings=_with_key(),
            client=client,
        )
    assert "authorization" not in sent[0].headers


# ---------------------------------------------------------------------------
# Verfuegbarkeit
# ---------------------------------------------------------------------------


def _model(**overrides: Any) -> AIModelInfo:
    values: dict[str, Any] = {"id": "qwen3-8b", "kind": "llm", "state": "loaded"}
    values.update(overrides)
    return AIModelInfo(**values)


def _ready(base_url: str, model: AIModelInfo, window: int | None = 16384) -> TargetResult:
    info = WindowInfo(loaded=window, cap=None, effective=window, source="/api/v1/models")
    target = Target(base_url=base_url, model=model.id, window=info, selected=model)
    return TargetResult(target=target, base_url=base_url, models=[model], detailed=True)


def test_vision_is_only_claimed_when_the_server_says_so() -> None:
    assert availability.vision_of(_model(kind="vlm")) is True
    assert availability.vision_of(_model(kind="unknown", capabilities=["image_input"])) is True
    assert availability.vision_of(_model(kind="llm")) is False
    assert availability.vision_of(_model(kind="unknown")) is None
    assert availability.vision_of(None) is None


def test_states_from_the_target_result() -> None:
    local = _settings()
    ready = availability.from_target(local, _ready("http://127.0.0.1:1234/v1", _model(kind="vlm")))
    assert ready.state == "ready"
    assert (ready.model, ready.local, ready.vision, ready.context_window) == (
        "qwen3-8b",
        True,
        True,
        16384,
    )
    assert "auf diesem Rechner" in ready.message
    assert ready.reason_code is None

    lan = availability.from_target(
        _settings(custom_base_url="http://192.168.1.20:11434/v1"),
        _ready("http://192.168.1.20:11434/v1", _model(kind="unknown")),
    )
    assert lan.local is True and lan.vision is None
    assert "im Heimnetz (http://192.168.1.20:11434)" in lan.message

    cloud = availability.from_target(_with_key(), _ready(OPENAI, _model(kind="unknown")))
    assert cloud.local is False
    assert "außerhalb des Heimnetzes" in cloud.message

    def failed(code: str, base_url: str | None = None) -> availability.Availability:
        return availability.from_target(
            local,
            TargetResult(
                target=None,
                base_url=base_url,
                models=[],
                detailed=False,
                reason_code=code,
                message=reasons.describe(code),
            ),
        )

    assert failed(reasons.MODEL_UNAVAILABLE).state == "unreachable"
    # Server laeuft, aber kein chatfaehiges Modell: einzustellen, nicht weg.
    assert failed(reasons.MODEL_UNAVAILABLE, "http://127.0.0.1:1234/v1").state == "not_configured"
    for code in (
        reasons.MODEL_NOT_CHOSEN,
        reasons.MODEL_KEY_MISSING,
        reasons.MODEL_KEY_REJECTED,
        reasons.MODEL_MISSING,
        reasons.MODEL_CONTEXT_UNKNOWN,
    ):
        assert failed(code).state == "not_configured", code
    assert failed(reasons.MODEL_RATE_LIMITED).state == "unreachable"
    assert failed(reasons.AI_DISABLED).state == "disabled"


def test_anthropic_is_never_local() -> None:
    claude = _settings(provider="anthropic", model_name="claude-test")
    result = availability.from_target(
        claude,
        _ready(
            "https://api.anthropic.com",
            _model(id="claude-test", capabilities=["image_input"]),
            200_000,
        ),
    )
    assert result.state == "ready" and result.local is False and result.vision is True
    assert "über Anthropic" in result.message


async def test_disabled_ai_asks_no_server() -> None:
    def never(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"Kein Serverkontakt erwartet: {request.url}")

    client, seen = _server(never)
    async with client:
        result = await availability.check(_settings(is_enabled=False), client=client)
    assert result.state == "disabled"
    assert result.reason_code == reasons.AI_DISABLED
    assert seen == []


def _lm_studio(request: httpx.Request) -> httpx.Response:
    if request.url.path == "/api/v0/models":
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "gemma-test",
                        "type": "vlm",
                        "state": "loaded",
                        "loaded_context_length": 32768,
                        "max_context_length": 131072,
                    }
                ]
            },
        )
    if request.url.path == "/api/v1/models":
        return httpx.Response(
            200,
            json={
                "models": [
                    {
                        "key": "gemma-test",
                        "max_context_length": 131072,
                        "loaded_instances": [
                            {"id": "gemma-test", "config": {"context_length": 32768}}
                        ],
                    }
                ]
            },
        )
    return httpx.Response(404)


async def test_ready_result_is_cached() -> None:
    client, seen = _server(_lm_studio)
    settings = _settings(custom_base_url="http://127.0.0.1:1234/v1")
    async with client:
        first = await availability.check(settings, household_id="h1", client=client)
        asked = len(seen)
        second = await availability.check(settings, household_id="h1", client=client)

    assert first.state == "ready", first.message
    assert first.context_window == 32768 and first.vision is True and first.local is True
    assert second == first
    assert len(seen) == asked  # aus dem Speicher, kein zweiter Serverkontakt


async def test_a_changed_setting_is_checked_again() -> None:
    client, seen = _server(_lm_studio)
    async with client:
        await availability.check(
            _settings(custom_base_url="http://127.0.0.1:1234/v1"), household_id="h1", client=client
        )
        asked = len(seen)
        capped = await availability.check(
            _settings(custom_base_url="http://127.0.0.1:1234/v1", context_cap_tokens=8192),
            household_id="h1",
            client=client,
        )
    assert len(seen) > asked
    assert capped.context_window == 8192


async def test_unreachable_server() -> None:
    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("Verbindung abgelehnt", request=request)

    client, _seen = _server(down)
    async with client:
        result = await availability.check(
            _settings(custom_base_url="http://192.168.1.20:1234/v1"), client=client
        )
    assert result.state == "unreachable"
    assert result.reason_code == reasons.MODEL_UNAVAILABLE
    assert "Rechner mit dem Modell" in result.message
    assert result.local is True


async def test_a_slow_server_does_not_block(monkeypatch: pytest.MonkeyPatch) -> None:
    gate = asyncio.Event()

    async def slow_locate(settings: LLMSettings, *, client: Any = None) -> TargetResult:
        await gate.wait()
        return _ready("http://127.0.0.1:1234/v1", _model())

    monkeypatch.setattr(availability, "locate_target", slow_locate)
    settings = _settings()
    waiting = await availability.check(settings, household_id="h2", wait_seconds=0.05)
    assert waiting.state == "unreachable"
    assert "Keine Antwort innerhalb" in waiting.message

    # Die Pruefung lief weiter und fuellt den Speicher fuer die naechste Frage.
    gate.set()
    for _ in range(50):
        await asyncio.sleep(0)
    later = await availability.check(settings, household_id="h2", wait_seconds=0.05)
    assert later.state == "ready"


async def test_stale_result_comes_back_at_once(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[int] = []
    gate = asyncio.Event()

    async def locate(settings: LLMSettings, *, client: Any = None) -> TargetResult:
        calls.append(1)
        if len(calls) > 1:
            await gate.wait()
        return _ready("http://127.0.0.1:1234/v1", _model())

    monkeypatch.setattr(availability, "locate_target", locate)
    monkeypatch.setattr(availability, "READY_TTL_SECONDS", 0.0)
    settings = _settings()
    first = await availability.check(settings, household_id="h3")
    # Abgelaufen: sofort der letzte Stand, die neue Pruefung haengt noch.
    stale = await availability.check(settings, household_id="h3", wait_seconds=5.0)
    assert stale == first
    await asyncio.sleep(0)
    assert len(calls) == 2  # die Nachpruefung laeuft im Hintergrund
    gate.set()
    for _ in range(50):
        await asyncio.sleep(0)


async def test_an_unexpected_error_is_a_state_not_an_exception(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def broken(settings: LLMSettings, *, client: Any = None) -> TargetResult:
        raise RuntimeError("kaputt")

    monkeypatch.setattr(availability, "locate_target", broken)
    result = await availability.check(_settings(), household_id="h4")
    assert result.state == "unreachable"
    assert "RuntimeError" in result.message


# ---------------------------------------------------------------------------
# Meldungen von Katalog und Status: anbieterabhaengig statt "LM Studio, Port 1234"
# ---------------------------------------------------------------------------


def test_server_label_names_the_configured_server() -> None:
    assert providers.server_label("http://host.docker.internal:1234/v1") == "LM Studio"
    assert providers.server_label("http://192.168.1.20:11434/v1") == "Ollama"
    assert providers.server_label("http://ki-rechner:8000/v1") == "Der Modellserver"
    assert providers.server_label(OPENAI) == "Der Dienst unter https://api.openai.com"
    assert providers.server_label(None) == "Der Modellserver"


async def _catalog(
    monkeypatch: pytest.MonkeyPatch, settings: LLMSettings, found: LocalDiscovery
) -> Any:
    async def discover_local(resolved: LLMSettings, *, client: Any = None) -> LocalDiscovery:
        return found

    async def no_v1(base_url: str, timeout: float = 0) -> list[Any]:
        return []

    monkeypatch.setattr(ai_service, "discover_local", discover_local)
    monkeypatch.setattr(ai_runtime, "list_models", no_v1)
    return await ai_service.get_model_catalog(settings)


async def test_catalog_messages_name_the_server(monkeypatch: pytest.MonkeyPatch) -> None:
    ollama = _settings(custom_base_url="http://192.168.1.20:11434/v1")
    down = await _catalog(monkeypatch, ollama, LocalDiscovery(None, [], False))
    assert down.message == "Ollama ist nicht erreichbar (http://192.168.1.20:11434)."
    assert "LM Studio" not in down.message and "1234" not in down.message

    refused = await _catalog(
        monkeypatch,
        _settings(custom_base_url=OPENAI),
        LocalDiscovery(None, [], False, (OPENAI, 401)),
    )
    assert "https://api.openai.com verweigert die Modellliste (HTTP 401)" in refused.message
    assert "API-Schlüssel" in refused.message

    listed = await _catalog(
        monkeypatch,
        _with_key(),
        LocalDiscovery(OPENAI, [_model(id="gpt-test", kind="unknown", state="unknown")], False),
    )
    assert listed.is_connected is True
    assert "ausdrücklich wählen" in listed.message

    empty = await _catalog(
        monkeypatch, ollama, LocalDiscovery("http://192.168.1.20:11434/v1", [], False)
    )
    assert empty.message == "Ollama läuft, aber es ist kein Modell installiert."


async def test_status_messages_name_the_server(monkeypatch: pytest.MonkeyPatch) -> None:
    def returning(found: TargetResult) -> Any:
        async def locate(settings: LLMSettings, *, client: Any = None) -> TargetResult:
            return found

        return locate

    ollama = _settings(custom_base_url="http://192.168.1.20:11434/v1")
    monkeypatch.setattr(
        ai_service,
        "locate_target",
        returning(
            TargetResult(
                target=None,
                base_url=None,
                models=[],
                detailed=False,
                reason_code=reasons.MODEL_UNAVAILABLE,
                message=reasons.describe(reasons.MODEL_UNAVAILABLE),
            )
        ),
    )
    down = await ai_service.check_lm_studio_health(ollama)
    assert down.message == "Ollama ist nicht erreichbar (http://192.168.1.20:11434)."

    key_missing = reasons.describe(reasons.MODEL_KEY_MISSING, "HTTP 401")
    monkeypatch.setattr(
        ai_service,
        "locate_target",
        returning(
            TargetResult(
                target=None,
                base_url=None,
                models=[],
                detailed=False,
                reason_code=reasons.MODEL_KEY_MISSING,
                message=key_missing,
            )
        ),
    )
    refused = await ai_service.check_lm_studio_health(_settings(custom_base_url=OPENAI))
    assert refused.message == key_missing

    model = _model(id="gpt-test", kind="unknown", state="unknown")
    monkeypatch.setattr(
        ai_service,
        "locate_target",
        returning(
            TargetResult(
                target=None,
                base_url=OPENAI,
                models=[model],
                detailed=False,
                reason_code=reasons.MODEL_NOT_CHOSEN,
                message=reasons.describe(reasons.MODEL_NOT_CHOSEN),
            )
        ),
    )
    unchosen = await ai_service.check_lm_studio_health(_with_key())
    assert unchosen.status == "model_missing"
    assert reasons.MODEL_NOT_CHOSEN in {warning.code for warning in unchosen.warnings}
    assert "LM Studio" not in unchosen.message
