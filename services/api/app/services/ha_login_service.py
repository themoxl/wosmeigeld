"""Einmal-Anmeldung fuer das Seitenleisten-Panel in Home Assistant.

Die einzige Stelle, an der ein Zugangsschluessel mehr oeffnet als die
Bruecke - und nur mit der ausdruecklichen Freigabe ha.login: Home Assistant
fragt einen Einmal-Code an, baut daraus <Browser-Adresse>/auth/v1/verify und
oeffnet die ganze Web-App im Panel. Supabase Auth (GoTrue) prueft den Code,
leitet mit einer frischen Sitzung zurueck in die App, supabase-js uebernimmt
sie aus der Adresse.

Ablauf hier:
1. Ohne Service-Role-Schluessel (SUPABASE_SERVICE_ROLE_KEY) gibt es keine
   Einmal-Links: 503 ha_login_unavailable.
2. Eigene Bremse je Zugang (30 je Stunde) - jeder Link ist eine neue Sitzung.
3. E-Mail-Adresse der Person des Schluessels nachschlagen (als Login-Rolle,
   wie die Schluesselpruefung in app/auth/ha_token.py).
4. GoTrue-Admin-API: POST /auth/v1/admin/generate_link, Typ "magiclink".
   Zurueck geht nur der gehashte Code und seine Art - nie der fertige Link,
   nie die E-Mail-Adresse, nie eine Antwort von GoTrue (auch nicht ins Log).

Die Sitzung hat genau die Rechte des Kontos (RLS wie bei jeder Anmeldung),
nicht nur die des Haushalts oder der Freigaben des Schluessels.
"""

from __future__ import annotations

import logging
import re
from typing import Final, cast
from uuid import UUID

import httpx
from fastapi import HTTPException, status
from sqlalchemy import text

from app.auth.ha_token import HaPrincipal, SlidingWindow
from app.core.config import get_settings
from app.core.db import get_session_factory
from app.schemas.home_assistant import HaLoginLink, HaLoginLinkType

logger = logging.getLogger(__name__)

LOGIN_LINKS_PER_HOUR: Final = 30
GOTRUE_TIMEOUT_SECONDS: Final = 10.0
LINK_TYPES: Final[frozenset[str]] = frozenset({"magiclink", "signup", "email"})
# GoTrue liefert den Hash heute als 56 Hex-Zeichen (SHA-224); etwas Spielraum
# fuer andere Versionen, aber nichts, was in einer Adresse stoeren koennte.
_TOKEN_HASH: Final = re.compile(r"^[A-Za-z0-9_-]{16,256}$")

_login_limiter = SlidingWindow(LOGIN_LINKS_PER_HOUR, 3600.0)
# Nur fuer Tests: ein httpx.MockTransport statt echter Verbindungen.
_transport: httpx.AsyncBaseTransport | None = None


def reset_login_rate_limits() -> None:
    """Nur fuer Tests."""
    _login_limiter.clear()


def _unavailable() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="ha_login_unavailable"
    )


def _failed() -> HTTPException:
    return HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="ha_login_failed")


async def _account_email(user_id: UUID) -> str | None:
    session_factory = get_session_factory()
    async with session_factory() as session, session.begin():
        await session.execute(text("SET TRANSACTION READ ONLY"))
        email = (
            await session.execute(
                text("select email from auth.users where id = :id and deleted_at is null"),
                {"id": str(user_id)},
            )
        ).scalar_one_or_none()
    cleaned = str(email or "").strip()
    return cleaned or None


async def generate_magic_link(base_url: str, service_key: str, email: str) -> HaLoginLink:
    """Fragt GoTrue nach einem Einmal-Code fuer diese E-Mail-Adresse.

    generate_link verschickt keine E-Mail. Achtung: GoTrue merkt sich den Code
    im selben Feld wie einen Link aus "Passwort vergessen" - ein noch offener
    Ruecksetz-Link der Person wird damit ungueltig.
    """
    try:
        async with httpx.AsyncClient(
            timeout=GOTRUE_TIMEOUT_SECONDS, follow_redirects=False, transport=_transport
        ) as client:
            response = await client.post(
                f"{base_url}/auth/v1/admin/generate_link",
                json={"type": "magiclink", "email": email},
                headers={"Authorization": f"Bearer {service_key}", "apikey": service_key},
            )
    except httpx.HTTPError as exc:
        logger.warning("Home Assistant: Supabase Auth nicht erreichbar (%s)", type(exc).__name__)
        raise _failed() from None
    if not 200 <= response.status_code < 300:
        # Kein Antworttext ins Log: er kann E-Mail-Adresse oder Code enthalten.
        logger.warning(
            "Home Assistant: Supabase Auth lehnt den Anmeldelink ab (HTTP %s)",
            response.status_code,
        )
        raise _failed()
    try:
        body = response.json()
    except ValueError:
        body = None
    token_hash = body.get("hashed_token") if isinstance(body, dict) else None
    link_type = (body.get("verification_type") if isinstance(body, dict) else None) or "magiclink"
    if (
        not isinstance(token_hash, str)
        or not _TOKEN_HASH.fullmatch(token_hash)
        or link_type not in LINK_TYPES
    ):
        logger.warning("Home Assistant: unerwartete Antwort von Supabase Auth")
        raise _failed()
    return HaLoginLink(token_hash=token_hash, type=cast(HaLoginLinkType, link_type))


async def create_login_link(principal: HaPrincipal) -> HaLoginLink:
    """Einmal-Code fuer die Person des Schluessels (Freigabe ha.login vorher pruefen)."""
    settings = get_settings()
    base_url = settings.supabase_url.strip().rstrip("/")
    service_key = settings.supabase_service_role_key.strip()
    if not base_url or not service_key:
        raise _unavailable()
    if not _login_limiter.hit(str(principal.token_id)):
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="ha_rate_limited")
    email = await _account_email(principal.user_id)
    if email is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="ha_login_no_email")
    link = await generate_magic_link(base_url, service_key, email)
    logger.info("Home Assistant: Anmeldelink fuer Zugang %s erzeugt", principal.token_id)
    return link
