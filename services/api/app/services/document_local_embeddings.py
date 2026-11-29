"""Optionale, ausdrücklich betreiberseitig konfigurierte lokale Embeddings.

Der Haushalt kann weder URL noch Modell vorgeben. Keine Cloud-Konfiguration,
keine Zugangsdaten, keine Redirects und kein Proxy aus der Prozessumgebung.
Die Vektoren stammen immer vom Modell; ohne dieses gibt es nur Volltextsuche.
"""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import math
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

from app.core.config import get_settings

MAX_VECTOR_DIM = 4096
MIN_VECTOR_DIM = 8
MAX_EMBEDDING_INPUTS = 64
_MAX_RESPONSE_BYTES = 12 * 1024 * 1024
_LOCAL_HOSTS = frozenset({"localhost", "host.docker.internal", "ollama", "lm-studio"})
_LAN_NETWORKS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("fc00::/7"),
)


class LocalEmbeddingError(Exception):
    """Ein lokales Embedding-Modell ist nicht verfügbar oder lieferte keine Vektoren."""


@dataclass(frozen=True)
class LocalEmbeddingConfig:
    endpoint: str
    model: str
    model_key: str


def _is_local_host(host: str) -> bool:
    if host in _LOCAL_HOSTS:
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return address.is_loopback or any(address in network for network in _LAN_NETWORKS)


def local_embedding_config(url: str, model: str) -> LocalEmbeddingConfig | None:
    """Absichtlich nur ein serverseitiger OpenAI-kompatibler lokaler /v1-Dienst."""
    if not url.strip() or not model.strip() or len(model.strip()) > 160:
        return None
    try:
        parsed = urlsplit(url.strip())
        port = parsed.port
    except ValueError:
        return None
    host = parsed.hostname
    if (
        parsed.scheme not in {"http", "https"}
        or not host
        or not _is_local_host(host)
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or parsed.path.rstrip("/") != "/v1"
        or port == 0
    ):
        return None
    base = parsed.geturl().rstrip("/")
    endpoint = f"{base}/embeddings"
    model_name = model.strip()
    # Bei einer Änderung des Modells, Endpunkts oder Chunk-Verfahrens ist
    # ein neuer Index nötig. Vektoren verschiedener Modelle nie vergleichen.
    key = hashlib.sha256(f"{endpoint}\0{model_name}\0chunks-v1".encode()).hexdigest()
    return LocalEmbeddingConfig(endpoint=endpoint, model=model_name, model_key=key)


def configured_local_embedding() -> LocalEmbeddingConfig | None:
    settings = get_settings()
    return local_embedding_config(
        settings.household_document_embeddings_url,
        settings.household_document_embeddings_model,
    )


def parse_embeddings(response: object, expected: int) -> list[list[float]]:
    """Prüft Index, Dimensionsgleichheit und endliche, normalisierbare Werte."""
    if not isinstance(response, dict) or not isinstance(response.get("data"), list):
        raise LocalEmbeddingError("Ungültige Embedding-Antwort")
    data = response["data"]
    if len(data) != expected:
        raise LocalEmbeddingError("Unvollständige Embedding-Antwort")
    vectors: dict[int, list[float]] = {}
    dim: int | None = None
    for item in data:
        if not isinstance(item, dict):
            raise LocalEmbeddingError("Ungültiger Vektor")
        index, raw = item.get("index"), item.get("embedding")
        if (
            not isinstance(index, int)
            or isinstance(index, bool)
            or not 0 <= index < expected
            or index in vectors
            or not isinstance(raw, list)
            or not MIN_VECTOR_DIM <= len(raw) <= MAX_VECTOR_DIM
            or (dim is not None and len(raw) != dim)
            or any(isinstance(value, bool) or not isinstance(value, float | int) for value in raw)
        ):
            raise LocalEmbeddingError("Ungültiger Vektor oder Dimensionswechsel")
        dim = len(raw)
        try:
            values = [float(value) for value in raw]
            norm = math.hypot(*values)
        except (OverflowError, ValueError) as exc:
            raise LocalEmbeddingError("Ungültiger Vektorwert") from exc
        if not math.isfinite(norm) or norm <= 0:
            raise LocalEmbeddingError("Ungültige Vektorlänge")
        vectors[index] = [value / norm for value in values]
    return [vectors[index] for index in range(expected)]


async def embed(
    config: LocalEmbeddingConfig, inputs: list[str], *, timeout: float = 20.0
) -> list[list[float]]:
    if not 1 <= len(inputs) <= MAX_EMBEDDING_INPUTS:
        raise LocalEmbeddingError("Embedding-Stapel zu groß")
    try:
        # Nutzdaten sollen auch bei fehlerhafter Proxy-Umgebung nie an einen
        # anderen Dienst gelangen. Der lokale Dienst darf nicht umleiten.
        async with (
            asyncio.timeout(timeout),
            httpx.AsyncClient(
                timeout=httpx.Timeout(timeout, connect=3.0),
                trust_env=False,
                follow_redirects=False,
            ) as client,
            client.stream(
                "POST", config.endpoint, json={"model": config.model, "input": inputs}
            ) as response,
        ):
            if response.status_code != 200:
                raise LocalEmbeddingError("Lokaler Embedding-Dienst nicht verfügbar")
            payload = bytearray()
            async for part in response.aiter_bytes():
                payload.extend(part)
                if len(payload) > _MAX_RESPONSE_BYTES:
                    raise LocalEmbeddingError("Embedding-Antwort zu groß")
            return parse_embeddings(json.loads(payload), len(inputs))
    except (httpx.HTTPError, ValueError, UnicodeError, TimeoutError) as exc:
        # Keine Texte, Modellantworten oder die URL in Fehlern offenlegen.
        raise LocalEmbeddingError("Lokaler Embedding-Dienst nicht verfügbar") from exc
