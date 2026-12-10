"""REST-Client fuer Paperless-ngx.

Nur, was die offenen Zahlungen brauchen: neue Dokumente seit einem Zeitpunkt
lesen (samt OCR-Text), Namen von Korrespondent und Dokumenttyp nachschlagen,
die Vorschau holen und zwei Tags anlegen bzw. setzen.

Jede Antwort wird geprueft, bevor sie weitergeht: eine geaenderte
Schnittstelle soll als klarer Fehler auffallen, nicht als stillschweigend leere
Liste. Seiten werden selbst hochgezaehlt statt dem `next`-Verweis zu folgen -
der nennt die Adresse, unter der Paperless sich selbst kennt, und die ist
hinter einem Proxy oft eine andere als die eingetragene.

Der Client meldet sich mit eigenem Namen (User-Agent "wosmeigeld/...").
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, date, datetime
from types import TracebackType
from typing import Any, Final
from urllib.parse import urlsplit, urlunsplit

import httpx

from app.bank.sealing import Pin
from app.core.version import app_version

logger = logging.getLogger(__name__)

_TIMEOUT: Final = httpx.Timeout(30.0, connect=10.0)
# Seitengroesse beim Lesen der Dokumentliste. Paperless erlaubt mehr; 50
# halten eine Antwort samt OCR-Text klein genug fuer einen langsamen NAS.
PAGE_SIZE: Final = 50
# Hoechstens so viele Seiten je Lauf - ein Schutz gegen eine Schleife, falls
# Paperless die Seitenzaehlung ignoriert. 50 x 50 = 2500 Dokumente.
MAX_PAGES: Final = 50
# Groesste Vorschau, die die API durchreicht (die Oberflaeche zeigt sie im
# Browser an; ein eingescanntes Buch braucht hier niemand).
MAX_PREVIEW_BYTES: Final = 40 * 1024 * 1024


class PaperlessError(Exception):
    """Allgemeiner Fehler; der Text ist fuer Menschen gedacht."""


class PaperlessAuthError(PaperlessError):
    """Paperless hat den Schluessel abgelehnt (401/403)."""


class PaperlessUnreachable(PaperlessError):
    """Netz, Zeitueberschreitung oder Serverfehler - spaeter erneut versuchen."""


class PaperlessProtocolError(PaperlessError):
    """Die Antwort passt nicht zu dem, was Paperless-ngx sonst liefert."""


class PaperlessNotFound(PaperlessError):
    """Das Dokument gibt es in Paperless nicht (mehr) oder es ist nicht sichtbar."""


def normalize_base_url(raw: str | None) -> str:
    """'http://nas:8010/', 'http://nas:8010/api' -> 'http://nas:8010'.

    Nur http und https; Pfade vor /api bleiben (Paperless unter einem
    Unterpfad hinter einem Proxy)."""
    value = str(raw or "").strip()
    if not value:
        raise PaperlessError("Keine Paperless-Adresse eingegeben.")
    if "://" not in value:
        value = "http://" + value
    parts = urlsplit(value)
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        raise PaperlessError(
            "Die Adresse muss mit http:// oder https:// beginnen, z. B. http://paperless:8000."
        )
    if parts.username or parts.password:
        raise PaperlessError(
            "Bitte keine Zugangsdaten in die Adresse schreiben – dafür gibt es den Schlüssel."
        )
    path = parts.path.rstrip("/")
    if path.endswith("/api"):
        path = path[: -len("/api")]
    normalized = urlunsplit((parts.scheme, parts.netloc, path, "", ""))
    if len(normalized) > 300 or any(ch.isspace() for ch in normalized):
        raise PaperlessError("Die Adresse ist ungültig.")
    return normalized


def document_url(base_url: str, paperless_id: int) -> str:
    """Adresse des Dokuments in der Paperless-Oberflaeche."""
    return f"{base_url.rstrip('/')}/documents/{int(paperless_id)}/details"


@dataclass(frozen=True)
class PaperlessDocument:
    id: int
    title: str
    content: str
    correspondent_id: int | None
    document_type_id: int | None
    created: date | None
    added: datetime | None
    tags: tuple[int, ...]


@dataclass(frozen=True)
class Download:
    content: bytes
    content_type: str
    filename: str | None


def _int_or_none(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    return None


def _parse_datetime(value: Any) -> datetime | None:
    if not value:
        return None
    text = str(value).strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _parse_date(value: Any) -> date | None:
    if not value:
        return None
    text = str(value).strip()
    try:
        return date.fromisoformat(text[:10])
    except ValueError:
        return None


def parse_document(raw: Any) -> PaperlessDocument:
    if not isinstance(raw, dict) or not isinstance(raw.get("id"), int):
        raise PaperlessProtocolError("Paperless lieferte ein Dokument ohne gültige ID.")
    tags = raw.get("tags") or []
    if not isinstance(tags, list):
        raise PaperlessProtocolError("Paperless lieferte Tags in unbekannter Form.")
    return PaperlessDocument(
        id=int(raw["id"]),
        title=str(raw.get("title") or "").strip(),
        content=str(raw.get("content") or ""),
        correspondent_id=_int_or_none(raw.get("correspondent")),
        document_type_id=_int_or_none(raw.get("document_type")),
        # Paperless 2.x+: "created" ist ein Datum; aeltere Fassungen liefern
        # einen Zeitstempel - beides ergibt hier den Kalendertag.
        created=_parse_date(raw.get("created_date") or raw.get("created")),
        added=_parse_datetime(raw.get("added")),
        tags=tuple(int(tag) for tag in tags if isinstance(tag, int)),
    )


class PaperlessClient:
    """Eine Verbindung zu Paperless. Als async-Kontextmanager."""

    def __init__(
        self,
        base_url: str,
        token: Pin,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._base = normalize_base_url(base_url)
        self._client = httpx.AsyncClient(
            timeout=_TIMEOUT,
            transport=transport,
            follow_redirects=False,
            headers={
                "Accept": "application/json",
                "Authorization": f"Token {token.reveal()}",
                "User-Agent": f"wosmeigeld/{app_version()} (offene Zahlungen)",
            },
        )
        self._names: dict[tuple[str, int], str | None] = {}

    @property
    def base_url(self) -> str:
        return self._base

    async def __aenter__(self) -> PaperlessClient:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        await self._client.aclose()

    async def aclose(self) -> None:
        await self._client.aclose()

    async def _request(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        url = f"{self._base}/api/{path.lstrip('/')}"
        try:
            response = await self._client.request(method, url, **kwargs)
        except httpx.TimeoutException as exc:
            raise PaperlessUnreachable("Paperless antwortet nicht (Zeitüberschreitung).") from exc
        except httpx.HTTPError as exc:
            logger.warning("Paperless nicht erreichbar: %s", type(exc).__name__)
            raise PaperlessUnreachable(
                "Paperless ist nicht erreichbar – Adresse und Netz prüfen."
            ) from exc
        if response.status_code in (401, 403):
            raise PaperlessAuthError(
                "Paperless hat den Schlüssel abgelehnt oder ihm fehlen Rechte."
            )
        if response.status_code == 404:
            raise PaperlessNotFound("Paperless kennt diese Adresse bzw. dieses Dokument nicht.")
        if 300 <= response.status_code < 400:
            raise PaperlessProtocolError(
                "Paperless leitet um – vermutlich stimmt die Adresse nicht "
                "(http statt https oder ein fehlender Unterpfad)."
            )
        if response.status_code >= 500:
            raise PaperlessUnreachable(
                f"Paperless meldet einen Serverfehler ({response.status_code})."
            )
        if response.status_code >= 400:
            raise PaperlessProtocolError(
                f"Paperless hat die Anfrage abgelehnt ({response.status_code})."
            )
        return response

    async def _json(self, method: str, path: str, **kwargs: Any) -> Any:
        response = await self._request(method, path, **kwargs)
        try:
            return response.json()
        except ValueError as exc:
            raise PaperlessProtocolError(
                "Paperless lieferte kein JSON – ist die Adresse wirklich Paperless-ngx?"
            ) from exc

    async def check(self) -> int:
        """Verbindung und Leserecht pruefen; liefert die Zahl sichtbarer Dokumente."""
        body = await self._json("GET", "documents/", params={"page_size": 1})
        if not isinstance(body, dict) or not isinstance(body.get("count"), int):
            raise PaperlessProtocolError(
                "Die Antwort sieht nicht nach Paperless-ngx aus – stimmt die Adresse?"
            )
        return int(body["count"])

    async def documents_added_since(
        self, *, after: datetime | None, since_day: date
    ) -> AsyncIterator[PaperlessDocument]:
        """Dokumente in Reihenfolge ihres Hinzufuegens: nach `after` (Zeitstempel
        des zuletzt gesehenen Dokuments) bzw. ab `since_day`, wenn noch keins
        gesehen wurde."""
        params: dict[str, Any] = {"ordering": "added", "page_size": PAGE_SIZE}
        if after is not None:
            params["added__gt"] = after.astimezone(UTC).isoformat()
        else:
            params["added__date__gte"] = since_day.isoformat()
        for page in range(1, MAX_PAGES + 1):
            body = await self._json("GET", "documents/", params={**params, "page": page})
            if not isinstance(body, dict) or not isinstance(body.get("results"), list):
                raise PaperlessProtocolError("Paperless lieferte keine Dokumentliste.")
            for raw in body["results"]:
                yield parse_document(raw)
            if not body.get("next"):
                return
        logger.warning("Paperless: mehr als %d Seiten neue Dokumente, Rest im naechsten Lauf",
                       MAX_PAGES)

    async def _name(self, kind: str, object_id: int | None) -> str | None:
        if object_id is None:
            return None
        key = (kind, object_id)
        if key not in self._names:
            try:
                body = await self._json("GET", f"{kind}/{int(object_id)}/")
            except (PaperlessNotFound, PaperlessAuthError):
                # Ohne Recht auf Korrespondenten bleibt der Name leer - das
                # Dokument selbst ist trotzdem lesbar.
                body = None
            name = body.get("name") if isinstance(body, dict) else None
            self._names[key] = (str(name).strip() or None) if name else None
        return self._names[key]

    async def correspondent_name(self, object_id: int | None) -> str | None:
        return await self._name("correspondents", object_id)

    async def document_type_name(self, object_id: int | None) -> str | None:
        return await self._name("document_types", object_id)

    async def document(self, paperless_id: int) -> PaperlessDocument:
        return parse_document(await self._json("GET", f"documents/{int(paperless_id)}/"))

    async def find_tag(self, name: str) -> int | None:
        body = await self._json(
            "GET", "tags/", params={"name__iexact": name, "page_size": PAGE_SIZE}
        )
        if not isinstance(body, dict) or not isinstance(body.get("results"), list):
            raise PaperlessProtocolError("Paperless lieferte keine Tag-Liste.")
        for raw in body["results"]:
            if (
                isinstance(raw, dict)
                and isinstance(raw.get("id"), int)
                and str(raw.get("name") or "").strip().lower() == name.strip().lower()
            ):
                return int(raw["id"])
        return None

    async def ensure_tag(self, name: str, color: str) -> int:
        """Tag suchen, sonst anlegen - ohne automatische Zuweisung
        (matching_algorithm 0), sonst klebte Paperless ihn an neue Dokumente."""
        found = await self.find_tag(name)
        if found is not None:
            return found
        body = await self._json(
            "POST",
            "tags/",
            json={"name": name.strip(), "color": color, "matching_algorithm": 0, "match": ""},
        )
        if not isinstance(body, dict) or not isinstance(body.get("id"), int):
            raise PaperlessProtocolError("Paperless hat den Tag nicht angelegt.")
        return int(body["id"])

    async def modify_tags(
        self, paperless_id: int, *, add: list[int], remove: list[int]
    ) -> None:
        """Tags eines Dokuments aendern, ohne die uebrigen anzufassen."""
        if not add and not remove:
            return
        await self._request(
            "POST",
            "documents/bulk_edit/",
            json={
                "documents": [int(paperless_id)],
                "method": "modify_tags",
                "parameters": {"add_tags": add, "remove_tags": remove},
            },
        )

    async def download(self, paperless_id: int, kind: str) -> Download:
        """'preview' (PDF bzw. Original) oder 'thumb' (Vorschaubild)."""
        if kind not in {"preview", "thumb"}:
            raise ValueError(kind)
        response = await self._request("GET", f"documents/{int(paperless_id)}/{kind}/")
        content = response.content
        if len(content) > MAX_PREVIEW_BYTES:
            raise PaperlessError(
                "Das Dokument ist für die Vorschau zu groß – bitte in Paperless öffnen."
            )
        content_type = response.headers.get("content-type", "application/octet-stream")
        filename = None
        disposition = response.headers.get("content-disposition", "")
        if "filename=" in disposition:
            filename = disposition.split("filename=", 1)[1].strip().strip('"') or None
        return Download(content=content, content_type=content_type, filename=filename)
