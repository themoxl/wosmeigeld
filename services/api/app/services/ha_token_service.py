"""Zugangsschluessel der Home-Assistant-Anbindung (Tabelle ha_access_tokens).

Ein Schluessel gehoert genau einer Person und genau einem Haushalt. Er
erweitert nie Rechte: Die Bruecke laeuft unter RLS mit den aktuellen Rechten
der Person (app/auth/ha_token.py), die Freigaben schraenken nur zusaetzlich
ein. Gespeichert wird ausschliesslich ein SHA-256-Hash.

Alle Funktionen hier laufen in einer Haushaltssitzung der Web-App, also
unter RLS des angemeldeten Nutzers.
"""

from __future__ import annotations

import hashlib
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Final
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.home_assistant import HaScopeInfo, HaTokenRead

TOKEN_PREFIX: Final = "wmg_ha_"
# 32 Zufallsbytes, base64url ohne Auffuellung = 43 Zeichen.
TOKEN_RANDOM_BYTES: Final = 32
TOKEN_LENGTH: Final = len(TOKEN_PREFIX) + 43

EDITOR_ROLES: Final = frozenset({"owner", "editor"})

# Reihenfolge = Anzeigereihenfolge in der Web-App.
SCOPES: Final[tuple[HaScopeInfo, ...]] = (
    HaScopeInfo(scope="ha.read", group="base", requires_editor=False),
    HaScopeInfo(scope="ha.accounts", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.cashflow", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.budgets", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.contracts", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.payments", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.savings", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.wealth", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.forecast", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.notifications", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.notes", group="read", requires_editor=False),
    HaScopeInfo(scope="ha.thea", group="ai", requires_editor=False),
    HaScopeInfo(scope="ha.thea.cloud", group="ai", requires_editor=False, requires=["ha.thea"]),
    HaScopeInfo(scope="ha.write.expense", group="write", requires_editor=True),
    HaScopeInfo(scope="ha.write.note", group="write", requires_editor=True),
    # Ausnahme von "nur die Bruecke": Home Assistant darf einen Einmal-Link
    # anfordern, der den Browser mit dem Konto der Person in der ganzen App
    # anmeldet (Seitenleisten-Panel, app/services/ha_login_service.py). Fuer
    # jede Rolle - die Sitzung hat genau die eigenen Rechte -, aber nie Teil
    # einer Voreinstellung; die Web-App fuehrt sie als eigene Gruppe.
    HaScopeInfo(scope="ha.login", group="login", requires_editor=False),
)
KNOWN_SCOPES: Final = frozenset(item.scope for item in SCOPES)
WRITE_SCOPES: Final = frozenset(item.scope for item in SCOPES if item.requires_editor)
_ORDER: Final = {item.scope: index for index, item in enumerate(SCOPES)}
_REQUIRES: Final = {item.scope: tuple(item.requires) for item in SCOPES}

# Kategorie der Bruecke -> noetige Freigabe.
CATEGORY_SCOPES: Final = {
    "accounts": "ha.accounts",
    "cashflow": "ha.cashflow",
    "budgets": "ha.budgets",
    "contracts": "ha.contracts",
    "payments": "ha.payments",
    "savings": "ha.savings",
    "wealth": "ha.wealth",
    "forecast": "ha.forecast",
    "notifications": "ha.notifications",
    "notes": "ha.notes",
}

_LIST_COLUMNS: Final = (
    "t.id, t.household_id, t.user_id, t.name, t.token_hint, t.scopes, t.expires_at, "
    "t.last_used_at, t.last_client, t.revoked_at, t.created_at, t.updated_at"
)


def generate_token() -> str:
    return TOKEN_PREFIX + secrets.token_urlsafe(TOKEN_RANDOM_BYTES)


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def looks_like_token(value: str) -> bool:
    """Formpruefung vor jeder Datenbankabfrage - ein falsch eingefuegter
    Supabase-JWT oder Muell landet so gar nicht erst in einer Abfrage."""
    if len(value) != TOKEN_LENGTH or not value.startswith(TOKEN_PREFIX):
        return False
    body = value[len(TOKEN_PREFIX) :]
    return all(ch.isascii() and (ch.isalnum() or ch in "-_") for ch in body)


def normalize_scopes(scopes: list[str] | tuple[str, ...], *, role: str) -> list[str]:
    """Prueft und ordnet die gewuenschten Freigaben. ha.read ist immer dabei."""
    wanted = {scope.strip() for scope in scopes if scope.strip()}
    unknown = wanted - KNOWN_SCOPES
    if unknown:
        raise HTTPException(status_code=422, detail="ha_unknown_scope")
    wanted.add("ha.read")
    for scope in wanted:
        if any(required not in wanted for required in _REQUIRES.get(scope, ())):
            raise HTTPException(status_code=422, detail="ha_scope_dependency")
    if wanted & WRITE_SCOPES and role not in EDITOR_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="ha_write_scope_requires_editor"
        )
    return sorted(wanted, key=lambda scope: _ORDER[scope])


def effective_scopes(scopes: list[str] | tuple[str, ...], *, role: str | None) -> list[str]:
    """Was ein Schluessel HEUTE darf: nur bekannte Freigaben, Schreibrechte
    nur mit Bearbeitungsrolle, Cloud-KI nur zusammen mit Thea."""
    granted = {scope for scope in scopes if scope in KNOWN_SCOPES}
    if role is None:
        return []
    if role not in EDITOR_ROLES:
        granted -= WRITE_SCOPES
    if "ha.thea" not in granted:
        granted.discard("ha.thea.cloud")
    granted.add("ha.read")
    return sorted(granted, key=lambda scope: _ORDER[scope])


def token_status(
    *,
    revoked_at: datetime | None,
    expires_at: datetime | None,
    member_active: bool,
    now: datetime | None = None,
) -> str:
    moment = now or datetime.now(UTC)
    if revoked_at is not None:
        return "revoked"
    if expires_at is not None and expires_at <= moment:
        return "expired"
    if not member_active:
        return "inactive"
    return "active"


def _user_label(row: Any, own_user_id: UUID) -> str:
    label = (row.display_name or row.person_name or "").strip()
    if label:
        return label
    return "Du" if UUID(str(row.user_id)) == own_user_id else "Haushaltsmitglied"


def _to_read(row: Any, own_user_id: UUID) -> HaTokenRead:
    role = str(row.member_role) if row.member_role is not None else None
    member_active = row.member_status == "active"
    scopes = list(row.scopes or [])
    return HaTokenRead(
        id=row.id,
        name=row.name,
        token_hint=row.token_hint,
        scopes=scopes,
        effective_scopes=effective_scopes(scopes, role=role if member_active else None),
        user_id=row.user_id,
        user_label=_user_label(row, own_user_id),
        is_own=UUID(str(row.user_id)) == own_user_id,
        status=token_status(  # type: ignore[arg-type]
            revoked_at=row.revoked_at, expires_at=row.expires_at, member_active=member_active
        ),
        created_at=row.created_at,
        updated_at=row.updated_at,
        expires_at=row.expires_at,
        last_used_at=row.last_used_at,
        last_client=row.last_client,
        revoked_at=row.revoked_at,
    )


async def _select(
    session: AsyncSession, household_id: UUID, *, token_id: UUID | None = None
) -> list[Any]:
    where = "t.household_id = :household_id"
    params: dict[str, Any] = {"household_id": str(household_id)}
    if token_id is not None:
        where += " and t.id = :token_id"
        params["token_id"] = str(token_id)
    # RLS liefert nur die eigenen Schluessel, dem Owner alle des Haushalts.
    # Namen: das eigene Profil ist lesbar, fremde Profile nicht - dafuer die
    # verknuepfte Haushaltsperson (household_people.member_user_id).
    result = await session.execute(
        text(
            f"select {_LIST_COLUMNS}, hm.role as member_role, hm.status as member_status, "
            "p.display_name, hp.name as person_name "
            "from ha_access_tokens t "
            "left join household_members hm "
            "  on hm.household_id = t.household_id and hm.user_id = t.user_id "
            "left join profiles p on p.user_id = t.user_id "
            "left join lateral ("
            "  select name from household_people "
            "  where household_id = t.household_id and member_user_id = t.user_id and is_active "
            "  order by sort_order limit 1"
            ") hp on true "
            f"where {where} order by t.revoked_at nulls first, t.created_at desc"
        ),
        params,
    )
    return list(result.all())


async def list_tokens(
    session: AsyncSession, household_id: UUID, user_id: UUID
) -> list[HaTokenRead]:
    return [_to_read(row, user_id) for row in await _select(session, household_id)]


async def get_token(
    session: AsyncSession, household_id: UUID, user_id: UUID, token_id: UUID
) -> HaTokenRead:
    rows = await _select(session, household_id, token_id=token_id)
    if not rows:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="ha_token_not_found")
    return _to_read(rows[0], user_id)


@dataclass(frozen=True)
class CreatedToken:
    token: str
    read: HaTokenRead


async def create_token(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    role: str,
    *,
    name: str,
    scopes: list[str],
    expires_in_days: int | None,
) -> CreatedToken:
    normalized = normalize_scopes(scopes, role=role)
    token = generate_token()
    expires_at = datetime.now(UTC) + timedelta(days=expires_in_days) if expires_in_days else None
    token_id = (
        await session.execute(
            text(
                "insert into ha_access_tokens "
                "(household_id, user_id, name, token_hash, token_hint, scopes, expires_at) "
                "values (:household_id, :user_id, :name, :token_hash, :token_hint, "
                "        :scopes, :expires_at) "
                "returning id"
            ),
            {
                "household_id": str(household_id),
                "user_id": str(user_id),
                "name": name,
                "token_hash": hash_token(token),
                "token_hint": token[-4:],
                "scopes": normalized,
                "expires_at": expires_at,
            },
        )
    ).scalar_one()
    read = await get_token(session, household_id, user_id, UUID(str(token_id)))
    return CreatedToken(token=token, read=read)


async def update_token(
    session: AsyncSession,
    household_id: UUID,
    user_id: UUID,
    role: str,
    token_id: UUID,
    *,
    name: str | None,
    scopes: list[str] | None,
) -> HaTokenRead:
    current = await get_token(session, household_id, user_id, token_id)
    if current.status == "revoked":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="ha_token_revoked")
    assignments = ["updated_at = now()"]
    params: dict[str, Any] = {"id": str(token_id), "household_id": str(household_id)}
    if name is not None:
        assignments.append("name = :name")
        params["name"] = name
    if scopes is not None:
        # Wer Schreibfreigaben vergibt, braucht selbst Bearbeitungsrechte -
        # auch der Owner fuer einen fremden Schluessel (RLS prueft dasselbe).
        normalized = normalize_scopes(scopes, role=role)
        # Einen FREMDEN Zugang darf der Owner nur einschraenken: keine Cloud-
        # Freigabe, keine Schreibrechte und keine Anmeldung (ha.login) im
        # Namen eines anderen Mitglieds.
        # Ein Trigger in der Datenbank haelt dieselbe Regel.
        if not current.is_own and not set(normalized) <= set(current.scopes):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="ha_foreign_token_narrow_only"
            )
        assignments.append("scopes = :scopes")
        params["scopes"] = normalized
    await session.execute(
        text(
            f"update ha_access_tokens set {', '.join(assignments)} "
            "where id = :id and household_id = :household_id"
        ),
        params,
    )
    return await get_token(session, household_id, user_id, token_id)


async def revoke_token(
    session: AsyncSession, household_id: UUID, user_id: UUID, token_id: UUID
) -> HaTokenRead:
    await get_token(session, household_id, user_id, token_id)
    await session.execute(
        text(
            "update ha_access_tokens "
            "set revoked_at = coalesce(revoked_at, now()), "
            "    revoked_by = coalesce(revoked_by, :user_id), updated_at = now() "
            "where id = :id and household_id = :household_id"
        ),
        {"id": str(token_id), "household_id": str(household_id), "user_id": str(user_id)},
    )
    return await get_token(session, household_id, user_id, token_id)


async def delete_token(
    session: AsyncSession, household_id: UUID, user_id: UUID, token_id: UUID
) -> None:
    await get_token(session, household_id, user_id, token_id)
    await session.execute(
        text("delete from ha_access_tokens where id = :id and household_id = :household_id"),
        {"id": str(token_id), "household_id": str(household_id)},
    )
