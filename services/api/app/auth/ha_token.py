"""Authentifizierung der Home-Assistant-Bruecke.

Ablauf je Anfrage:
1. Bearer-Schluessel formal pruefen (wmg_ha_...), sonst 401 ohne Datenbank.
2. In einer kurzen Transaktion als Login-Rolle den Hash nachschlagen - wie
   die Mitgliedschaftspruefung in app/auth/dependencies.py, nur ohne JWT.
   Widerrufen, abgelaufen, Person nicht mehr aktives Mitglied: abgelehnt.
3. Danach laufen alle Abfragen in eigenen Sitzungen mit den Claims der
   Person und dem Haushaltskontext (ha_session). RLS greift damit wie bei
   einer Anmeldung dieser Person; die Freigaben schraenken nur weiter ein.

Eigene Sitzungen statt einer Sitzung je Anfrage: Thea-Fragen muessen vor dem
Warten committen, damit der Worker sie sieht.
"""

from __future__ import annotations

import json
import re
import threading
import time
from collections import deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated, Final
from uuid import UUID

from fastapi import Depends, Header, HTTPException, Request, status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import HOUSEHOLD_ROLE_KEY
from app.core.db import get_session_factory
from app.services.ha_token_service import (
    effective_scopes,
    hash_token,
    looks_like_token,
    token_status,
)
from app.services.household_document_queries import restrict_to_general_documents

# Grosszuegig fuer eine Integration, die alle 30 s nach Aenderungen fragt;
# eng genug, dass eine aus dem Ruder gelaufene Automation die API nicht
# flutet. Je Prozess (mehrere uvicorn-Worker teilen sich nichts) - das ist
# eine Bremse, keine Abrechnung.
RATE_LIMIT_REQUESTS: Final = 240
RATE_LIMIT_WINDOW_SECONDS: Final = 60.0
# Fehlversuche (unbekannter, widerrufener, abgelaufener Schluessel) je
# Absender. Gezaehlt wird erst NACH der Datenbankpruefung, gebremst schon
# DAVOR - wer Schluessel raet, kommt nach wenigen Versuchen nicht mehr bis
# zur Datenbank.
FAILURE_LIMIT: Final = 30
# Obergrenze der gemerkten Schluessel je Bremse: erfundene Absender koennen
# den Speicher nicht beliebig fuellen.
MAX_TRACKED_KEYS: Final = 10_000
# last_used_at nicht bei jedem Aufruf schreiben (alle 30 s ein UPDATE waere
# reines Rauschen im WAL).
LAST_USED_RESOLUTION_SECONDS: Final = 300
_CLIENT_SAFE = re.compile(r"[^A-Za-z0-9 ._/()+:-]")


class SlidingWindow:
    """Zaehler je Schluessel ueber ein gleitendes Zeitfenster, speicherbegrenzt.

    Aufgeraeumt wird hoechstens einmal je Fenster (O(n), n <= max_keys); wird
    es trotzdem zu voll, fallen die am laengsten ruhenden Schluessel heraus."""

    def __init__(self, limit: int, window: float, max_keys: int = MAX_TRACKED_KEYS) -> None:
        self.limit = limit
        self.window = window
        self.max_keys = max_keys
        self._hits: dict[str, deque[float]] = {}
        self._lock = threading.Lock()
        self._last_prune = time.monotonic()

    def _trim(self, hits: deque[float], now: float) -> None:
        while hits and now - hits[0] > self.window:
            hits.popleft()

    def _prune(self, now: float) -> None:
        if now - self._last_prune < self.window and len(self._hits) < self.max_keys:
            return
        self._last_prune = now
        for key in [k for k, v in self._hits.items() if not v or now - v[-1] > self.window]:
            del self._hits[key]
        if len(self._hits) >= self.max_keys:
            oldest = sorted(self._hits, key=lambda k: self._hits[k][-1])
            for key in oldest[: len(oldest) // 2]:
                del self._hits[key]

    def exceeded(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            hits = self._hits.get(key)
            if hits is None:
                return False
            self._trim(hits, now)
            return len(hits) >= self.limit

    def record(self, key: str) -> None:
        now = time.monotonic()
        with self._lock:
            self._prune(now)
            hits = self._hits.setdefault(key, deque())
            self._trim(hits, now)
            hits.append(now)

    def hit(self, key: str) -> bool:
        """Zaehlt einen Aufruf; False (ohne Zaehlung), wenn das Limit erreicht ist."""
        if self.exceeded(key):
            return False
        self.record(key)
        return True

    def clear(self) -> None:
        with self._lock:
            self._hits.clear()


_token_limiter = SlidingWindow(RATE_LIMIT_REQUESTS, RATE_LIMIT_WINDOW_SECONDS)
_failure_limiter = SlidingWindow(FAILURE_LIMIT, RATE_LIMIT_WINDOW_SECONDS)


def reset_rate_limits() -> None:
    """Nur fuer Tests."""
    _token_limiter.clear()
    _failure_limiter.clear()


def _client_key(request: Request) -> str:
    # Hinter Caddy ist der unmittelbare Absender immer der Proxy; dessen
    # X-Forwarded-For nennt den eigentlichen Absender. Faelschbar ist das
    # nur fuer die Fehlversuchsbremse, die speicherbegrenzt bleibt.
    forwarded = request.headers.get("x-forwarded-for", "")
    first = forwarded.split(",")[0].strip()
    if first:
        return first[:64]
    return request.client.host if request.client else "unbekannt"


def _too_many() -> HTTPException:
    return HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="ha_rate_limited")


def _client_label(user_agent: str | None) -> str | None:
    if not user_agent:
        return None
    cleaned = _CLIENT_SAFE.sub("", user_agent).strip()
    return cleaned[:120] or None


@dataclass(frozen=True)
class HaPrincipal:
    """Wer fragt: Schluessel, Person, Haushalt und die heute wirksamen Freigaben."""

    token_id: UUID
    token_name: str
    household_id: UUID
    household_label: str
    user_id: UUID
    user_label: str
    role: str
    currency: str
    capabilities: frozenset[str]

    def has(self, *scopes: str) -> bool:
        return all(scope in self.capabilities for scope in scopes)

    def require(self, *scopes: str) -> None:
        if not self.has(*scopes):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="insufficient_scope")

    @property
    def can_edit(self) -> bool:
        return self.role in ("owner", "editor")


async def authenticate_ha(
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
    user_agent: Annotated[str | None, Header()] = None,
) -> HaPrincipal:
    if authorization is None or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="missing_bearer_token")
    token = authorization.removeprefix("Bearer ").strip()
    if not looks_like_token(token):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid_token")
    client_key = _client_key(request)
    if _failure_limiter.exceeded(client_key):
        raise _too_many()
    token_hash = hash_token(token)

    session_factory = get_session_factory()
    async with session_factory() as session, session.begin():
        # Bewusst als Login-Rolle (vor SET ROLE): Der Schluessel ist die
        # Anmeldung, es gibt noch keine Person, unter der RLS pruefen koennte.
        row = (
            await session.execute(
                text(
                    "select t.id, t.household_id, t.user_id, t.name, t.scopes, t.expires_at, "
                    "       t.revoked_at, t.last_used_at, t.last_client, "
                    "       hm.role as member_role, hm.status as member_status, "
                    "       h.name as household_name, h.status as household_status, "
                    "       h.base_currency, p.display_name, "
                    "       split_part(coalesce(u.email, ''), '@', 1) as email_name, "
                    "       (u.deleted_at is not null "
                    "        or coalesce(u.banned_until > now(), false)) as account_disabled, "
                    "       (select hp.name from household_people hp "
                    "         where hp.household_id = t.household_id "
                    "           and hp.member_user_id = t.user_id and hp.is_active "
                    "         order by hp.sort_order limit 1) as person_name "
                    "from ha_access_tokens t "
                    "join households h on h.id = t.household_id "
                    "left join household_members hm "
                    "  on hm.household_id = t.household_id and hm.user_id = t.user_id "
                    "left join profiles p on p.user_id = t.user_id "
                    "left join auth.users u on u.id = t.user_id "
                    "where t.token_hash = :token_hash"
                ),
                {"token_hash": token_hash},
            )
        ).first()
        if row is None:
            _failure_limiter.record(client_key)
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid_token")
        # Gesperrtes oder geloeschtes Konto (Supabase Auth): der Zugang erlischt
        # mit, auch wenn niemand an Home Assistant denkt.
        state = token_status(
            revoked_at=row.revoked_at,
            expires_at=row.expires_at,
            member_active=row.member_status == "active"
            and row.household_status == "active"
            and not row.account_disabled,
        )
        if state != "active":
            _failure_limiter.record(client_key)
        if state == "revoked":
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="ha_token_revoked")
        if state == "expired":
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="ha_token_expired")
        if state == "inactive":
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="ha_member_inactive")
        if not _token_limiter.hit(str(row.id)):
            raise _too_many()

        client = _client_label(user_agent)
        now = datetime.now(UTC)
        stale = (
            row.last_used_at is None
            or (now - row.last_used_at).total_seconds() > LAST_USED_RESOLUTION_SECONDS
        )
        if stale or (client is not None and client != row.last_client):
            await session.execute(
                text(
                    "update ha_access_tokens set last_used_at = now(), "
                    "last_client = coalesce(:client, last_client) where id = :id"
                ),
                {"id": str(row.id), "client": client},
            )

    role = str(row.member_role)
    # Anzeigename, sonst verknuepfte Haushaltsperson, sonst der Namensteil der
    # eigenen E-Mail-Adresse (Home Assistant gehoert derselben Person).
    label = (row.display_name or row.person_name or row.email_name or "").strip()[
        :80
    ] or "Haushaltsmitglied"
    return HaPrincipal(
        token_id=UUID(str(row.id)),
        token_name=str(row.name),
        household_id=UUID(str(row.household_id)),
        household_label=str(row.household_name),
        user_id=UUID(str(row.user_id)),
        user_label=label,
        role=role,
        currency=str(row.base_currency or "EUR"),
        capabilities=frozenset(effective_scopes(list(row.scopes or []), role=role)),
    )


HaPrincipalDep = Annotated[HaPrincipal, Depends(authenticate_ha)]


@asynccontextmanager
async def ha_session(
    principal: HaPrincipal, *, read_only: bool = True, timeout_ms: int = 20_000
) -> AsyncIterator[AsyncSession]:
    """Sitzung mit den RLS-Rechten der Person des Schluessels.

    read_only=True (Standard) setzt die Transaktion auf READ ONLY: Lesende
    Bruecken-Endpunkte koennen damit garantiert nichts veraendern - auch
    nicht ueber eine Dienstfunktion, die beim Lesen etwas anlegen wuerde.
    """
    session_factory = get_session_factory()
    async with session_factory() as session, session.begin():
        if read_only:
            await session.execute(text("SET TRANSACTION READ ONLY"))
        await session.execute(text("SET LOCAL ROLE authenticated"))
        await session.execute(
            text("select set_config('request.jwt.claims', :claims, true)"),
            {"claims": json.dumps({"sub": str(principal.user_id), "role": "authenticated"})},
        )
        await session.execute(
            text("select set_config('app.household_id', :household_id, true)"),
            {"household_id": str(principal.household_id)},
        )
        await session.execute(
            text("select set_config('statement_timeout', :timeout, true)"),
            {"timeout": str(max(1000, timeout_ms))},
        )
        # Home Assistant bekommt nie etwas aus Gesundheitsbelegen oder offenen
        # Gesundheitsvorschlaegen des DMS (docs/DMS.md): per RLS ausgeblendet.
        await restrict_to_general_documents(session)
        # Die Mitgliedschaft kann sich seit der Anmeldung geaendert haben
        # (Millisekunden, aber ehrlich ist ehrlich): RLS prueft ohnehin, hier
        # die Rolle fuer Dienstfunktionen, die sie aus Session.info lesen.
        member = (
            await session.execute(
                text(
                    "select hm.role from household_members hm "
                    "join households h on h.id = hm.household_id and h.status = 'active' "
                    "where hm.household_id = :h and hm.user_id = :u and hm.status = 'active'"
                ),
                {"h": str(principal.household_id), "u": str(principal.user_id)},
            )
        ).first()
        if member is None:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="ha_member_inactive")
        session.info[HOUSEHOLD_ROLE_KEY] = str(member.role)
        yield session
