"""Kann Thea gerade antworten? Billige, zwischengespeicherte Verfuegbarkeit.

Die Oberflaeche fragt das oft (Thea-Pille, Eingabefeld, Statusstreifen) -
deutlich oefter, als ein Modellserver angesprochen werden soll, und auch
dann, wenn der Rechner mit dem Modell gerade aus ist. Deshalb:

* Ausgeschaltete KI (ai_household_settings.is_enabled) -> sofort "disabled",
  ohne einen Server anzusprechen.
* Sonst dieselbe Suche wie jeder Modellaufruf (discovery.locate_target:
  Server, Modell, Fenster), aber je Haushalt und Einstellungsstand
  zwischengespeichert: READY_TTL_SECONDS nach einem Erfolg, PROBLEM_TTL_SECONDS
  nach einem Befund (ein wieder eingeschalteter Rechner soll bald auffallen).
* Blockiert nie: Ist ein abgelaufener Eintrag da, kommt er sofort zurueck und
  die Pruefung laeuft im Hintergrund nach (stale-while-revalidate). Ohne
  Eintrag wird hoechstens WAIT_SECONDS gewartet; danach heisst es
  "unreachable", und das Ergebnis der weiterlaufenden Pruefung fuellt den
  Speicher fuer die naechste Frage. Gleichzeitige Fragen teilen sich eine
  Pruefung.
* Wirft nie: jeder unerwartete Fehler wird "unreachable" mit Klartext.

Zustaende (Vertrag docs/THEA.md, Abschnitt 4.6):

  ready           Server, Modell und Fenster bekannt - ein Aufruf ginge hinaus
  not_configured  der Haushalt muss etwas einstellen (Modell waehlen, Schluessel
                  hinterlegen, Modell laden bzw. "Kontext hoechstens" setzen,
                  kein chatfaehiges Modell installiert)
  unreachable     der Server antwortet nicht (Rechner aus, Netz, Dienst gestoppt)
                  oder weist gerade ab (Ratenlimit)
  disabled        KI im Haushalt ausgeschaltet

Kein FastAPI, kein app.services - Worker und KI-Feld duerfen es ebenso nutzen.
"""

import asyncio
import hashlib
import logging
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Final, Literal
from uuid import UUID

import httpx

from app.llm import providers, reasons
from app.llm.discovery import TargetResult, locate_target
from app.llm.settings import LLMSettings
from app.schemas.ai import AIModelInfo

logger = logging.getLogger(__name__)

State = Literal["ready", "not_configured", "unreachable", "disabled"]

# Wie lange ein Ergebnis gilt. Keine KI-Parameter: sie bestimmen nur, wie oft
# der Statusabruf einen Modellserver anspricht.
READY_TTL_SECONDS: Final = 30.0
PROBLEM_TTL_SECONDS: Final = 10.0
# Laengste Wartezeit einer Frage ohne gespeichertes Ergebnis.
WAIT_SECONDS: Final = 3.0

# Gruende, bei denen der Haushalt etwas einstellen muss - der Server ist da
# bzw. die Anfrage ging gar nicht erst hinaus.
_NOT_CONFIGURED: Final = frozenset(
    {
        reasons.MODEL_NOT_CHOSEN,
        reasons.MODEL_KEY_MISSING,
        reasons.MODEL_KEY_REJECTED,
        reasons.MODEL_CREDIT_EXHAUSTED,
        reasons.MODEL_MISSING,
        reasons.MODEL_CONTEXT_UNKNOWN,
        reasons.MODEL_SETTINGS_INVALID,
    }
)


@dataclass(frozen=True)
class Availability:
    """Ergebnis einer Pruefung (Form wie schemas.ai.AIAvailability)."""

    state: State
    provider: str
    model: str | None
    local: bool
    vision: bool | None
    context_window: int | None
    message: str
    reason_code: str | None = None
    checked_at: datetime = field(default_factory=lambda: datetime.now(UTC))


@dataclass
class _Entry:
    stored_at: float
    value: Availability


_cache: dict[tuple[str, ...], _Entry] = {}
_running: dict[tuple[str, ...], "asyncio.Task[Availability]"] = {}


def reset_cache() -> None:
    """Nur fuer Tests und nach dem Speichern der Einstellungen."""
    _cache.clear()
    _running.clear()


def vision_of(model: AIModelInfo | None) -> bool | None:
    """Kann das Modell Bilder lesen? LM Studio meldet den Typ (vlm/llm),
    Anthropic die Faehigkeit image_input; die OpenAI-kompatible Liste und
    Ollama sagen nichts dazu - dann None statt einer Vermutung."""
    if model is None:
        return None
    if model.kind == "vlm" or {"vision", "image_input"} & set(model.capabilities):
        return True
    if model.kind in ("llm", "embeddings"):
        return False
    return None


def _cache_key(household_id: UUID | str | None, settings: LLMSettings) -> tuple[str, ...]:
    """Alles, was das Ergebnis aendert. Der Schluessel geht nur als Hash ein
    (nie im Klartext in den Speicher), damit ein neu hinterlegter Schluessel
    sofort neu geprueft wird."""
    key_hash = (
        hashlib.sha256(settings.api_key.reveal().encode("utf-8")).hexdigest()
        if settings.api_key is not None
        else ""
    )
    return (
        str(household_id or ""),
        settings.provider,
        settings.custom_base_url or "",
        settings.model_name or "",
        str(settings.context_cap_tokens or ""),
        settings.api_key_target or "",
        key_hash,
    )


def _is_local(settings: LLMSettings, base_url: str | None) -> bool:
    if settings.provider_info.leaves_house:
        return False
    return providers.home_network(base_url or settings.effective_base_url())


def _where(settings: LLMSettings, base_url: str | None, local: bool) -> str:
    if settings.provider_info.leaves_house:
        return f"über {settings.provider_info.name}"
    url = base_url or settings.effective_base_url()
    if local:
        return (
            "auf diesem Rechner"
            if providers.same_machine(url)
            else f"im Heimnetz ({providers.readable_target(providers.target_of(url))})"
        )
    return f"über {providers.readable_target(providers.target_of(url))} (außerhalb des Heimnetzes)"


def from_target(settings: LLMSettings, found: TargetResult) -> Availability:
    """TargetResult der Suche -> Verfuegbarkeit (rein, ohne Netz)."""
    target = found.target
    local = _is_local(settings, found.base_url)
    model = target.model if target is not None else settings.model_name
    window = target.window.effective if target is not None and target.window.known else None
    vision = vision_of(target.selected if target is not None else None)
    code = found.reason_code
    if found.ready and target is not None:
        name = target.selected.display_name if target.selected is not None else None
        return Availability(
            state="ready",
            provider=settings.provider,
            model=model,
            local=local,
            vision=vision,
            context_window=window,
            message=(
                f"Thea ist bereit: „{name or target.model}“ "
                f"{_where(settings, found.base_url, local)}."
            ),
        )
    if code == reasons.AI_DISABLED:
        state: State = "disabled"
    elif code in _NOT_CONFIGURED or (
        code == reasons.MODEL_UNAVAILABLE and found.base_url is not None
    ):
        # Server laeuft, aber kein chatfaehiges Modell: einzustellen, nicht weg.
        state = "not_configured"
    else:
        state = "unreachable"
    return Availability(
        state=state,
        provider=settings.provider,
        model=model,
        local=local,
        vision=vision,
        context_window=window,
        message=found.message or reasons.describe(code or reasons.MODEL_UNAVAILABLE),
        reason_code=code or reasons.MODEL_UNAVAILABLE,
    )


def disabled(settings: LLMSettings) -> Availability:
    return Availability(
        state="disabled",
        provider=settings.provider,
        model=settings.model_name,
        local=_is_local(settings, None),
        vision=None,
        context_window=None,
        message=reasons.describe(reasons.AI_DISABLED),
        reason_code=reasons.AI_DISABLED,
    )


def _unreachable(settings: LLMSettings, detail: str) -> Availability:
    return Availability(
        state="unreachable",
        provider=settings.provider,
        model=settings.model_name,
        local=_is_local(settings, None),
        vision=None,
        context_window=None,
        message=reasons.describe(reasons.MODEL_UNAVAILABLE, detail),
        reason_code=reasons.MODEL_UNAVAILABLE,
    )


async def _probe(settings: LLMSettings, client: httpx.AsyncClient | None) -> Availability:
    try:
        found = await locate_target(settings, client=client)
    except Exception as exc:  # noqa: BLE001 - eine Statusauskunft darf nie werfen
        logger.warning("KI-Verfuegbarkeit nicht pruefbar: %s", type(exc).__name__)
        return _unreachable(settings, f"Prüfung fehlgeschlagen ({type(exc).__name__}).")
    return from_target(settings, found)


def _ttl(value: Availability) -> float:
    return READY_TTL_SECONDS if value.state == "ready" else PROBLEM_TTL_SECONDS


def _start(
    key: tuple[str, ...], settings: LLMSettings, client: httpx.AsyncClient | None
) -> "asyncio.Task[Availability]":
    """Eine Pruefung je Schluessel; ihr Ergebnis landet im Speicher, auch wenn
    niemand mehr darauf wartet."""
    loop = asyncio.get_running_loop()
    running = _running.get(key)
    if running is not None and not running.done() and running.get_loop() is loop:
        return running
    task = loop.create_task(_probe(settings, client))

    def store(done: "asyncio.Task[Availability]") -> None:
        if _running.get(key) is done:
            del _running[key]
        if done.cancelled() or done.exception() is not None:
            return
        _cache[key] = _Entry(stored_at=time.monotonic(), value=done.result())

    task.add_done_callback(store)
    _running[key] = task
    return task


async def check(
    settings: LLMSettings,
    *,
    household_id: UUID | str | None = None,
    client: httpx.AsyncClient | None = None,
    wait_seconds: float = WAIT_SECONDS,
) -> Availability:
    """Verfuegbarkeit fuer die Einstellungen eines Haushalts (siehe Moduldoc)."""
    if not settings.is_enabled:
        return disabled(settings)
    key = _cache_key(household_id, settings)
    entry = _cache.get(key)
    now = time.monotonic()
    if entry is not None and now - entry.stored_at < _ttl(entry.value):
        return entry.value
    task = _start(key, settings, client)
    if entry is not None:
        # Abgelaufen: sofort den letzten Stand, die Pruefung laeuft nach.
        return entry.value
    try:
        return await asyncio.wait_for(asyncio.shield(task), timeout=wait_seconds)
    except TimeoutError:
        return _unreachable(
            settings,
            f"Keine Antwort innerhalb von {wait_seconds:g} s – ist der Rechner mit dem "
            "Modell eingeschaltet?",
        )
