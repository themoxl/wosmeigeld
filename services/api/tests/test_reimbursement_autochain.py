"""Automatische Erstattungskette: Einreichung -> Vorgaenge -> Abrechnung -> Konto.

Echte Auslese (Textregeln, ohne KI) und echter Kettenlauf gegen die
Testdatenbank, in einer Sitzung ohne `app.household_id` - so laeuft der Worker.
Synthetische Belege (Musterkasse, Testperson Beispiel), keine echten Daten.
"""

from __future__ import annotations

import asyncio
import sys
import uuid
from datetime import date
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

import fitz

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))

from worker.health_documents import processor  # noqa: E402

from app.core.db import get_session_factory
from app.services import reimbursement_autochain
from tests.test_household_documents import (  # noqa: F401 - storage_root ist autouse
    Headers,
    _household,
    _sql,
    client,
    storage_root,
)

SHEET = ["Einreichung: 10000042", "Eingangsdatum: 02.12.2026 17:01:51", "Vertrag: 09111222X00",
         "Sparte: Kranken", "Dokumente: 2"]
PHARMACY = ["Muster-Apotheke am Markt", "Rezept vom 28.11.2026", "PZN 01234567 Mittel 12,50",
            "PZN 07654321 Salbe 19,68", "Summe EUR 32,18"]
DOCTOR = ["Praxis Dr. Beispiel", "Rechnung Nr. R-2026-77", "Rechnungsdatum: 25.11.2026",
          "Ambulante Behandlung", "Rechnungsbetrag 56,30 EUR"]
# Ein Kassenbon, auf dem die Texterkennung keinen Betrag findet.
FADED = ["Muster-Apotheke am Markt", "Rezept vom 29.11.2026", "PZN 01234567 Mittel"]


def _statement(row: str, payout: str, *, deductible: str | None = None,
               patient: str = "Testperson Beispiel", number: str = "26 12 00001",
               day: str = "06.12.2026") -> list[str]:
    lines = ["Musterkasse Krankenversicherung", f"Leistungsabrechnung Nr. {number}",
             f"0107/ 01 000 000 E 00 ABC 00000 {day}Team der Kundenberatung",
             f"{patient}, geb. 01.01.2015", row]
    if deductible:
        lines.append(f"-- Selbstbehalt TAR1+ - {deductible} 2026")
    return [*lines, f"Auszahlungsbetrag {payout}"]


def _pdf(pages: list[list[str]]) -> bytes:
    with fitz.open() as document:
        for lines in pages:
            page = document.new_page()
            for index, line in enumerate(lines):
                page.insert_text((50, 60 + index * 24), line, fontsize=11)
        return bytes(document.tobytes())


def _person(headers: Headers, name: str = "Testperson Beispiel") -> str:
    response = client.post("/v1/reimbursements/people", json={"display_name": name},
                           headers=headers)
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def _upload(headers: Headers, person_id: str, pages: list[list[str]], name: str) -> str:
    with patch("app.api.v1.routes.reimbursements.drain_queue_actor.send"):
        response = client.post(
            "/v1/reimbursements/documents", data={"person_id": person_id},
            files={"file": (name, _pdf(pages), "application/pdf")}, headers=headers,
        )
    assert response.status_code == 201, response.text
    return str(response.json()["document"]["id"])


def _extract(headers: Headers) -> None:
    async def run() -> None:
        async with get_session_factory()() as session:
            await processor.process_queued_documents(
                session, uuid.UUID(headers["X-Household-Id"]), None,
                AsyncMock(), AsyncMock(return_value=False),
            )
            await session.commit()

    asyncio.run(run())


def _chain(headers: Headers) -> dict[str, int]:
    async def run() -> dict[str, int]:
        async with get_session_factory()() as session:
            result = await reimbursement_autochain.run(
                session, uuid.UUID(headers["X-Household-Id"]))
            await session.commit()
            return result.as_dict()

    return asyncio.run(run())


def _status(headers: Headers, document_id: str) -> str:
    response = client.get(f"/v1/reimbursements/documents/{document_id}", headers=headers)
    assert response.status_code == 200, response.text
    return str(response.json()["processing_status"])


def _overview(headers: Headers) -> dict[str, Any]:
    response = client.get("/v1/reimbursements/overview?year=2026", headers=headers)
    assert response.status_code == 200, response.text
    return dict(response.json())


def _cases(headers: Headers) -> list[dict[str, Any]]:
    response = client.get("/v1/reimbursements/cases", headers=headers)
    assert response.status_code == 200, response.text
    return list(response.json())


def _suggestions(headers: Headers) -> list[dict[str, Any]]:
    response = client.get("/v1/reimbursements/suggestions", headers=headers)
    assert response.status_code == 200, response.text
    return list(response.json())


def _submission(headers: Headers, person_id: str, *receipts: list[str]) -> str:
    sheet = [line if not line.startswith("Dokumente") else f"Dokumente: {len(receipts)}"
             for line in SHEET]
    return _upload(headers, person_id, [sheet, *receipts], "Einreichung.pdf")


def test_einreichung_wird_vorgaenge_und_die_abrechnung_entscheidet() -> None:
    headers = _household()
    person_id = _person(headers)
    submission = _submission(headers, person_id, PHARMACY, DOCTOR)
    statement = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "32,18")],
        "Abrechnung.pdf")
    _extract(headers)
    assert _status(headers, submission) == "confirmed"
    assert _status(headers, statement) == "confirmed"

    result = _chain(headers)
    assert result["receipt_cases"] == 2
    assert result["decisions"] == 1
    assert result["statement_cases"] == 0

    cases = {case["billed_minor"]: case for case in _cases(headers)}
    assert set(cases) == {3218, 5630}
    assert cases[3218]["expected_minor"] == 3218
    assert cases[3218]["origin_kind"] == "receipt"
    assert cases[3218]["auto_managed"] is True
    assert cases[5630]["decision_status"] == "processing"

    overview = _overview(headers)
    group = overview["submissions"][0]
    assert group["reference"] == "10000042"
    statuses = {item["billed_minor"]: item["status"] for item in group["receipts"]}
    assert statuses == {3218: "reimbursed", 5630: "waiting"}
    assert overview["submitted_minor"] == 3218 + 5630
    assert overview["approved_minor"] == 3218
    assert overview["open_minor"] == 5630 + 3218

    # Ein zweiter Lauf aendert nichts.
    assert not any(_chain(headers).values())
    assert len(_cases(headers)) == 2


def test_die_reihenfolge_der_uploads_ist_egal() -> None:
    headers = _household()
    person_id = _person(headers)
    _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "32,18")],
        "Abrechnung.pdf")
    _extract(headers)
    assert _chain(headers)["statement_cases"] == 1
    [early] = _cases(headers)
    assert early["origin_kind"] == "statement"

    _submission(headers, person_id, PHARMACY, DOCTOR)
    _extract(headers)
    result = _chain(headers)
    assert result["receipt_cases"] == 2
    assert result["decisions"] == 1

    cases = _cases(headers)
    # Die Abrechnung ist zu ihrem Beleg umgezogen, ihr eigener Vorgang ist weg.
    assert {case["origin_kind"] for case in cases} == {"receipt"}
    assert {case["billed_minor"]: case["expected_minor"] for case in cases} == {
        3218: 3218, 5630: 0}


def test_unsicher_wird_vorschlag_und_annehmen_uebernimmt_den_betrag() -> None:
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, FADED)
    statement = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 44,25 44,25 44,25 2026", "15,73",
        deductible="28,52")], "Abrechnung.pdf")
    _extract(headers)
    result = _chain(headers)
    assert result["receipt_cases"] == 1
    assert result["decisions"] == 0
    assert result["statement_cases"] == 0

    [case] = _cases(headers)
    assert case["billed_source"] == "unknown"
    [suggestion] = _suggestions(headers)
    assert suggestion["kind"] == "link"
    assert suggestion["document_id"] == statement
    assert suggestion["candidates"][0]["case_id"] == case["id"]
    assert _overview(headers)["suggestion_count"] == 1

    accepted = client.post("/v1/reimbursements/suggestions/accept", json={"decisions": [{
        "kind": "link", "document_id": statement, "item_index": -1,
        "case_id": case["id"]}]}, headers=headers)
    assert accepted.status_code == 200, accepted.text
    assert accepted.json() == {"accepted": 1, "failed": []}

    [case] = _cases(headers)
    assert case["billed_minor"] == 4425
    assert case["billed_source"] == "statement"
    assert case["expected_minor"] == 1573
    assert case["deductible_minor"] == 2852
    assert _suggestions(headers) == []
    rows = _sql("select source, previous_billed_minor from reimbursement_document_links "
                "where document_id = %s", statement)
    assert rows == [("user", 0)]


def test_gehoert_zu_keinem_ergibt_einen_vorgang_aus_der_abrechnung() -> None:
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, FADED)
    statement = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 44,25 44,25 44,25 2026", "44,25")],
        "Abrechnung.pdf")
    _extract(headers)
    _chain(headers)
    with patch("app.api.v1.routes.reimbursements.enqueue_reimbursement_reconcile"):
        response = client.post("/v1/reimbursements/suggestions/reject", json={
            "kind": "link", "document_id": statement, "none_of_them": True}, headers=headers)
    assert response.status_code == 204, response.text
    assert _chain(headers)["statement_cases"] == 1
    assert _suggestions(headers) == []
    assert {case["origin_kind"] for case in _cases(headers)} == {"receipt", "statement"}


def test_gutschrift_wird_der_abrechnung_zugeordnet_und_zuruecknehmbar() -> None:
    headers = _household()
    household_id = headers["X-Household-Id"]
    person_id = _person(headers)
    _submission(headers, person_id, PHARMACY)
    _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "32,18")],
        "Abrechnung.pdf")
    [[account_id]] = _sql("insert into accounts (household_id, name, account_type) "
                          "values (%s, 'Girokonto', 'checking') returning id", household_id)
    _sql("insert into transactions (household_id, account_id, booked_date, amount_minor, "
         "payee_label, purpose_raw) values (%s, %s, %s, 3218, 'Musterkasse', 'Erstattung')",
         household_id, account_id, date(2026, 12, 9))
    _extract(headers)
    result = _chain(headers)
    assert result["decisions"] == 1
    assert result["bank_allocations"] == 1

    [case] = _cases(headers)
    assert case["reimbursed_minor"] == 3218
    receipt = _overview(headers)["submissions"][0]["receipts"][0]
    assert receipt["status"] == "paid_out"
    [[allocation_id, source]] = _sql(
        "select id, source from health_transaction_allocations where case_id = %s", case["id"])
    assert source == "rule"

    response = client.post("/v1/reimbursements/auto/revert",
                           json={"allocation_id": str(allocation_id)}, headers=headers)
    assert response.status_code == 204, response.text
    assert _cases(headers)[0]["reimbursed_minor"] == 0
    # Zurueckgenommen bleibt zurueckgenommen.
    assert _chain(headers)["bank_allocations"] == 0


def test_automatischer_vorgang_laesst_sich_zuruecknehmen() -> None:
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, PHARMACY, DOCTOR)
    _extract(headers)
    _chain(headers)
    doctor = next(case for case in _cases(headers) if case["billed_minor"] == 5630)

    response = client.post("/v1/reimbursements/auto/revert",
                           json={"case_id": doctor["id"]}, headers=headers)
    assert response.status_code == 204, response.text
    assert [case["billed_minor"] for case in _cases(headers)] == [3218]
    assert _chain(headers)["receipt_cases"] == 0

    # Ein von Hand geaenderter Vorgang gehoert nicht mehr der Kette.
    [pharmacy] = _cases(headers)
    response = client.patch(f"/v1/reimbursements/cases/{pharmacy['id']}",
                            json={"provider_name": "Apotheke am Markt"}, headers=headers)
    assert response.status_code == 200, response.text
    response = client.post("/v1/reimbursements/auto/revert",
                           json={"case_id": pharmacy["id"]}, headers=headers)
    assert response.status_code == 409


def test_herausnehmen_raeumt_die_kette_auf() -> None:
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, PHARMACY)
    statement = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "32,18")],
        "Abrechnung.pdf")
    _extract(headers)
    _chain(headers)
    assert _cases(headers)[0]["expected_minor"] == 3218

    response = client.delete(f"/v1/reimbursements/documents/{statement}", headers=headers)
    assert response.status_code == 204, response.text
    [case] = _cases(headers)
    # Der Bescheid ist entzogen, statt "entschieden" stehen zu bleiben.
    assert case["expected_minor"] == 0
    assert case["decision_status"] == "processing"


def test_kinderabrechnung_beim_traeger_wird_uebernommen_und_nennt_den_patienten() -> None:
    headers = _household()
    person_id = _person(headers)
    statement = _upload(headers, person_id, [_statement(
        "01 Ambulante Behandlung TAR2+ 100,00 100,00 100,00 2026", "100,00",
        patient="Kind Beispiel")], "Abrechnung.pdf")
    _extract(headers)
    assert _status(headers, statement) == "confirmed"
    _chain(headers)
    [case] = _cases(headers)
    assert case["patient_name"] == "Kind Beispiel"
    assert case["person_id"] == person_id

    [hint] = _overview(headers)["patient_hints"]
    assert hint["patients"] == ["Kind Beispiel"]
    response = client.post(f"/v1/reimbursements/people/{person_id}/patients",
                           json={"mode": "keep"}, headers=headers)
    assert response.status_code == 200, response.text
    assert _overview(headers)["patient_hints"] == []


def test_kurzer_personenname_der_patient_steht_trotzdem_am_vorgang() -> None:
    # Die Person heisst in der App nur "Ich" - ob eine Abrechnung sie meint,
    # bleibt offen. Der Name aus der Abrechnung steht dann am Vorgang.
    headers = _household()
    person_id = _person(headers, "Ich")
    _upload(headers, person_id, [_statement(
        "01 Ambulante Behandlung TAR2+ 100,00 100,00 100,00 2026", "100,00",
        patient="Kind Beispiel")], "Abrechnung.pdf")
    _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 20,00 20,00 20,00 2026", "20,00",
        patient="Testperson Beispiel", number="26 12 00002")], "Abrechnung-2.pdf")
    _extract(headers)
    _chain(headers)
    cases = _cases(headers)
    assert sorted(case["patient_name"] for case in cases) == [
        "Kind Beispiel", "Testperson Beispiel"]
    assert {case["person_id"] for case in cases} == {person_id}
    [hint] = _overview(headers)["patient_hints"]
    assert hint["patients"] == ["Kind Beispiel", "Testperson Beispiel"]

    # Schon entschiedene Vorgaenge ohne Namen bekommen ihn beim naechsten Lauf.
    _sql("update health_expense_cases set patient_name = null where household_id = %s",
         headers["X-Household-Id"])
    assert _chain(headers)["patients"] == 2
    assert all(case["patient_name"] for case in _cases(headers))
    assert not any(_chain(headers).values())

    # Je Patient eine Person: nicht fuer Namen, die die Person selbst sein koennten.
    response = client.post(f"/v1/reimbursements/people/{person_id}/patients",
                           json={"mode": "split"}, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["created_person_ids"] == []


def test_lauf_ohne_haushaltskontext_schreibt_ereignisse() -> None:
    """Der Worker setzt kein app.household_id - die Ereignisse brauchen es nicht."""
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, PHARMACY)
    _extract(headers)
    _chain(headers)
    [case] = _cases(headers)
    rows = _sql("select household_id::text from health_case_events where case_id = %s",
                case["id"])
    assert rows and {row[0] for row in rows} == {headers["X-Household-Id"]}


def test_doppelt_eingereicht_wird_erkannt_und_zeilen_lassen_sich_abhaken() -> None:
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, PHARMACY)
    second = [line.replace("10000042", "10000043").replace("02.12.2026", "03.12.2026")
              for line in SHEET]
    second = [line if not line.startswith("Dokumente") else "Dokumente: 1" for line in second]
    _upload(headers, person_id, [second, PHARMACY], "Einreichung-2.pdf")
    paid = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "32,18")],
        "Abrechnung.pdf")
    refused = _upload(headers, person_id, [_statement(
        "01 nicht abgerechnete Kosten, siehe Erlaeuterung 32,18", "0,00",
        number="26 12 00002", day="07.12.2026")], "Abrechnung-2.pdf")
    _extract(headers)
    result = _chain(headers)
    # Zwei gleiche Belege: welcher doppelt ist, entscheidet der Mensch.
    assert result["receipt_cases"] == 2
    assert result["decisions"] == 0
    suggestions = {item["document_id"]: item for item in _suggestions(headers)}
    assert set(suggestions) == {paid, refused}
    # Offene Zuordnungen zaehlen im Urteil mit - kein "Alles abgeglichen".
    summary = client.get("/v1/reimbursements/summary?year=2026", headers=headers).json()
    assert summary["suggestion_count"] == 2
    assert summary["review_document_count"] == 0
    first, other = (candidate["case_id"] for candidate in suggestions[paid]["candidates"])
    accepted = client.post("/v1/reimbursements/suggestions/accept", json={"decisions": [
        {"kind": "link", "document_id": paid, "case_id": first},
        {"kind": "link", "document_id": refused, "case_id": other},
    ]}, headers=headers)
    assert accepted.json()["accepted"] == 2, accepted.text

    rows = [item for group in _overview(headers)["submissions"] for item in group["receipts"]]
    assert sorted(item["status"] for item in rows) == ["duplicate", "reimbursed"]
    duplicate = next(item for item in rows if item["status"] == "duplicate")
    assert duplicate["statement_document_id"] == refused

    response = client.put(f"/v1/reimbursements/cases/{duplicate['case_id']}/review",
                          json={"checked": True, "note": "aus Versehen doppelt"},
                          headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["review_note"] == "aus Versehen doppelt"
    row = next(item for group in _overview(headers)["submissions"]
               for item in group["receipts"] if item["case_id"] == duplicate["case_id"])
    assert row["reviewed_at"] is not None
    reopened = client.put(f"/v1/reimbursements/cases/{duplicate['case_id']}/review",
                          json={"checked": False, "note": None}, headers=headers)
    assert reopened.json()["reviewed_at"] is None


def test_anderer_gelesener_betrag_ist_keine_frage_wenn_genaue_treffer_da_sind() -> None:
    headers = _household()
    person_id = _person(headers)
    other = ["Muster-Apotheke Bahnhof", "Rezept vom 29.11.2026", "PZN 01234567 Mittel 18,40",
             "Summe EUR 18,40"]
    sheet = [line if not line.startswith("Dokumente") else "Dokumente: 3" for line in SHEET]
    _upload(headers, person_id, [sheet, PHARMACY, PHARMACY, other], "Einreichung.pdf")
    statement = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "32,18")],
        "Abrechnung.pdf")
    _extract(headers)
    _chain(headers)
    suggestion = next(item for item in _suggestions(headers)
                      if item["document_id"] == statement)
    assert [candidate["billed_minor"] for candidate in suggestion["candidates"]] == [3218, 3218]
    rows = [item for group in _overview(headers)["submissions"] for item in group["receipts"]]
    assert sorted(item["status"] for item in rows) == ["open_match", "open_match", "waiting"]
