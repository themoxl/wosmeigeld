"""Paperless-Lauf: holen, pruefen, Zahlungen anlegen, Tags schreiben.

Gegen die Testdatenbank mit einem nachgebauten Paperless (httpx.MockTransport)
und einer Attrappe statt der KI - geprueft wird, was der Lauf aus den
Antworten macht, nicht das Modell. Synthetische Dokumente, keine echten Daten.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from datetime import date, timedelta
from typing import Any
from urllib.parse import parse_qs

import httpx
import pytest
from app.bank.sealing import Pin
from app.core import config as api_config
from app.paperless.client import PaperlessClient
from app.paperless.secrets import seal_token
from sqlalchemy import text

from worker import config as worker_config
from worker.ai import payment_check
from worker.db import get_session_factory
from worker.paperless import sync

TOKEN = "0123456789abcdef0123456789abcdef01234567"
BASE = "http://paperless.test:8000"
VALID_IBAN = "DE89370400440532013000"


@pytest.fixture(autouse=True)
def _secrets(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("SUPABASE_JWT_SECRET", "test-geheimnis-fuer-paperless-0123456789abcdef")
    api_config.get_settings.cache_clear()
    worker_config.get_settings.cache_clear()
    yield
    api_config.get_settings.cache_clear()
    worker_config.get_settings.cache_clear()


# ---------------------------------------------------------------- nachgebautes Paperless


class FakePaperless:
    def __init__(self, documents: list[dict[str, Any]]) -> None:
        self.documents = documents
        self.tags: dict[int, str] = {1: "Mail"}
        self.bulk_edits: list[dict[str, Any]] = []
        self.token = TOKEN

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.headers.get("authorization") != f"Token {self.token}":
            return httpx.Response(401, json={"detail": "Invalid token."})
        path = request.url.path
        query = {key: values[0] for key, values in parse_qs(request.url.query.decode()).items()}
        if path == "/api/documents/" and request.method == "GET":
            found = sorted(self.documents, key=lambda doc: doc["added"])
            if "added__gt" in query:
                found = [doc for doc in found if doc["added"] > query["added__gt"].replace(
                    "+00:00", "Z")]
            return httpx.Response(200, json={"count": len(found), "next": None, "results": found})
        if path == "/api/documents/bulk_edit/":
            self.bulk_edits.append(json.loads(request.content))
            return httpx.Response(200, json={"result": "OK"})
        if path.startswith("/api/documents/") and path.count("/") == 4:
            doc_id = int(path.split("/")[3])
            for doc in self.documents:
                if doc["id"] == doc_id:
                    return httpx.Response(200, json=doc)
            return httpx.Response(404, json={"detail": "Not found."})
        if path.startswith("/api/correspondents/"):
            return httpx.Response(200, json={"id": 1, "name": "Stadtwerke Musterstadt"})
        if path.startswith("/api/document_types/"):
            object_id = int(path.split("/")[3])
            return httpx.Response(200, json={"id": object_id,
                                             "name": "Rechnung" if object_id == 1 else "Brief"})
        if path == "/api/tags/" and request.method == "GET":
            wanted = query.get("name__iexact", "").lower()
            results = [{"id": key, "name": name} for key, name in self.tags.items()
                       if name.lower() == wanted]
            return httpx.Response(200, json={"count": len(results), "results": results})
        if path == "/api/tags/" and request.method == "POST":
            payload = json.loads(request.content)
            assert payload["matching_algorithm"] == 0
            new_id = max(self.tags) + 1
            self.tags[new_id] = payload["name"]
            return httpx.Response(201, json={"id": new_id, "name": payload["name"]})
        return httpx.Response(404, json={"detail": "Not found."})

    def factory(self, base_url: str, token: Pin) -> PaperlessClient:
        return PaperlessClient(base_url, token, transport=httpx.MockTransport(self.handler))

    def tag_id(self, name: str) -> int:
        return next(key for key, value in self.tags.items() if value == name)


def _doc(doc_id: int, title: str, added: str, *, document_type: int | None = 1,
         content: str = "Rechnung") -> dict[str, Any]:
    return {"id": doc_id, "title": title, "content": content, "correspondent": 1,
            "document_type": document_type, "created": "2026-12-01", "added": added,
            "tags": [1]}


# ---------------------------------------------------------------- KI-Attrappe


def _field(value: Any, quote: str | None = None) -> dict[str, Any]:
    return {"value": value, "quote": quote if quote is not None else (
        str(value) if value is not None else None)}


def _reply(verdict: str, **fields: Any) -> payment_check.CheckReply:
    raw = {key: _field(None) for key in payment_check.FIELD_KEYS}
    raw.update({key: _field(value) for key, value in fields.items()})
    return payment_check.CheckReply(verdict, f"Erkannt als {verdict}.", fields=raw,
                                    model_name="testmodell", parts_sent=1, parts_total=1)


class FakeModel:
    def __init__(self, replies: dict[str, payment_check.CheckReply]) -> None:
        self.replies = replies
        self.seen: list[str] = []

    async def ask(self, settings: Any, target: Any, scope: Any,
                  facts: payment_check.DocumentFacts, content: str) -> payment_check.CheckReply:
        self.seen.append(facts.title)
        return self.replies[facts.title]


@pytest.fixture()
def model(monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeModel]:
    fake = FakeModel({})

    async def available(session: Any, household_id: uuid.UUID) -> tuple[Any, None]:
        return sync._Model(settings=None, target=None, scope=None), None  # type: ignore[arg-type]

    monkeypatch.setattr(sync, "_model", available)
    monkeypatch.setattr(payment_check, "ask_model", fake.ask)
    yield fake


# ---------------------------------------------------------------- Testdaten


async def _sql(sql: str, params: dict[str, Any] | None = None) -> list[Any]:
    async with get_session_factory()() as session:
        result = await session.execute(text(sql), params or {})
        rows = result.all() if result.returns_rows else []
        await session.commit()
    return rows


async def _household(*, check_scope: str = "all", token: str = TOKEN) -> uuid.UUID:
    household_id, user_id, connection_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await _sql("insert into auth.users (id, email) values (:id, :email)",
               {"id": str(user_id), "email": f"paperless-{user_id}@example.test"})
    await _sql("insert into households (id, name, timezone) "
               "values (:id, 'Paperless-Test', 'Europe/Berlin')", {"id": str(household_id)})
    await _sql("insert into household_members (household_id, user_id, role, status) "
               "values (:h, :u, 'owner', 'active')", {"h": str(household_id), "u": str(user_id)})
    await _sql(
        "insert into paperless_connections (id, household_id, base_url, token_ciphertext, "
        "  token_hint, check_scope, import_since) "
        "values (:id, :h, :base, :token, '…4567', :scope, :since)",
        {"id": str(connection_id), "h": str(household_id), "base": BASE,
         "token": seal_token(household_id, connection_id, token), "scope": check_scope,
         "since": date.today() - timedelta(days=30)},
    )
    return household_id


# ---------------------------------------------------------------- Feldpruefung


def test_check_fields_validates_and_never_guesses() -> None:
    today = date(2026, 12, 10)
    raw = {
        "creditor_name": _field(None),
        "creditor_iban": _field("DE89 3704 0044 0532 0130 00"),
        "creditor_bic": _field("cobadeffxxx"),
        "amount_minor": _field("1.234,56 EUR"),
        "fee_minor": _field(None),
        "currency": _field("eur"),
        "invoice_number": _field("RE-1"),
        "invoice_date": _field("01.12.2026"),
        "due_date": _field(None),
        "payment_term_days": _field(14, "zahlbar innerhalb von 14 Tagen"),
        "payment_reference": _field(None),
    }
    checked = sync.check_fields(raw, verdict="transfer", correspondent="Musterfirma",
                                document_created=None, own_iban_tails=set(), today=today)
    assert checked.values["creditor_name"] == "Musterfirma"
    assert checked.values["creditor_iban"] == VALID_IBAN
    assert checked.values["creditor_bic"] == "COBADEFFXXX"
    assert checked.values["amount_minor"] == 123456
    assert "amount_minor_unit_assumed" in checked.warnings
    assert checked.values["currency"] == "EUR"
    assert checked.values["due_date"] == date(2026, 12, 15)
    assert "due_date_computed" in checked.warnings
    assert checked.evidence["due_date"] == "zahlbar innerhalb von 14 Tagen"

    own = sync.check_fields(raw, verdict="direct_debit", correspondent=None,
                            document_created=None, own_iban_tails={"3000"}, today=today)
    assert "creditor_iban" not in own.values and "own_iban" in own.warnings
    assert "creditor_bic" not in own.values

    broken = dict(raw, creditor_iban=_field("DE00 1234"), due_date=_field("2026-11-01"),
                  amount_minor=_field(-500))
    bad = sync.check_fields(broken, verdict="transfer", correspondent=None,
                            document_created=None, own_iban_tails=set(), today=today)
    assert "iban_invalid" in bad.warnings and "creditor_iban" not in bad.values
    assert "due_before_invoice" in bad.warnings
    assert "amount_negative" in bad.warnings and "amount_minor" not in bad.values

    nothing = sync.check_fields(raw, verdict="no_payment", correspondent=None,
                                document_created=None, own_iban_tails=set(), today=today)
    assert nothing.values == {"currency": "EUR"} and nothing.evidence == {}


def test_filename_titles_are_replaced_by_the_label() -> None:
    assert sync.looks_like_filename("Dokumenteneingang_10-12-2026-c4b80001")
    assert sync.looks_like_filename("scan0042.pdf")
    assert not sync.looks_like_filename("Mahnung")
    assert not sync.looks_like_filename("Rechnung 2026 Stadtwerke")
    assert sync.payment_title("Dokumenteneingang_10-12-2026-c4b80001", {},
                              "Verwarngeld Geschwindigkeit") == "Verwarngeld Geschwindigkeit"
    assert sync.payment_title("Jahresabrechnung Strom", {}, "Strom") == "Jahresabrechnung Strom"
    assert sync.payment_title("", {"creditor_name": "Praxis", "invoice_number": "R-1"}) == (
        "Praxis R-1")


# ---------------------------------------------------------------- Lauf


async def test_sync_creates_payments_and_writes_tags(model: FakeModel) -> None:
    household_id = await _household()
    paperless = FakePaperless([
        _doc(101, "Stadtwerke Abrechnung", "2026-12-09T08:00:00Z"),
        _doc(102, "Infobrief", "2026-12-09T09:00:00Z", document_type=2),
        _doc(103, "Kassenbon Baumarkt", "2026-12-09T10:00:00Z"),
    ])
    model.replies = {
        "Stadtwerke Abrechnung": _reply("transfer", creditor_iban=VALID_IBAN, amount_minor=8950,
                                        invoice_number="RE-2026/0815", invoice_date="2026-12-01",
                                        due_date="2026-12-20"),
        "Infobrief": _reply("no_payment"),
        "Kassenbon Baumarkt": _reply("already_paid", amount_minor=1999,
                                     invoice_date="2026-12-08"),
    }
    result = await sync.sync_household(household_id, client_factory=paperless.factory)
    assert result.status == "active", result.message
    assert (result.fetched, result.checked, result.payments) == (3, 3, 2)

    docs = await _sql("select paperless_id, check_status, verdict from paperless_documents "
                      "where household_id = :h order by paperless_id", {"h": str(household_id)})
    assert [tuple(row) for row in docs] == [
        (101, "checked", "transfer"), (102, "checked", "no_payment"),
        (103, "checked", "already_paid")]
    payments = await _sql(
        "select d.paperless_id, p.kind, p.status, p.amount_minor, p.creditor_iban, p.due_date, "
        "  p.paid_via, p.creditor_name, p.evidence, p.tags_sync_pending, p.tags_written_state "
        "from open_payments p join paperless_documents d on d.id = p.paperless_document_id "
        "where p.household_id = :h order by d.paperless_id", {"h": str(household_id)})
    assert len(payments) == 2
    invoice, receipt = payments
    assert (invoice.kind, invoice.status, invoice.amount_minor) == ("transfer", "open", 8950)
    assert invoice.creditor_iban == VALID_IBAN and invoice.due_date == date(2026, 12, 20)
    assert invoice.creditor_name == "Stadtwerke Musterstadt"
    assert invoice.evidence["amount_minor"] == "8950"
    assert (receipt.kind, receipt.status, receipt.paid_via) == ("already_paid", "paid", "document")
    assert not invoice.tags_sync_pending and invoice.tags_written_state == "open"
    assert receipt.tags_written_state == "paid"

    open_tag, paid_tag = paperless.tag_id("offen"), paperless.tag_id("bezahlt")
    edits = {edit["documents"][0]: edit["parameters"] for edit in paperless.bulk_edits}
    assert edits[101] == {"add_tags": [open_tag], "remove_tags": [paid_tag]}
    assert edits[103] == {"add_tags": [paid_tag], "remove_tags": [open_tag]}
    assert 102 not in edits

    conn = (await _sql("select status, sync_cursor, tag_open_id, last_success_at "
                       "from paperless_connections where household_id = :h",
                       {"h": str(household_id)}))[0]
    assert conn.status == "active" and conn.tag_open_id == open_tag
    assert conn.sync_cursor.isoformat().startswith("2026-12-09T10:00:00")

    # Zweiter Lauf: nichts Neues, keine weiteren Tags, kein weiterer KI-Aufruf.
    model.seen.clear()
    paperless.bulk_edits.clear()
    again = await sync.sync_household(household_id, client_factory=paperless.factory)
    assert (again.fetched, again.checked, again.tags_written) == (0, 0, 0)
    assert model.seen == [] and paperless.bulk_edits == []

    # Erledigt in der App -> beide Tags weg.
    await _sql("update open_payments set status = 'dismissed', tags_sync_pending = true "
               "where household_id = :h and kind = 'transfer'", {"h": str(household_id)})
    await sync.sync_household(household_id, client_factory=paperless.factory)
    assert paperless.bulk_edits == [
        {"documents": [101], "method": "modify_tags",
         "parameters": {"add_tags": [], "remove_tags": [open_tag, paid_tag]}}]


async def test_reminder_links_and_duplicate_is_flagged(model: FakeModel) -> None:
    household_id = await _household()
    paperless = FakePaperless([
        _doc(201, "Rechnung Handwerk", "2026-12-08T08:00:00Z"),
        _doc(202, "Rechnung Handwerk Kopie", "2026-12-08T09:00:00Z"),
        _doc(203, "Mahnung Handwerk", "2026-12-09T08:00:00Z"),
    ])
    model.replies = {
        "Rechnung Handwerk": _reply("transfer", amount_minor=50000, invoice_number="H-7781"),
        "Rechnung Handwerk Kopie": _reply("transfer", amount_minor=50000, invoice_number="h 7781"),
        "Mahnung Handwerk": _reply("reminder", amount_minor=50500, fee_minor=500,
                                   invoice_number="H-7781"),
    }
    await sync.sync_household(household_id, client_factory=paperless.factory)
    rows = await _sql(
        "select d.paperless_id, p.id, p.is_reminder, p.reminder_of_id, p.fee_minor, p.warnings "
        "from open_payments p join paperless_documents d on d.id = p.paperless_document_id "
        "where p.household_id = :h order by d.paperless_id", {"h": str(household_id)})
    original, copy, reminder = rows
    assert f"duplicate_of:{original.id}" in copy.warnings
    assert reminder.is_reminder and reminder.reminder_of_id == original.id
    assert reminder.fee_minor == 500


async def test_invoice_scope_skips_other_types(model: FakeModel) -> None:
    household_id = await _household(check_scope="invoices")
    paperless = FakePaperless([
        _doc(301, "Rechnung", "2026-12-09T08:00:00Z", document_type=1),
        _doc(302, "Brief", "2026-12-09T09:00:00Z", document_type=2),
    ])
    model.replies = {"Rechnung": _reply("transfer", amount_minor=100)}
    await sync.sync_household(household_id, client_factory=paperless.factory)
    docs = await _sql("select paperless_id, check_status from paperless_documents "
                      "where household_id = :h order by paperless_id", {"h": str(household_id)})
    assert [tuple(row) for row in docs] == [(301, "checked"), (302, "skipped")]
    assert model.seen == ["Rechnung"]


async def test_rejected_key_stops_until_a_new_one(model: FakeModel) -> None:
    household_id = await _household()
    paperless = FakePaperless([_doc(401, "Rechnung", "2026-12-09T08:00:00Z")])
    paperless.token = "f" * 40
    result = await sync.sync_household(household_id, client_factory=paperless.factory)
    assert result.status == "auth_failed"
    conn = (await _sql("select status, status_message from paperless_connections "
                       "where household_id = :h", {"h": str(household_id)}))[0]
    assert conn.status == "auth_failed" and "abgelehnt" in conn.status_message
    assert household_id not in await sync.households_due()
    skipped = await sync.sync_household(household_id, client_factory=paperless.factory)
    assert skipped.status == "skipped"


async def test_without_ai_documents_wait(monkeypatch: pytest.MonkeyPatch) -> None:
    household_id = await _household()

    async def disabled(session: Any, household: uuid.UUID) -> tuple[None, str]:
        return None, "Die KI ist ausgeschaltet – neue Dokumente warten auf die Prüfung."

    monkeypatch.setattr(sync, "_model", disabled)
    paperless = FakePaperless([_doc(501, "Rechnung", "2026-12-09T08:00:00Z")])
    result = await sync.sync_household(household_id, client_factory=paperless.factory)
    assert result.status == "active" and result.checked == 0
    doc = (await _sql("select check_status, check_message from paperless_documents "
                      "where household_id = :h", {"h": str(household_id)}))[0]
    assert doc.check_status == "pending" and "ausgeschaltet" in doc.check_message


async def test_unusable_answers_end_as_failed(model: FakeModel) -> None:
    household_id = await _household()
    paperless = FakePaperless([_doc(601, "Kaputt", "2026-12-09T08:00:00Z")])
    model.replies = {
        "Kaputt": payment_check.CheckReply(None, None, reason_code="model_output_unusable")
    }
    for _ in range(sync.MAX_ATTEMPTS):
        await sync.sync_household(household_id, client_factory=paperless.factory)
    doc = (await _sql("select check_status, check_attempts from paperless_documents "
                      "where household_id = :h", {"h": str(household_id)}))[0]
    assert (doc.check_status, doc.check_attempts) == ("failed", sync.MAX_ATTEMPTS)


async def test_recheck_takes_the_title_renamed_in_paperless(
    model: FakeModel, monkeypatch: pytest.MonkeyPatch
) -> None:
    household_id = await _household()
    paperless = FakePaperless(
        [_doc(701, "Dokumenteneingang_10-12-2026-ab12", "2026-12-09T08:00:00Z")]
    )
    enabled = sync._model

    async def disabled(session: Any, household: uuid.UUID) -> tuple[None, str]:
        return None, "Die KI ist ausgeschaltet."

    monkeypatch.setattr(sync, "_model", disabled)
    await sync.sync_household(household_id, client_factory=paperless.factory)
    # In Paperless umbenannt (etwa per Workflow "KI einsortieren").
    paperless.documents[0]["title"] = "Verwarngeld Gemeinde"
    monkeypatch.setattr(sync, "_model", enabled)
    model.replies = {"Verwarngeld Gemeinde": _reply("transfer", amount_minor=3000)}
    await sync.sync_household(household_id, client_factory=paperless.factory)
    rows = await _sql("select d.title, p.title as payment_title from paperless_documents d "
                      "join open_payments p on p.paperless_document_id = d.id "
                      "where d.household_id = :h", {"h": str(household_id)})
    assert [tuple(row) for row in rows] == [("Verwarngeld Gemeinde", "Verwarngeld Gemeinde")]
