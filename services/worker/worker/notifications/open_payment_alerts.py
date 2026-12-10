"""Push zu offenen Zahlungen: bald faellig und ueberfaellig.

Nur Ueberweisungen ('transfer') - eine Lastschrift kommt von selbst, da gibt
es nichts zu tun. Je Zahlung kommt jede Stufe hoechstens einmal:
'due_soon' (Frist in den naechsten DUE_SOON_DAYS Tagen, heute eingeschlossen)
und danach 'overdue' (Frist vorbei). Gemerkt wird die Stufe in
open_payments.notified_stage. Aendert jemand die Frist oder oeffnet eine
Zahlung wieder, setzt die API die Stufe zurueck (open_payment_service) - die
neue Frist meldet sich dann erneut.

Kein Betrag im Text (Architekturregel aller Pushes); Empfaenger und Frist
reichen, um zu wissen, worum es geht. Das Tippen oeffnet die Zahlung in der
App (apps/mobile/src/notifications/useNotificationResponseRouter.ts).
"""

from __future__ import annotations

import logging
from datetime import date
from typing import Any

from sqlalchemy import text

from worker.db import get_session_factory
from worker.notifications.push import PushMessage, send_expo_push_batch

logger = logging.getLogger(__name__)

DUE_SOON_DAYS = 3
NOTIFICATION_TYPE = "open_payment_due"
_STAGE_RANK = {None: 0, "due_soon": 1, "overdue": 2}

_DUE_QUERY = text(
    "select p.id, p.household_id, coalesce(nullif(btrim(p.creditor_name), ''), p.title) as label, "
    "  p.due_date, p.notified_stage, (now() at time zone h.timezone)::date as today "
    "from open_payments p join households h on h.id = p.household_id "
    "where p.status = 'open' and p.kind = 'transfer' and p.due_date is not null "
    "  and p.due_date <= (now() at time zone h.timezone)::date + :days"
)

_TOKENS_QUERY = text(
    "select hm.household_id, dpt.expo_token from household_members hm "
    "join device_push_tokens dpt on dpt.user_id = hm.user_id and dpt.is_valid "
    "where hm.status = 'active' and hm.household_id = any(:households)"
)


def stage_of(due_date: date, today: date) -> str:
    return "overdue" if due_date < today else "due_soon"


def message_text(label: str, due_date: date, today: date) -> tuple[str, str]:
    """Titel und Text ohne Betrag."""
    days = (due_date - today).days
    if days < 0:
        late = -days
        return (
            "Zahlung überfällig",
            f"{label}: seit {late} Tag{'en' if late != 1 else ''} überfällig.",
        )
    when = "heute" if days == 0 else "morgen" if days == 1 else f"in {days} Tagen"
    return "Zahlung bald fällig", f"{label}: Frist {when}."


async def check_open_payment_alerts() -> dict[str, int]:
    session_factory = get_session_factory()
    async with session_factory() as session:
        rows = (await session.execute(_DUE_QUERY, {"days": DUE_SOON_DAYS})).mappings().all()
        due: list[dict[str, Any]] = []
        for found in rows:
            stage = stage_of(found["due_date"], found["today"])
            if _STAGE_RANK[stage] > _STAGE_RANK.get(found["notified_stage"], 0):
                due.append({**found, "stage": stage})
        if not due:
            logger.info("Keine offenen Zahlungen fuer Push-Erinnerungen.")
            return {"payments": 0, "messages": 0}

        households = sorted({str(row["household_id"]) for row in due})
        tokens: dict[str, list[str]] = {}
        for token_row in (
            await session.execute(_TOKENS_QUERY, {"households": households})
        ).mappings():
            tokens.setdefault(str(token_row["household_id"]), []).append(token_row["expo_token"])

        messages: list[PushMessage] = []
        for row in due:
            title, body = message_text(
                row["label"] or "Eine Rechnung", row["due_date"], row["today"]
            )
            for expo_token in tokens.get(str(row["household_id"]), []):
                messages.append(
                    PushMessage(
                        to=expo_token,
                        title=title,
                        body=body,
                        data={"type": NOTIFICATION_TYPE, "payment_id": str(row["id"])},
                    )
                )
        if messages:
            tickets = await send_expo_push_batch(messages)
            for ticket in tickets:
                if ticket.get("status") == "error":
                    logger.warning("Expo-Push-Ticket-Fehler: %s", ticket.get("message"))
        # Erst nach dem Versand markieren - ein Abbruch davor verschluckt
        # keine Nachricht (siehe notify_contract_alerts in worker/actors.py).
        for row in due:
            await session.execute(
                text(
                    "update open_payments set notified_stage = :stage, notified_at = now() "
                    "where id = :id"
                ),
                {"id": str(row["id"]), "stage": row["stage"]},
            )
        await session.commit()
        logger.info(
            "Push offene Zahlungen: %s Zahlung(en), %s Nachricht(en).", len(due), len(messages)
        )
        return {"payments": len(due), "messages": len(messages)}
