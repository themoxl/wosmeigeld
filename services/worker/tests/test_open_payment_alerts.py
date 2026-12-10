"""Push zu offenen Zahlungen: bald faellig und ueberfaellig, je Stufe einmal.

Gegen die Testdatenbank; der Versand an Expo ist ersetzt.
"""

from __future__ import annotations

import uuid
from datetime import date, timedelta
from typing import Any

import pytest
from sqlalchemy import text

from worker.db import get_session_factory
from worker.notifications import open_payment_alerts
from worker.notifications.push import PushMessage


async def _sql(sql: str, params: dict[str, Any] | None = None) -> list[Any]:
    async with get_session_factory()() as session:
        result = await session.execute(text(sql), params or {})
        rows = result.all() if result.returns_rows else []
        await session.commit()
    return rows


async def _household() -> uuid.UUID:
    household_id, user_id = uuid.uuid4(), uuid.uuid4()
    await _sql("insert into auth.users (id, email) values (:id, :email)",
               {"id": str(user_id), "email": f"zahlung-{user_id}@example.test"})
    await _sql("insert into households (id, name, timezone) values (:id, 'Push-Test', 'UTC')",
               {"id": str(household_id)})
    await _sql("insert into household_members (household_id, user_id, role, status) "
               "values (:h, :u, 'owner', 'active')", {"h": str(household_id), "u": str(user_id)})
    await _sql("insert into device_push_tokens (user_id, expo_token, platform) "
               "values (:u, :t, 'android')",
               {"u": str(user_id), "t": f"ExponentPushToken[{user_id.hex}]"})
    return household_id


async def _payment(household_id: uuid.UUID, title: str, due: date | None, *,
                   kind: str = "transfer", status: str = "open") -> str:
    rows = await _sql(
        "insert into open_payments (household_id, title, creditor_name, kind, status, due_date, "
        "  paid_via, amount_minor) values (:h, :title, :title, :kind, :status, :due, "
        "  case when :status = 'paid' then 'manual' end, 1000) returning id",
        {"h": str(household_id), "title": title, "kind": kind, "status": status, "due": due},
    )
    return str(rows[0][0])


@pytest.fixture()
def sent(monkeypatch: pytest.MonkeyPatch) -> list[PushMessage]:
    captured: list[PushMessage] = []

    async def fake_send(messages: list[PushMessage]) -> list[dict[str, Any]]:
        captured.extend(messages)
        return [{"status": "ok"} for _ in messages]

    monkeypatch.setattr(open_payment_alerts, "send_expo_push_batch", fake_send)
    return captured


def test_message_texts_name_no_amount() -> None:
    today = date(2026, 12, 10)
    assert open_payment_alerts.message_text("Stadtwerke", today, today) == (
        "Zahlung bald fällig", "Stadtwerke: Frist heute.")
    assert open_payment_alerts.message_text("Stadtwerke", today + timedelta(days=1), today)[1] == (
        "Stadtwerke: Frist morgen.")
    assert open_payment_alerts.message_text("Praxis", today - timedelta(days=2), today) == (
        "Zahlung überfällig", "Praxis: seit 2 Tagen überfällig.")


async def test_each_stage_once_and_only_transfers(sent: list[PushMessage]) -> None:
    household = await _household()
    today = date.today()
    overdue = await _payment(household, "Handwerker", today - timedelta(days=2))
    soon = await _payment(household, "Stadtwerke", today + timedelta(days=1))
    await _payment(household, "Lastschrift", today + timedelta(days=1), kind="direct_debit")
    await _payment(household, "Spaeter", today + timedelta(days=10))
    await _payment(household, "Ohne Frist", None)
    await _payment(household, "Bezahlt", today, status="paid")

    await open_payment_alerts.check_open_payment_alerts()
    mine = [m for m in sent if m["data"]["payment_id"] in {overdue, soon}]
    assert len(mine) == 2
    by_id = {m["data"]["payment_id"]: m for m in mine}
    assert by_id[overdue]["title"] == "Zahlung überfällig"
    assert by_id[soon]["body"] == "Stadtwerke: Frist morgen."
    assert all(m["data"]["type"] == "open_payment_due" for m in mine)
    assert all("1000" not in m["body"] and "10,00" not in m["body"] for m in mine)
    others = [m for m in sent if m["to"].endswith("]") and m["data"]["payment_id"] not in
              {overdue, soon}]
    assert not [m for m in others if m["body"].startswith(("Lastschrift", "Spaeter", "Bezahlt"))]

    sent.clear()
    await open_payment_alerts.check_open_payment_alerts()
    assert not [m for m in sent if m["data"]["payment_id"] in {overdue, soon}]

    # Die bald faellige wird ueberfaellig: die naechste Stufe kommt einmal.
    await _sql("update open_payments set due_date = :d where id = :id",
               {"d": today - timedelta(days=1), "id": soon})
    sent.clear()
    await open_payment_alerts.check_open_payment_alerts()
    again = [m for m in sent if m["data"]["payment_id"] in {overdue, soon}]
    assert [m["data"]["payment_id"] for m in again] == [soon]
    assert again[0]["title"] == "Zahlung überfällig"
