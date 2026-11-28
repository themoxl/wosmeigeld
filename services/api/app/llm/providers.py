"""KI-Anbieter: wohin ein Aufruf geht und was dafuer gilt (Etappe 3).

Vorbild ist die Anbieterwahl in SIA (server/ki/anbieter.py) und im Audit
Companion (audit_companion/ai/providers.py). Jeder Eintrag sagt offen, was
gilt: welche Adresse feststeht, ob ein API-Schluessel noetig ist, ob die Daten
eines Aufrufs den Haushalt verlassen und ob ein Modell ausdruecklich gewaehlt
sein muss. Die Oberflaeche zeigt genau diese Liste (AISettings.providers).

Fest gewaehlt, kein stiller Wechsel (Entscheidung des Besitzers, 11.10.2026):
der Haushalt waehlt einen Anbieter, und nur der wird angesprochen. Faellt er
aus, scheitert der Aufruf mit benanntem Grund - es gibt keinen Rueckfall von
Claude auf LM Studio oder umgekehrt.

Der lokale Anbieter ist zugleich der OpenAI-kompatible: LM Studio, Ollama,
vLLM, llama.cpp - oder ein Cloud-Dienst mit /v1/chat/completions (OpenAI,
Mistral, OpenRouter, Groq ...). Ob dabei Daten das Heimnetz verlassen, haengt
an der Adresse, nicht am Anbieter: home_network() und remote_target() sagen
es (docs/KI-BETRIEB.md). Ein API-Schluessel ist dort freiwillig und an das
Ziel der eingetragenen Adresse gebunden (app/llm/keys.py).

Rein: keine Netz-, keine DB-Zugriffe (auch keine Namensaufloesung).
"""

import ipaddress
import re
from dataclasses import dataclass
from typing import Final, Literal
from urllib.parse import urlsplit

LOCAL: Final = "local"
ANTHROPIC: Final = "anthropic"

# none: nie ein Schluessel; optional: nur wenn hinterlegt (OpenAI-kompatibler
# Dienst hinter der eingetragenen Adresse); required: ohne keinen Aufruf.
KeyNeed = Literal["none", "optional", "required"]


@dataclass(frozen=True)
class Provider:
    """Ein waehlbarer KI-Anbieter.

    url             feste Adresse; None = die Adressen der Einstellung
                    (custom_base_url, dann die Servervorgabe)
    key             "required": ohne hinterlegten Schluessel geht kein Aufruf
                    hinaus; "optional": ein hinterlegter Schluessel geht mit
                    (nur an das Ziel der eingetragenen Adresse)
    leaves_house    True: Daten eines Aufrufs gehen IMMER an einen fremden
                    Dienst. Beim lokalen Anbieter False - ob seine Adresse
                    das Heimnetz verlaesst, sagt remote_target()
    model_required  True: ohne ausdrueckliche Modellwahl kein Aufruf - bei
                    einem Cloud-Anbieter waehlt der Finanzplaner nie selbst
                    ein (womoeglich teures) Modell"""

    id: str
    name: str
    url: str | None
    key: KeyNeed
    leaves_house: bool
    model_required: bool
    hint: str


PROVIDERS: Final[tuple[Provider, ...]] = (
    Provider(
        id=LOCAL,
        name="Lokal oder OpenAI-kompatibel (LM Studio, Ollama, eigener Server, Cloud-Dienst)",
        url=None,
        key="optional",
        leaves_house=False,
        model_required=False,
        hint=(
            "LM Studio oder Ollama auf diesem oder einem anderen Rechner im eigenen Netz – "
            "mit NVIDIA-Karte, Apple Silicon oder nur auf der CPU – oder ein Dienst mit "
            "OpenAI-kompatibler Schnittstelle (/v1/chat/completions), auf Wunsch mit "
            "API-Schlüssel. Kontextfenster und Denkoptionen liest der Finanzplaner selbst ab, "
            "soweit der Server sie meldet."
        ),
    ),
    Provider(
        id=ANTHROPIC,
        name="Anthropic (Claude)",
        url="https://api.anthropic.com",
        key="required",
        leaves_house=True,
        model_required=True,
        hint=(
            "Claude über die Messages-API. Buchungen, Verträge, Dokumenttexte und Fragen "
            "aus dem KI-Feld gehen an Anthropic. Fenster, Antwortgrenze und Denkstufen liest "
            "der Finanzplaner aus der Modellliste; „Kontext höchstens“ begrenzt die Kosten je "
            "Aufruf."
        ),
    ),
)


class ProviderError(ValueError):
    """Unbekannter Anbieter oder unbrauchbare Adresse - der Text sagt, was zu tun ist."""


def provider(provider_id: str | None) -> Provider:
    """Der Eintrag aus PROVIDERS. Ohne Kennung gilt "lokal" (Einstellungen von
    vor der Anbieterwahl); eine unbekannte Kennung scheitert laut."""
    wanted = provider_id or LOCAL
    for entry in PROVIDERS:
        if entry.id == wanted:
            return entry
    raise ProviderError(
        f"Unbekannter KI-Anbieter „{str(wanted)}“ – unter Einstellungen › KI neu wählen."
    )


def target_of(url: str) -> str:
    """Schema://host:port einer Adresse - auch der Standardport wird
    ausgeschrieben, damit http://h und http://h:80 dasselbe Ziel sind.

    Daran ist ein API-Schluessel gebunden (er geht nur an genau dieses Ziel),
    und daran haengt die Messung eines Modells (app/llm/measurements.py)."""
    parts = urlsplit(url.strip())
    scheme = (parts.scheme or "http").lower()
    host = (parts.hostname or "").lower()
    port = parts.port or (443 if scheme == "https" else 80)
    shown = f"[{host}]" if ":" in host else host
    return f"{scheme}://{shown}:{port}"


def readable_target(value: str) -> str:
    """Ziel zum Lesen: der Standardport muss nicht dastehen."""
    if value.startswith("https://") and value.endswith(":443"):
        return value.removesuffix(":443")
    if value.startswith("http://") and value.endswith(":80"):
        return value.removesuffix(":80")
    return value


# Namensendungen, die nur im eigenen Netz aufgeloest werden (RFC 6762
# ".local", RFC 8375 ".home.arpa", verbreitete Router-Vorgaben). Ohne
# Namensaufloesung entscheidet nur der Name: wer einen oeffentlich klingenden
# Namen per eigenem DNS ins Heimnetz zeigt, bekommt den Hinweis trotzdem -
# lieber einmal zu viel gewarnt als Gesundheitsdaten still nach aussen.
_HOME_SUFFIXES: Final = (
    ".local",
    ".lan",
    ".home",
    ".internal",
    ".localdomain",
    ".home.arpa",
    ".fritz.box",
    ".localhost",
)
_HOME_NAMES: Final = frozenset({"localhost", "host.docker.internal", "gateway.docker.internal"})


# Hostnamen nur aus Ziffern bzw. 0x-Hex ("134744072", "0x08080808") loest die
# C-Bibliothek (inet_aton) als IPv4-Adresse auf - sie duerfen deshalb nie als
# "Rechnername ohne Punkt" ins Heimnetz fallen.
_NUMERIC_HOST: Final = re.compile(r"0x[0-9a-f]+|[0-9]+")


def _numeric_host_address(host: str) -> ipaddress.IPv4Address | None:
    """Zahlen-Hostname wie inet_aton lesen: 0x... hexadezimal, fuehrende Null
    oktal, sonst dezimal. None, wenn das keine IPv4-Adresse ergibt."""
    try:
        if host.startswith("0x"):
            return ipaddress.IPv4Address(int(host, 16))
        if host.startswith("0") and host != "0":
            return ipaddress.IPv4Address(int(host, 8))
        return ipaddress.IPv4Address(int(host))
    except ValueError:
        return None


def home_network(url: str | None) -> bool:
    """Liegt die Adresse auf diesem Rechner oder im eigenen Netz?

    True fuer Loopback, private, Link-local- und CGNAT-Adressen (Tailscale
    100.64.0.0/10), fuer localhost, Docker-Hostnamen, Namen ohne Punkt
    (Rechnername im LAN) und die Endungen aus _HOME_SUFFIXES. Alles andere -
    auch eine unlesbare Adresse - gilt als ausserhalb: dann gehen
    Haushaltsdaten ueber das Internet an einen fremden Dienst."""
    if not url:
        return False
    try:
        host = (urlsplit(url.strip()).hostname or "").lower().rstrip(".")
    except ValueError:
        return False
    if not host:
        return False
    address: ipaddress.IPv4Address | ipaddress.IPv6Address | None
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        if not _NUMERIC_HOST.fullmatch(host):
            return host in _HOME_NAMES or "." not in host or host.endswith(_HOME_SUFFIXES)
        address = _numeric_host_address(host)
        if address is None:
            return False
    return not address.is_global and not address.is_multicast and not address.is_unspecified


def same_machine(url: str | None) -> bool:
    """Laeuft der Server unter `url` auf dem Rechner dieses Dienstes?

    Loopback, localhost und die Docker-Hostnamen (ein Container laeuft auf
    demselben Rechner wie sein Host). Nur dann sagt eine Messung der
    Grafikkarte hier etwas ueber den Modellserver aus (gpu_probe)."""
    if not url:
        return False
    try:
        host = (urlsplit(url.strip()).hostname or "").lower().rstrip(".")
    except ValueError:
        return False
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host in _HOME_NAMES


def server_label(url: str | None) -> str:
    """Wie der Server unter `url` in Meldungen heisst - nur Anzeige, keine
    Entscheidung: an den ueblichen Ports LM Studio (1234) bzw. Ollama (11434),
    ausserhalb des Heimnetzes "Der Dienst unter <Ziel>", sonst neutral.
    Passt an den Satzanfang ("... ist nicht erreichbar")."""
    if url:
        try:
            port = urlsplit(url.strip()).port
        except ValueError:
            port = None
        if port == 1234:
            return "LM Studio"
        if port == 11434:
            return "Ollama"
        if not home_network(url):
            return f"Der Dienst unter {readable_target(target_of(url))}"
    return "Der Modellserver"


def effective_base_url(provider_id: str | None, custom_base_url: str | None, default: str) -> str:
    """Adresse, an die ein Aufruf zuerst geht: die feste des Anbieters, sonst
    die des Haushalts, sonst die Servervorgabe (LM_STUDIO_BASE_URL)."""
    fixed = provider(provider_id).url
    if fixed is not None:
        return fixed
    return custom_base_url or default


def remote_target(provider_id: str | None, custom_base_url: str | None, default: str) -> str | None:
    """Ziel (scheme://host:port), an das Haushaltsdaten das Heimnetz
    verlassen - oder None, wenn die wirksame Adresse im eigenen Netz liegt.

    Ein Anbieter, der die Daten immer hinausgibt (Anthropic), hat immer ein
    Ziel. Die Ersatzadressen der Kandidatenliste (127.0.0.1, localhost,
    host.docker.internal) liegen alle im eigenen Netz und aendern daran
    nichts."""
    info = provider(provider_id)
    url = effective_base_url(provider_id, custom_base_url, default)
    if info.leaves_house or not home_network(url):
        return target_of(url)
    return None
