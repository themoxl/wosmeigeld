"""Vertragspruefung Dokument <-> Vertrag <-> Bank gegen die echte Datenbank
(docs/THEA.md 4.7, GET /v1/contracts/{id}/document-check).

Vertrag und Konto entstehen ueber die API, Buchungen und ihre Zuordnung
(contract_occurrences) per SQL wie in tests/test_contract_evidence.py,
Haushaltsdokumente samt Extraktion direkt in der Datenbank - Hochladen und
Auslesen prueft tests/test_household_documents.py. Alle Daten relativ zu
heute, damit die Suite in jedem Monat laeuft.
"""

import json
import uuid
from datetime import date, timedelta
from typing import Any

import psycopg
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.assistant.tools.base import read_only_session
from app.core.config import get_settings
from app.core.db import get_session_factory
from app.main import app
from app.schemas.household_document import CONTRACT_FIELD_KEYS
from app.services import contract_document_check_service
from tests.test_household_isolation import _auth_headers, _signup, _user_id_from_token

client = TestClient(app)
_DSN = get_settings().database_url.replace("postgresql+psycopg://", "postgresql://")
TODAY = date.today()
Headers = dict[str, str]


# ---------------------------------------------------------------- Helfer


def _household(name: str = "Vertragsprüfung") -> tuple[Headers, str]:
    token = _signup(f"doccheck-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-6")
    household = client.post(
        "/v1/households", json={"name": name}, headers=_auth_headers(token)
    ).json()
    return {**_auth_headers(token), "X-Household-Id": household["id"]}, token


def _account(headers: Headers) -> str:
    response = client.post(
        "/v1/accounts", json={"name": "Girokonto", "account_type": "checking"}, headers=headers
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def _contract(headers: Headers, **body: Any) -> str:
    payload = {
        "name": "Strom Stadtwerke",
        "provider_label": "Stadtwerke Musterstadt",
        "amount_minor": 8950,
        "frequency": "monthly",
        "next_due_date": TODAY.isoformat(),
        **body,
    }
    response = client.post("/v1/contracts", json=payload, headers=headers)
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def _sql(query: str, params: dict[str, Any] | None = None) -> list[tuple[Any, ...]]:
    with psycopg.connect(_DSN) as connection:
        cursor = connection.execute(query, params or {})
        rows = cursor.fetchall() if cursor.description else []
        connection.commit()
        return rows


def _booking(headers: Headers, account: str, contract: str, booked: date, amount: int) -> str:
    """Buchung per SQL und als Treffer des Vertrags zugeordnet."""
    household = headers["X-Household-Id"]
    ((transaction_id,),) = _sql(
        "insert into transactions (household_id, account_id, booked_date, amount_minor, "
        "payee_label) values (%(h)s, %(a)s, %(d)s, %(m)s, 'Stadtwerke Musterstadt') "
        "returning id",
        {"h": household, "a": account, "d": booked, "m": amount},
    )
    _sql(
        "insert into contract_occurrences (household_id, contract_id, due_date, status, "
        "transaction_id, booked_date, amount_minor, matched_at) values (%(h)s, %(c)s, %(d)s, "
        "'matched', %(t)s, %(d)s, %(m)s, now())",
        {"h": household, "c": contract, "d": booked, "t": transaction_id, "m": amount},
    )
    return str(transaction_id)


def _document(
    headers: Headers,
    *,
    contract: str | None,
    doc_type: str = "contract",
    fields: dict[str, Any] | None = None,
    extraction: str = "confirmed",
    document_date: date | None = None,
    evidence: dict[str, Any] | None = None,
    title: str = "Vertragsbestätigung",
) -> str:
    """Haushaltsdokument mit einer Seite und juengster Extraktion.

    extraction: confirmed | proposed | skipped (KI aus) | none (keine Zeile)."""
    household = headers["X-Household-Id"]
    document_id = str(uuid.uuid4())
    values = {key: None for key in CONTRACT_FIELD_KEYS}
    values.update(fields or {})
    _sql(
        "insert into household_documents (id, household_id, title, doc_type, doc_type_source, "
        "original_filename, mime_type, size_bytes, sha256, storage_key, page_count, status, "
        "document_date, processed_at) values (%(id)s, %(h)s, %(title)s, %(type)s, 'user', "
        "'vertrag.pdf', 'application/pdf', 1, %(sha)s, %(key)s, 1, 'ready', %(date)s, now())",
        {
            "id": document_id,
            "h": household,
            "title": title,
            "type": doc_type,
            "sha": uuid.uuid4().hex + uuid.uuid4().hex,
            "key": f"test/{document_id}.pdf",
            "date": document_date,
        },
    )
    _sql(
        "insert into household_document_pages (household_id, document_id, page_number, method, "
        "text) values (%(h)s, %(d)s, 1, 'pdf_text', 'Vertragsbestätigung')",
        {"h": household, "d": document_id},
    )
    if contract is not None:
        _sql(
            "insert into household_document_links (household_id, document_id, entity_type, "
            "entity_id) values (%(h)s, %(d)s, 'contract', %(c)s)",
            {"h": household, "d": document_id, "c": contract},
        )
    if extraction != "none":
        confirmed = extraction == "confirmed"
        _sql(
            "insert into household_document_extractions (household_id, document_id, "
            "extractor_version, status, reason, fields, field_evidence, confirmed_fields, "
            "confirmed_at) values (%(h)s, %(d)s, 'test', %(status)s, %(reason)s, "
            "%(fields)s::jsonb, %(evidence)s::jsonb, %(confirmed)s::jsonb, "
            "case when %(is_confirmed)s then now() end)",
            {
                "h": household,
                "d": document_id,
                "status": extraction,
                "reason": "ai_disabled" if extraction == "skipped" else None,
                "fields": json.dumps(values if extraction != "skipped" else {}),
                "evidence": json.dumps(evidence or {}),
                "confirmed": json.dumps(values) if confirmed else None,
                "is_confirmed": confirmed,
            },
        )
    return document_id


def _check(headers: Headers, contract: str) -> dict[str, Any]:
    response = client.get(f"/v1/contracts/{contract}/document-check", headers=headers)
    assert response.status_code == 200, response.text
    return dict(response.json())


def _field(result: dict[str, Any], name: str) -> dict[str, Any]:
    return next(item for item in result["fields"] if item["field"] == name)


def _codes(result: dict[str, Any]) -> list[str]:
    return [item["code"] for item in result["findings"]]


def _months_ago(months: int, day: int = 3) -> date:
    total = TODAY.year * 12 + TODAY.month - 1 - months
    return date(total // 12, total % 12 + 1, day)


# ---------------------------------------------------------------- Abgleich


def test_everything_matches_with_evidence() -> None:
    headers, _token = _household()
    account = _account(headers)
    start = _months_ago(6, 1)
    contract = _contract(
        headers,
        starts_on=start.isoformat(),
        min_term_months=24,
        cancellation_period_days=90,
        renewal_term_months=12,
    )
    for months in (5, 4, 3, 2):
        _booking(headers, account, contract, _months_ago(months), -8950)
    document = _document(
        headers,
        contract=contract,
        document_date=start - timedelta(days=20),
        fields={
            "provider": "Stadtwerke Musterstadt GmbH",
            "amount_minor": 8950,
            "interval": "monthly",
            "start_date": start.isoformat(),
            "minimum_term_months": 24,
            "notice_period_days": 90,
            "price_guarantee_until": (TODAY + timedelta(days=100)).isoformat(),
        },
        evidence={
            "_pages": [{"page_number": 1, "rotation": 90, "method": "pdf_text"}],
            "amount_minor": {
                "source": "ai",
                "quote": "Monatlicher Abschlag: 89,50 EUR",
                "verified": True,
                "quote_matches_value": True,
                "locations": [
                    {"page_number": 1, "box": [0.1, 0.2, 0.5, 0.25], "method": "pdf_text",
                     "confidence": None}
                ],
            },
        },
    )

    result = _check(headers, contract)
    assert result["main_document_id"] == document
    for name in ("amount_minor", "interval", "start_date", "minimum_term_months",
                 "notice_period_days", "price_guarantee_until"):
        assert _field(result, name)["status"] == "match", _field(result, name)
    amount = _field(result, "amount_minor")
    assert amount["document"]["value"] == 8950 and amount["document"]["confirmed"] is True
    assert amount["contract"]["value"] == 8950
    assert amount["bank"] == {"value": 8950, "since": _months_ago(5).isoformat()}
    evidence = amount["document"]["evidence"]
    assert evidence["document_id"] == document and evidence["field"] == "amount_minor"
    assert evidence["quote"] == "Monatlicher Abschlag: 89,50 EUR"
    assert evidence["locations"] == [
        {"page_number": 1, "box": [0.1, 0.2, 0.5, 0.25], "method": "pdf_text",
         "confidence": None, "rotation": 90}
    ]
    # Der Kuendigungstermin steht nicht im Dokument; der Vertrag rechnet ihn.
    cancellation = _field(result, "next_cancellation_date")
    assert cancellation["status"] == "missing_in_document"
    assert cancellation["contract"]["value"] is not None
    assert _field(result, "start_date")["bank"]["value"] == _months_ago(5).isoformat()
    assert result["bank"]["stages"] == [
        {"amount_minor": 8950, "valid_from": _months_ago(5).isoformat(), "valid_to": None,
         "transaction_count": 4}
    ]
    assert [item["role"] for item in result["documents"]] == ["main"]
    assert _codes(result) == []


def test_differences_and_unconfirmed_fields() -> None:
    headers, _token = _household()
    account = _account(headers)
    contract = _contract(
        headers, amount_minor=9950, frequency="quarterly", cancellation_period_days=30
    )
    for months in (3, 2, 1):
        _booking(headers, account, contract, _months_ago(months), -7950)
    document = _document(
        headers,
        contract=contract,
        extraction="proposed",
        document_date=_months_ago(4),
        fields={
            "amount_minor": 8950,
            "interval": "monthly",
            "minimum_term_months": 24,
            "notice_period_days": 90,
        },
    )

    result = _check(headers, contract)
    amount = _field(result, "amount_minor")
    assert amount["status"] == "differs"
    assert amount["document"] == {
        "value": 8950, "document_id": document, "confirmed": False, "evidence": None
    }
    assert "Vertrag 99,50 € statt 89,50 €" in amount["note"]
    assert "79,50 €" in amount["note"] and "Turnus weicht ab" in amount["note"]
    interval = _field(result, "interval")
    assert interval["status"] == "differs"
    assert interval["contract"]["value"] == "quarterly"
    assert _field(result, "minimum_term_months")["status"] == "missing_in_contract"
    notice = _field(result, "notice_period_days")
    assert notice["status"] == "differs" and notice["contract"]["value"] == 30
    assert _field(result, "start_date")["status"] == "unknown"
    # Bank niedriger als das Dokument: keine Preiserhoehung, aber eine Abweichung.
    assert "document_amount_differs_from_bookings" in _codes(result)
    assert "price_increase_without_document" not in _codes(result)
    unconfirmed = [item for item in result["findings"] if item["code"] == "document_unconfirmed"]
    assert [item["document_id"] for item in unconfirmed] == [document]


def test_price_increase_without_document_until_the_letter_is_linked() -> None:
    headers, _token = _household()
    account = _account(headers)
    contract = _contract(headers, amount_minor=1299)
    for months in (6, 5, 4):
        _booking(headers, account, contract, _months_ago(months), -1299)
    raised = _months_ago(3)
    for months in (3, 2, 1):
        _booking(headers, account, contract, _months_ago(months), -1499)
    main = _document(
        headers,
        contract=contract,
        document_date=_months_ago(8),
        fields={"amount_minor": 1299, "interval": "monthly"},
    )

    result = _check(headers, contract)
    (finding,) = [
        item for item in result["findings"] if item["code"] == "price_increase_without_document"
    ]
    assert finding["document_id"] == main
    assert finding["document_minor"] == 1299 and finding["bank_minor"] == 1499
    assert finding["since"] == raised.isoformat()
    assert _field(result, "amount_minor")["status"] == "differs"
    assert [stage["amount_minor"] for stage in result["bank"]["stages"]] == [1299, 1499]

    letter = _document(
        headers,
        contract=contract,
        doc_type="price_change",
        title="Preisanpassung",
        document_date=raised - timedelta(days=30),
        fields={"amount_minor": 1499, "start_date": raised.isoformat()},
    )
    result = _check(headers, contract)
    assert "price_increase_without_document" not in _codes(result)
    assert "document_amount_differs_from_bookings" not in _codes(result)
    amount = _field(result, "amount_minor")
    assert amount["document"]["value"] == 1499 and amount["document"]["document_id"] == letter
    # Der Vertragsdatensatz steht noch auf dem alten Preis.
    assert amount["status"] == "differs" and "Vertrag 12,99 €" in amount["note"]
    assert [(item["document_id"], item["role"]) for item in result["documents"]] == [
        (main, "main"),
        (letter, "price_change"),
    ]


def test_price_guarantee_broken_by_an_increase() -> None:
    headers, _token = _household()
    account = _account(headers)
    contract = _contract(headers, amount_minor=3000)
    signed = TODAY - timedelta(days=150)
    for days in (10, 40):
        _booking(headers, account, contract, signed + timedelta(days=days), -3000)
    raised = signed + timedelta(days=70)
    for days in (70, 100):
        _booking(headers, account, contract, signed + timedelta(days=days), -3500)
    guarantee_until = TODAY + timedelta(days=60)
    main = _document(
        headers,
        contract=contract,
        document_date=signed,
        fields={
            "amount_minor": 3000,
            "interval": "monthly",
            "price_guarantee_until": guarantee_until.isoformat(),
        },
    )
    # Ein Preisschreiben liegt vor - die Erhoehung ist belegt, bricht aber die
    # Preisgarantie.
    _document(
        headers,
        contract=contract,
        doc_type="price_change",
        document_date=raised - timedelta(days=30),
        fields={"amount_minor": 3500, "start_date": raised.isoformat()},
    )

    result = _check(headers, contract)
    (finding,) = [
        item
        for item in result["findings"]
        if item["code"] == "price_guarantee_active_but_increase"
    ]
    assert finding["document_id"] == main
    assert finding["document_minor"] == 3000 and finding["bank_minor"] == 3500
    assert finding["since"] == raised.isoformat()
    guarantee = _field(result, "price_guarantee_until")
    assert guarantee["status"] == "differs"
    assert guarantee["document"]["value"] == guarantee_until.isoformat()
    assert guarantee["bank"] == {"value": 3500, "since": raised.isoformat()}
    assert "price_increase_without_document" not in _codes(result)


def test_without_document_or_reading_the_result_is_clean() -> None:
    headers, _token = _household()
    account = _account(headers)
    contract = _contract(headers, amount_minor=1000)
    for months in (4, 3):
        _booking(headers, account, contract, _months_ago(months), -1000)
    for months in (2, 1):
        _booking(headers, account, contract, _months_ago(months), -1200)
    # Eine Rechnung am Vertrag ist kein Vertragsdokument.
    _document(headers, contract=contract, doc_type="invoice", extraction="none")

    result = _check(headers, contract)
    assert result["main_document_id"] is None and result["documents"] == []
    assert _codes(result) == ["no_document", "price_increase_without_document"]
    increase = result["findings"][1]
    assert increase["document_minor"] is None and increase["bank_minor"] == 1200
    assert {item["status"] for item in result["fields"]} == {"unknown"}
    assert _field(result, "amount_minor")["bank"]["value"] == 1200

    # KI aus: das Dokument ist gelesen, die Felder sind ausdruecklich leer.
    unread = _document(headers, contract=contract, extraction="skipped")
    result = _check(headers, contract)
    assert result["main_document_id"] == unread
    (finding, *_rest) = result["findings"]
    assert finding["code"] == "document_not_read" and finding["document_id"] == unread
    assert "KI ist ausgeschaltet" in finding["message"]
    assert {item["status"] for item in result["fields"]} == {"unknown"}
    assert result["documents"][0]["extraction_status"] == "skipped"


def test_notice_deadline_upcoming_from_the_contract_rule() -> None:
    headers, _token = _household()
    contract = _contract(
        headers,
        # Laufzeit endet in gut zwei Monaten, die Frist (30 Tage) davor.
        starts_on=(TODAY - timedelta(days=300)).isoformat(),
        min_term_months=12,
        cancellation_period_days=30,
    )
    deadline = client.get(f"/v1/contracts/{contract}", headers=headers).json()["term_deadline"]
    assert deadline["kind"] == "fixed_term"
    _document(
        headers,
        contract=contract,
        fields={"next_cancellation_date": deadline["term_ends_on"], "minimum_term_months": 12},
    )

    result = _check(headers, contract)
    (finding,) = [item for item in result["findings"] if item["code"] == "notice_deadline_upcoming"]
    assert finding["deadline_on"] == deadline["deadline_on"]
    assert finding["term_ends_on"] == deadline["term_ends_on"]
    assert 0 <= finding["days_left"] <= 120
    assert _field(result, "next_cancellation_date")["status"] == "match"
    assert _field(result, "minimum_term_months")["status"] == "match"


# ---------------------------------------------------------------- Isolation


async def test_other_households_never_see_the_check() -> None:
    headers_a, _token_a = _household("Prüfung A")
    contract = _contract(headers_a)
    _document(headers_a, contract=contract, fields={"amount_minor": 8950})
    headers_b, token_b = _household("Prüfung B")

    # Eigener Haushalt, fremde Vertrags-ID: unsichtbar wie unbekannt.
    response = client.get(f"/v1/contracts/{contract}/document-check", headers=headers_b)
    assert response.status_code == 404
    assert response.json()["detail"] == "contract_not_found"
    # Fremder Haushaltskontext: kein Mitglied.
    response = client.get(
        f"/v1/contracts/{contract}/document-check",
        headers={**headers_b, "X-Household-Id": headers_a["X-Household-Id"]},
    )
    assert response.status_code in (403, 404)

    # Auch ohne die Mitgliedschaftspruefung der API (Theas Weg): RLS allein.
    household_a = uuid.UUID(headers_a["X-Household-Id"])
    async with read_only_session(
        get_session_factory(),
        household_id=household_a,
        user_id=uuid.UUID(_user_id_from_token(token_b)),
        timeout_ms=60_000,
    ) as session:
        with pytest.raises(HTTPException) as caught:
            await contract_document_check_service.check_contract_documents(
                session, household_a, uuid.UUID(contract), today=TODAY
            )
    assert caught.value.status_code == 404


async def test_the_check_runs_read_only_for_the_owner() -> None:
    headers, token = _household()
    contract = _contract(headers)
    document = _document(headers, contract=contract, fields={"amount_minor": 8950})
    household = uuid.UUID(headers["X-Household-Id"])
    async with read_only_session(
        get_session_factory(),
        household_id=household,
        user_id=uuid.UUID(_user_id_from_token(token)),
        timeout_ms=60_000,
    ) as session:
        result = await contract_document_check_service.check_contract_documents(
            session, household, uuid.UUID(contract), today=TODAY
        )
    assert result.main_document_id == uuid.UUID(document)
    assert result.fields[0].status == "match"
