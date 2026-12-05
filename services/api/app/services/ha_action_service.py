"""Schreibaktionen der Home-Assistant-Bruecke: Ausgabe/Einnahme erfassen, Notiz.

Grundsaetze:
- Nie eine Zahlung oder Ueberweisung, nur ein Eintrag im Haushaltsbuch.
- Eigene Freigabe je Aktion (ha.write.*) UND Bearbeitungsrolle der Person;
  RLS prueft dasselbe noch einmal.
- Derselbe Weg wie die Web-App: die Buchung entsteht ueber die Routenfunktion
  create_transaction (Empfaengerabgleich, Kategoriepruefung, Herkunft).
- Ohne Kategorie landet die Buchung als "unklassifiziert" in der
  Review-Inbox - dort bestaetigt ein Mensch.
- Wiederholte Aufrufe mit derselben request_id (Netzaussetzer, doppelt
  ausgeloeste Automation) legen nichts doppelt an: das Audit-Log merkt sich
  die request_id je Schluessel.
"""

from __future__ import annotations

from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Final
from uuid import UUID

from fastapi import HTTPException, Response, status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.ha_token import HaPrincipal
from app.auth.jwt import AuthenticatedUser
from app.schemas.home_assistant import (
    HaExpenseCreate,
    HaExpenseCreated,
    HaNoteCreate,
    HaNoteCreated,
    HaOptionAccount,
    HaOptionCategory,
    HaOptions,
)
from app.schemas.transaction import TransactionCreate
from app.services.audit_service import record_audit_event

# Bevorzugte Konten fuer eine schnelle Erfassung ohne Kontoangabe - dieselbe
# Auswahl wie der Schnellerfassen-Dialog der Mobile-App.
QUICK_ACCOUNT_TYPES: Final = ("cash", "checking")
MAX_PAST_DAYS: Final = 366
MAX_FUTURE_DAYS: Final = 31
SOURCE_NOTE: Final = "Erfasst über Home Assistant"


def _require_write(principal: HaPrincipal, scope: str) -> None:
    principal.require(scope)
    if not principal.can_edit:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="household_role_readonly")


def _as_uuid(value: str) -> UUID | None:
    try:
        return UUID(value.strip())
    except ValueError:
        return None


def _to_minor(amount: Decimal) -> int:
    return int((amount * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


async def _replayed(
    session: AsyncSession, principal: HaPrincipal, entity_type: str, request_id: str | None
) -> UUID | None:
    if request_id is None:
        return None
    # Zwei gleichzeitige Aufrufe mit derselben request_id (doppelt ausgeloeste
    # Automation) warten aufeinander; der zweite sieht dann den Audit-Eintrag
    # des ersten. Die Sperre endet mit der Transaktion.
    await session.execute(
        text("select pg_advisory_xact_lock(hashtextextended(:key, 0))"),
        {"key": f"ha:{principal.token_id}:{entity_type}:{request_id}"},
    )
    row = (
        await session.execute(
            text(
                "select entity_id from audit_log "
                "where household_id = :household_id and entity_type = :entity_type "
                "  and metadata->>'via' = 'home_assistant' "
                "  and metadata->>'ha_token_id' = :token_id "
                "  and metadata->>'ha_request_id' = :request_id "
                "  and created_at > now() - interval '7 days' "
                "order by created_at desc limit 1"
            ),
            {
                "household_id": str(principal.household_id),
                "entity_type": entity_type,
                "token_id": str(principal.token_id),
                "request_id": request_id,
            },
        )
    ).first()
    return UUID(str(row.entity_id)) if row else None


def _audit_metadata(principal: HaPrincipal, request_id: str | None) -> dict[str, Any]:
    metadata: dict[str, Any] = {"via": "home_assistant", "ha_token_id": str(principal.token_id)}
    if request_id:
        metadata["ha_request_id"] = request_id
    return metadata


async def _open_accounts(session: AsyncSession, household_id: UUID) -> list[Any]:
    return list(
        (
            await session.execute(
                text(
                    "select id, name, account_type, on_budget from accounts "
                    "where household_id = :household_id and not is_closed "
                    "order by name"
                ),
                {"household_id": str(household_id)},
            )
        ).all()
    )


async def _resolve_account(session: AsyncSession, household_id: UUID, wanted: str | None) -> Any:
    accounts = await _open_accounts(session, household_id)
    if wanted:
        wanted_id = _as_uuid(wanted)
        if wanted_id is not None:
            match = [row for row in accounts if UUID(str(row.id)) == wanted_id]
        else:
            needle = " ".join(wanted.split()).casefold()
            match = [row for row in accounts if row.name.casefold() == needle]
            if not match:
                match = [row for row in accounts if needle in row.name.casefold()]
        if len(match) == 1:
            return match[0]
        if len(match) > 1:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="ha_account_required"
            )
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="ha_account_not_found")
    candidates = [
        row for row in accounts if row.on_budget and row.account_type in QUICK_ACCOUNT_TYPES
    ]
    if len(candidates) == 1:
        return candidates[0]
    # Bargeld vor Girokonto, wenn es genau ein Bargeldkonto gibt: "Ich habe
    # 4,50 fuer Kaffee ausgegeben" meint am Lautsprecher fast immer bar.
    cash = [row for row in candidates if row.account_type == "cash"]
    if len(cash) == 1:
        return cash[0]
    raise HTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="ha_account_required"
    )


async def _resolve_category(
    session: AsyncSession, household_id: UUID, wanted: str | None
) -> tuple[UUID, str] | None:
    if not wanted:
        return None
    rows = list(
        (
            await session.execute(
                text(
                    "select c.id, c.name from categories c "
                    "where c.household_id = :household_id and not c.is_archived "
                    "  and c.default_type is distinct from 'transfer' "
                    "order by c.name"
                ),
                {"household_id": str(household_id)},
            )
        ).all()
    )
    wanted_id = _as_uuid(wanted)
    if wanted_id is not None:
        match = [row for row in rows if UUID(str(row.id)) == wanted_id]
    else:
        needle = " ".join(wanted.split()).casefold()
        match = [row for row in rows if row.name.casefold() == needle]
        if not match:
            match = [row for row in rows if needle in row.name.casefold()]
    if len(match) != 1:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="ha_category_not_found")
    return UUID(str(match[0].id)), str(match[0].name)


async def create_expense(
    session: AsyncSession, principal: HaPrincipal, payload: HaExpenseCreate, *, today: date
) -> HaExpenseCreated:
    _require_write(principal, "ha.write.expense")
    booked = payload.booked_date or today
    if booked < today - timedelta(days=MAX_PAST_DAYS) or booked > today + timedelta(
        days=MAX_FUTURE_DAYS
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="ha_invalid_date"
        )

    replay = await _replayed(session, principal, "transaction", payload.request_id)
    if replay is not None:
        return await _expense_result(session, principal, replay, created=False)

    account = await _resolve_account(session, principal.household_id, payload.account)
    category = await _resolve_category(session, principal.household_id, payload.category)
    minor = _to_minor(payload.amount)
    amount_minor = -minor if payload.kind == "expense" else minor
    note = (
        f"{payload.note.strip()} · {SOURCE_NOTE}"
        if payload.note and payload.note.strip()
        else SOURCE_NOTE
    )

    from app.api.v1.routes.transactions import create_transaction

    created = await create_transaction(
        TransactionCreate(
            account_id=UUID(str(account.id)),
            booked_date=booked,
            amount_minor=amount_minor,
            category_id=category[0] if category else None,
            payee_label=payload.description,
            note=note,
        ),
        (session, principal.household_id),
        Response(),
        AuthenticatedUser(id=principal.user_id),
    )
    await record_audit_event(
        session,
        principal.household_id,
        principal.user_id,
        "transaction",
        created.id,
        "create",
        after={
            "amount_minor": amount_minor,
            "account_id": str(account.id),
            "category_id": str(category[0]) if category else None,
            "booked_date": booked.isoformat(),
        },
        metadata=_audit_metadata(principal, payload.request_id),
    )
    return await _expense_result(session, principal, created.id, created=True)


async def _expense_result(
    session: AsyncSession, principal: HaPrincipal, transaction_id: UUID, *, created: bool
) -> HaExpenseCreated:
    row = (
        await session.execute(
            text(
                "select t.id, t.amount_minor, t.booked_date, a.name as account_name, "
                "  (select c.name from transaction_splits s join categories c "
                "     on c.id = s.category_id where s.transaction_id = t.id "
                "     order by s.created_at limit 1) as category_name "
                "from transactions t join accounts a on a.id = t.account_id "
                "where t.id = :id and t.household_id = :household_id"
            ),
            {"id": str(transaction_id), "household_id": str(principal.household_id)},
        )
    ).first()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="transaction_not_found")
    amount_minor = int(row.amount_minor)
    return HaExpenseCreated(
        id=row.id,
        created=created,
        amount=round(abs(amount_minor) / 100, 2),
        kind="expense" if amount_minor < 0 else "income",
        account_name=row.account_name,
        category_name=row.category_name,
        booked_date=row.booked_date,
        needs_review=row.category_name is None,
        path="/review" if row.category_name is None else "/buchungen",
    )


async def create_note(
    session: AsyncSession, principal: HaPrincipal, payload: HaNoteCreate
) -> HaNoteCreated:
    _require_write(principal, "ha.write.note")
    replay = await _replayed(session, principal, "household_note", payload.request_id)
    if replay is not None:
        return HaNoteCreated(id=replay, created=False, path="/notizen")
    note_id = (
        await session.execute(
            text(
                "insert into household_notes (household_id, body, source, created_by) "
                "values (:household_id, :body, 'home_assistant', :user_id) returning id"
            ),
            {
                "household_id": str(principal.household_id),
                "body": payload.text,
                "user_id": str(principal.user_id),
            },
        )
    ).scalar_one()
    await record_audit_event(
        session,
        principal.household_id,
        principal.user_id,
        "household_note",
        UUID(str(note_id)),
        "create",
        metadata=_audit_metadata(principal, payload.request_id),
    )
    return HaNoteCreated(id=UUID(str(note_id)), created=True, path="/notizen")


async def options(session: AsyncSession, principal: HaPrincipal) -> HaOptions:
    principal.require("ha.write.expense")
    accounts = await _open_accounts(session, principal.household_id)
    categories = (
        await session.execute(
            text(
                "select c.id, c.name, g.name as group_name from categories c "
                "left join category_groups g on g.id = c.group_id "
                "where c.household_id = :household_id and not c.is_archived "
                "  and c.default_type is distinct from 'transfer' "
                "order by g.sort_order nulls last, c.name"
            ),
            {"household_id": str(principal.household_id)},
        )
    ).all()
    return HaOptions(
        accounts=[
            HaOptionAccount(id=row.id, name=row.name, account_type=str(row.account_type))
            for row in accounts
        ],
        categories=[
            HaOptionCategory(id=row.id, name=row.name, group=row.group_name) for row in categories
        ],
    )
