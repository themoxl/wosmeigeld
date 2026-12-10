"""Offene Zahlungen ueber die API - gegen die echte Datenbank.

Festgehalten wird:
* Faelligkeitsgruppen und Summen rechnet der Server.
* Eine ungueltige IBAN oder eine Frist vor dem Rechnungsdatum wird abgelehnt.
* Der Abgleich schlaegt nur vor; bezahlt ist eine Zahlung erst nach der
  Bestaetigung. Eine abgelehnte Buchung kommt fuer diese Zahlung nie wieder.
* Mehrdeutiges (zwei gleich passende Buchungen) bleibt ohne Vorschlag.
* Wird die bestaetigte Buchung entfernt, ist die Zahlung wieder offen.
* Betrachter lesen nur; Zahlungen aus Paperless werden erledigt, nicht geloescht.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import date, timedelta
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from app.core.config import get_settings
from app.core.db import get_session_factory
from app.main import app
from app.services import open_payment_matching
from app.services.open_payment_fields import comparable, name_words, normalize_iban
from app.services.open_payment_service import due_state
from tests.test_household_isolation import _auth_headers, _invite_member, _signup

client = TestClient(app)
_DSN = get_settings().database_url.replace("postgresql+psycopg://", "postgresql://")
Headers = dict[str, str]
VALID_IBAN = "DE89 3704 0044 0532 0130 00"


def _sql(sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
    with psycopg.connect(_DSN) as conn:
        cursor = conn.execute(sql, params)
        rows = cursor.fetchall() if cursor.description else []
        conn.commit()
    return rows


def _household(prefix: str = "zahlung") -> Headers:
    token = _signup(f"{prefix}-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-6")
    household = client.post(
        "/v1/households", json={"name": "Zahlungs-Testhaushalt"}, headers=_auth_headers(token)
    ).json()
    return {**_auth_headers(token), "X-Household-Id": household["id"]}


@pytest.fixture()
def owner() -> Headers:
    return _household()


def _account(headers: Headers) -> str:
    response = client.post(
        "/v1/accounts", json={"name": "Girokonto", "account_type": "checking"}, headers=headers
    )
    assert response.status_code in (200, 201), response.text
    return str(response.json()["id"])


def _tx(headers: Headers, account_id: str, amount: int, *, day: date,
        payee: str | None = None, purpose: str | None = None) -> str:
    rows = _sql(
        "insert into transactions (household_id, account_id, booked_date, amount_minor, "
        "  payee_label, payee_raw, purpose_raw, source) "
        "values (%s, %s, %s, %s, %s, %s, %s, 'import') returning id",
        (headers["X-Household-Id"], account_id, day, amount, payee, payee, purpose),
    )
    return str(rows[0][0])


def _create(headers: Headers, **fields: Any) -> dict[str, Any]:
    response = client.post("/v1/open-payments", json={"title": "Rechnung", **fields},
                           headers=headers)
    assert response.status_code == 201, response.text
    return dict(response.json())


def _reconcile(headers: Headers) -> dict[str, int]:
    """Den Abgleich so laufen lassen wie der Worker: ohne Haushaltskontext."""

    async def run() -> dict[str, int]:
        async with get_session_factory()() as session:
            counts = await open_payment_matching.run(
                session, uuid.UUID(headers["X-Household-Id"])
            )
            await session.commit()
            return counts

    return asyncio.run(run())


def _get(headers: Headers, payment_id: str) -> dict[str, Any]:
    response = client.get(f"/v1/open-payments/{payment_id}", headers=headers)
    assert response.status_code == 200, response.text
    return dict(response.json())


# ---------------------------------------------------------------- reine Regeln


def test_due_state_groups() -> None:
    today = date(2026, 12, 10)
    assert due_state("open", "transfer", date(2026, 12, 9), today) == ("overdue", -1)
    assert due_state("open", "transfer", date(2026, 12, 17), today) == ("due_soon", 7)
    assert due_state("open", "transfer", date(2026, 12, 18), today) == ("later", 8)
    assert due_state("open", "transfer", None, today) == ("no_due_date", None)
    assert due_state("open", "direct_debit", date(2026, 12, 1), today)[0] == "expected"
    assert due_state("paid", "transfer", date(2026, 12, 1), today)[0] == "done"


def test_iban_and_text_helpers() -> None:
    assert normalize_iban(VALID_IBAN) == "DE89370400440532013000"
    assert normalize_iban("IBAN: de89370400440532013000") == "DE89370400440532013000"
    assert normalize_iban("DE89370400440532013001") is None  # Pruefziffer
    assert normalize_iban("DE8937040044053201300") is None  # Laenge
    assert comparable("RE-2026/0815") == "re20260815"
    assert "stadtwerke" in name_words("Stadtwerke Musterstadt GmbH")
    assert "gmbh" not in name_words("Stadtwerke Musterstadt GmbH")


# ---------------------------------------------------------------- API


def test_create_list_and_summary(owner: Headers) -> None:
    today = date.today()
    overdue = _create(owner, title="Handwerker", amount_minor=12000,
                      due_date=(today - timedelta(days=2)).isoformat(),
                      creditor_iban=VALID_IBAN)
    soon = _create(owner, title="Zahnarzt", amount_minor=8900,
                   due_date=(today + timedelta(days=3)).isoformat())
    debit = _create(owner, title="Strom", amount_minor=5000, kind="direct_debit")
    _create(owner, title="Ohne Betrag")
    body = client.get("/v1/open-payments", headers=owner).json()
    by_id = {item["id"]: item for item in body["items"]}
    assert by_id[overdue["id"]]["due_state"] == "overdue"
    assert by_id[overdue["id"]]["creditor_iban"] == "DE89370400440532013000"
    assert by_id[soon["id"]]["due_state"] == "due_soon"
    assert by_id[debit["id"]]["due_state"] == "expected"
    assert body["items"][0]["id"] == overdue["id"]
    summary = body["summary"]
    assert summary["open_count"] == 4
    assert summary["open_total_minor"] == 12000 + 8900 + 5000
    assert summary["overdue_count"] == 1 and summary["overdue_total_minor"] == 12000
    assert summary["due_soon_count"] == 1
    assert summary["expected_count"] == 1
    assert summary["without_amount_count"] == 1
    assert summary["unreviewed_count"] == 4
    assert body["paperless"]["connected"] is False
    assert body["can_edit"] is True


def test_invalid_input_is_refused(owner: Headers) -> None:
    bad_iban = client.post("/v1/open-payments", json={
        "title": "X", "creditor_iban": "DE89370400440532013001"}, headers=owner)
    assert bad_iban.status_code == 422
    assert "IBAN" in bad_iban.text
    wrong_order = client.post("/v1/open-payments", json={
        "title": "X", "invoice_date": "2026-12-10", "due_date": "2026-12-01"}, headers=owner)
    assert wrong_order.status_code == 422
    payment = _create(owner, invoice_date="2026-12-01")
    patched = client.patch(f"/v1/open-payments/{payment['id']}",
                           json={"due_date": "2026-11-01"}, headers=owner)
    assert patched.status_code == 422
    assert _get(owner, payment["id"])["due_date"] is None


def test_review_tick_is_separate(owner: Headers) -> None:
    payment = _create(owner, amount_minor=1000)
    ticked = client.put(f"/v1/open-payments/{payment['id']}/review",
                        json={"reviewed": True, "note": "Betrag passt"}, headers=owner)
    assert ticked.status_code == 200, ticked.text
    body = ticked.json()
    assert body["reviewed_at"] is not None and body["review_note"] == "Betrag passt"
    assert body["status"] == "open"
    unticked = client.put(f"/v1/open-payments/{payment['id']}/review",
                          json={"reviewed": False, "note": None}, headers=owner).json()
    assert unticked["reviewed_at"] is None


def test_matching_suggests_then_confirm_then_archive_reopens(owner: Headers) -> None:
    account = _account(owner)
    today = date.today()
    payment = _create(owner, title="Stadtwerke Jahresabrechnung", amount_minor=8950,
                      creditor_name="Stadtwerke Musterstadt GmbH", invoice_number="RE-2026/0815",
                      invoice_date=(today - timedelta(days=10)).isoformat(),
                      due_date=(today + timedelta(days=4)).isoformat())
    _tx(owner, account, -8950, day=today - timedelta(days=1),
        payee="STADTWERKE MUSTERSTADT", purpose="RE 2026 0815 Kd 4711")
    # Gleicher Betrag, aber vor dem Rechnungsdatum und ohne Nummer: kein Kandidat.
    _tx(owner, account, -8950, day=today - timedelta(days=40), payee="Irgendwer")
    counts = _reconcile(owner)
    assert counts["suggested"] == 1
    match = _get(owner, payment["id"])["match"]
    assert match["status"] == "suggested"
    assert "Rechnungsnummer" in match["evidence"]
    assert _get(owner, payment["id"])["status"] == "open"

    confirmed = client.post(f"/v1/open-payments/matches/{match['id']}/confirm", headers=owner)
    assert confirmed.status_code == 200, confirmed.text
    body = confirmed.json()
    assert body["status"] == "paid" and body["paid_via"] == "transaction"
    assert body["match"]["status"] == "confirmed"
    assert body["due_state"] == "done"

    archived = client.delete(f"/v1/transactions/{match['transaction_id']}", headers=owner)
    assert archived.status_code == 204, archived.text
    reopened = _get(owner, payment["id"])
    assert reopened["status"] == "open" and reopened["match"] is None


def test_unchanged_fields_keep_the_suggestion(owner: Headers) -> None:
    account = _account(owner)
    today = date.today()
    payment = _create(owner, amount_minor=2500, invoice_number="AB-1234",
                      invoice_date=(today - timedelta(days=2)).isoformat())
    _tx(owner, account, -2500, day=today, purpose="AB-1234")
    _reconcile(owner)
    assert _get(owner, payment["id"])["match"] is not None
    same = client.patch(f"/v1/open-payments/{payment['id']}",
                        json={"amount_minor": 2500, "title": "Neu benannt"}, headers=owner)
    assert same.status_code == 200
    assert same.json()["match"] is not None and same.json()["title"] == "Neu benannt"
    changed = client.patch(f"/v1/open-payments/{payment['id']}",
                           json={"amount_minor": 2600}, headers=owner)
    assert changed.json()["match"] is None


def test_rejected_booking_is_never_suggested_again(owner: Headers) -> None:
    account = _account(owner)
    today = date.today()
    payment = _create(owner, amount_minor=4200,
                      invoice_date=(today - timedelta(days=3)).isoformat())
    _tx(owner, account, -4200, day=today)
    _reconcile(owner)
    match = _get(owner, payment["id"])["match"]
    assert match is not None
    rejected = client.post(f"/v1/open-payments/matches/{match['id']}/reject", headers=owner)
    assert rejected.status_code == 200
    assert rejected.json()["match"] is None
    assert _reconcile(owner)["suggested"] == 0
    assert _get(owner, payment["id"])["match"] is None


def test_ambiguous_bookings_get_no_suggestion(owner: Headers) -> None:
    account = _account(owner)
    today = date.today()
    payment = _create(owner, amount_minor=3999,
                      invoice_date=(today - timedelta(days=5)).isoformat())
    _tx(owner, account, -3999, day=today - timedelta(days=2), payee="Laden A")
    _tx(owner, account, -3999, day=today - timedelta(days=1), payee="Laden B")
    assert _reconcile(owner)["suggested"] == 0
    candidates = client.get(f"/v1/open-payments/{payment['id']}/candidates", headers=owner)
    assert candidates.status_code == 200
    assert len([c for c in candidates.json() if c["amount_minor"] == -3999]) == 2


def test_mark_paid_by_hand_with_booking_and_reopen(owner: Headers) -> None:
    account = _account(owner)
    today = date.today()
    payment = _create(owner, amount_minor=10000)
    tx_id = _tx(owner, account, -9800, day=today, payee="Skonto-Zahlung")
    income = _tx(owner, account, 5000, day=today)
    refused = client.post(f"/v1/open-payments/{payment['id']}/paid",
                          json={"transaction_id": income}, headers=owner)
    assert refused.status_code == 422
    paid = client.post(f"/v1/open-payments/{payment['id']}/paid",
                       json={"transaction_id": tx_id}, headers=owner)
    assert paid.status_code == 200, paid.text
    assert paid.json()["paid_on"] == today.isoformat()
    other = _create(owner, amount_minor=9800)
    taken = client.post(f"/v1/open-payments/{other['id']}/paid",
                        json={"transaction_id": tx_id}, headers=owner)
    assert taken.status_code == 409
    reopened = client.post(f"/v1/open-payments/{payment['id']}/reopen", headers=owner).json()
    assert reopened["status"] == "open" and reopened["paid_via"] is None
    manual = client.post(f"/v1/open-payments/{payment['id']}/paid",
                         json={"paid_on": "2026-12-01"}, headers=owner).json()
    assert manual["paid_via"] == "manual" and manual["paid_on"] == "2026-12-01"


def test_dismiss_and_delete_rules(owner: Headers) -> None:
    payment = _create(owner, amount_minor=500)
    dismissed = client.post(f"/v1/open-payments/{payment['id']}/dismiss",
                            json={"reason": "storniert"}, headers=owner).json()
    assert dismissed["status"] == "dismissed" and dismissed["dismissed_reason"] == "storniert"
    deleted = client.delete(f"/v1/open-payments/{payment['id']}", headers=owner)
    assert deleted.status_code == 204
    household_id = owner["X-Household-Id"]
    doc_id = _sql(
        "insert into paperless_documents (household_id, paperless_id, title, check_status, "
        "  verdict) values (%s, 17, 'Rechnung', 'checked', 'transfer') returning id",
        (household_id,),
    )[0][0]
    paperless_payment = _sql(
        "insert into open_payments (household_id, source, paperless_document_id, title) "
        "values (%s, 'paperless', %s, 'Aus Paperless') returning id",
        (household_id, doc_id),
    )[0][0]
    refused = client.delete(f"/v1/open-payments/{paperless_payment}", headers=owner)
    assert refused.status_code == 409
    dismissed_paperless = client.post(f"/v1/open-payments/{paperless_payment}/dismiss",
                                      json={}, headers=owner)
    assert dismissed_paperless.status_code == 200
    pending = _sql("select tags_sync_pending from open_payments where id = %s",
                   (paperless_payment,))
    assert pending[0][0] is True


def test_viewer_reads_but_cannot_write(owner: Headers) -> None:
    payment = _create(owner, amount_minor=700)
    viewer = _invite_member(client, owner, owner["X-Household-Id"], "viewer", "zahlung-viewer")
    listed = client.get("/v1/open-payments", headers=viewer)
    assert listed.status_code == 200
    assert listed.json()["can_edit"] is False
    assert [item["id"] for item in listed.json()["items"]] == [payment["id"]]
    assert client.post("/v1/open-payments", json={"title": "X"}, headers=viewer).status_code == 403
    assert client.put(f"/v1/open-payments/{payment['id']}/review",
                      json={"reviewed": True}, headers=viewer).status_code == 403


def test_other_household_sees_nothing(owner: Headers) -> None:
    payment = _create(owner, amount_minor=700)
    stranger = _household("fremd")
    assert client.get(f"/v1/open-payments/{payment['id']}", headers=stranger).status_code == 404
    assert client.get("/v1/open-payments", headers=stranger).json()["items"] == []


def test_open_bills_appear_in_the_forecast_once(owner: Headers) -> None:
    _account(owner)
    today = date.today()
    late = _create(owner, title="Handwerker", creditor_name="Fliesen Beispiel",
                   amount_minor=42000, due_date=(today - timedelta(days=3)).isoformat())
    soon = _create(owner, title="Strom", creditor_name="Stadtwerke", amount_minor=8950,
                   due_date=(today + timedelta(days=5)).isoformat())
    _create(owner, title="Abo", amount_minor=999, kind="direct_debit",
            due_date=(today + timedelta(days=5)).isoformat())
    _create(owner, title="Ohne Betrag", due_date=(today + timedelta(days=2)).isoformat())
    groups = client.get("/v1/forecast/upcoming?days=30", headers=owner)
    assert groups.status_code == 200, groups.text
    flows = [
        (group["on"], flow) for group in groups.json() for flow in group["flows"]
        if flow["source_kind"] == "open_payment"
    ]
    by_id = {flow["source_id"]: (on, flow) for on, flow in flows}
    assert set(by_id) == {late["id"], soon["id"]}
    # Ueberfaellig: vorsichtig auf morgen; sonst am Fristtag.
    assert by_id[late["id"]][0] == (today + timedelta(days=1)).isoformat()
    assert by_id[late["id"]][1]["amount_minor"] == -42000
    assert by_id[late["id"]][1]["label"] == "Rechnung: Fliesen Beispiel"
    assert by_id[soon["id"]][0] == (today + timedelta(days=5)).isoformat()
    # Bezahlt: faellt aus der Vorschau.
    client.post(f"/v1/open-payments/{soon['id']}/paid", json={}, headers=owner)
    again = client.get("/v1/forecast/upcoming?days=30", headers=owner).json()
    ids = {flow["source_id"] for group in again for flow in group["flows"]
           if flow["source_kind"] == "open_payment"}
    assert ids == {late["id"]}


def test_thea_tool_reads_the_same_list(owner: Headers) -> None:
    from app.assistant.tools import open_payments as tool
    from app.assistant.tools.base import ToolContext

    today = date.today()
    _create(owner, title="Strom", creditor_name="Stadtwerke", amount_minor=8950,
            due_date=(today - timedelta(days=1)).isoformat())
    done = _create(owner, title="Altes", amount_minor=100)
    client.post(f"/v1/open-payments/{done['id']}/paid", json={}, headers=owner)

    async def run(state: str) -> Any:
        async with get_session_factory()() as session:
            ctx = ToolContext(session=session, household_id=uuid.UUID(owner["X-Household-Id"]),
                              user_id=uuid.uuid4(), today=today)
            return await tool.TOOLS[0].handler(ctx, {"state": state})  # type: ignore[misc]

    reply = asyncio.run(run("open"))
    assert reply.status == "ok"
    rows = [dict(zip(reply.table.columns, row, strict=True)) for row in reply.table.rows]
    assert [row["creditor"] for row in rows] == ["Stadtwerke"]
    assert rows[0]["due_state"] == "overdue" and rows[0]["amount_eur"] == 89.5
    assert reply.summary["overdue_count"] == 1
    assert [link.path for link in reply.links] == [f"/zahlungen?payment_id={rows[0]['payment_id']}"]
    finished = asyncio.run(run("done"))
    assert [dict(zip(finished.table.columns, row, strict=True))["title"]
            for row in finished.table.rows] == ["Altes"]
