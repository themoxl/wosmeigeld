"""Automatische Erstattungskette: Einreichung -> Vorgaenge -> Abrechnung -> Konto.

Echte Auslese (Textregeln, ohne KI) und echter Kettenlauf gegen die
Testdatenbank, in einer Sitzung ohne `app.household_id` - so laeuft der Worker.
Synthetische Belege (Musterkasse, Testperson Beispiel), keine echten Daten.
"""

from __future__ import annotations

import asyncio
import json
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
    # Der dritte Nachweis steht an der Zeile: welcher Eingang die Erstattung ist.
    [booking] = receipt["bookings"]
    assert booking["booked_on"] == "2026-12-09"
    assert (booking["amount_minor"], booking["payee"]) == (3218, "Musterkasse")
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
    # Derselbe Beleg zweimal eingereicht: der Reihe nach - die erste Einreichung
    # bekommt die Erstattung, die zweite die Ablehnung. Abhaken bleibt beim Menschen.
    assert result["receipt_cases"] == 2
    assert result["decisions"] == 2
    assert _suggestions(headers) == []
    summary = client.get("/v1/reimbursements/summary?year=2026", headers=headers).json()
    assert summary["suggestion_count"] == 0
    assert summary["review_document_count"] == 0

    groups = {group["reference"]: group["receipts"] for group in
              _overview(headers)["submissions"]}
    [first] = groups["10000042"]
    [duplicate] = groups["10000043"]
    assert first["status"] == "reimbursed"
    assert first["statement_document_id"] == paid
    assert "der Reihe nach" in first["evidence"]
    assert duplicate["status"] == "duplicate"
    assert duplicate["statement_document_id"] == refused
    # Doppelt Eingereichtes zaehlt in keiner Summe, steht aber daneben.
    overview = _overview(headers)
    assert overview["submitted_minor"] == 3218
    assert (overview["duplicate_count"], overview["duplicate_minor"]) == (1, 3218)
    assert overview["own_share_minor"] == 0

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


def test_derselbe_beleg_zweimal_in_einer_einreichung_ist_einmal_abgerechnet() -> None:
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
    assert _chain(headers)["decisions"] == 1
    # Ein anderer, gelesener Betrag (18,40) ist keine Frage wert.
    assert _suggestions(headers) == []
    overview = _overview(headers)
    rows = [item for group in overview["submissions"] for item in group["receipts"]]
    # Zwei Fotos desselben Belegs sind eine Zeile mit beiden Seiten - kein
    # "doppelt eingereicht", keine zweite Wartezeile, einmal in der Summe.
    by_page = {item["page_number"]: item for item in rows}
    assert set(by_page) == {2, 4}
    assert by_page[2]["pages"] == [2, 3]
    assert by_page[2]["status"] == "reimbursed"
    assert by_page[2]["statement_document_id"] == statement
    assert by_page[2]["statement_date"] == "2026-12-06"
    assert by_page[4]["pages"] == [4]
    assert by_page[4]["status"] == "waiting"
    assert len(_cases(headers)) == 2
    assert overview["submitted_minor"] == 3218 + 1840
    assert overview["duplicate_count"] == 0
    # Offen sind der wartende Beleg und die noch nicht gutgeschriebene Erstattung.
    assert overview["pending_minor"] == 1840
    assert overview["in_transit_minor"] == 3218
    assert overview["open_minor"] == 1840 + 3218


def test_neue_lesung_fasst_alte_fotozeilen_zu_einem_beleg_zusammen() -> None:
    headers = _household()
    person_id = _person(headers)
    submission = _upload(headers, person_id, [SHEET, PHARMACY, PHARMACY], "Einreichung.pdf")
    statement = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "32,18")],
        "Abrechnung.pdf")
    _extract(headers)
    # So las die Auslese bis 2.2: je Foto ein Beleg, automatisch bestaetigt.
    [[data]] = _sql("select confirmed_data from document_extractions "
                    "where document_id = %s and confirmed_at is not null", submission)
    photos = json.dumps([{**data["items"][0], "pages": None, "page_number": page,
                          "source_index": page - 2} for page in (2, 3)])
    _sql("update document_extractions set extractor_version = 'health-documents/2.2', "
         "confirmed_data = jsonb_set(confirmed_data, '{items}', %s::jsonb), "
         "structured_data = jsonb_set(structured_data, '{items}', %s::jsonb) "
         "where document_id = %s", photos, photos, submission)
    _chain(headers)
    rows = [item for group in _overview(headers)["submissions"] for item in group["receipts"]]
    assert sorted(item["status"] for item in rows) == ["duplicate", "reimbursed"]

    with patch("app.api.v1.routes.reimbursements.drain_queue_actor.send"):
        response = client.post(f"/v1/reimbursements/documents/{submission}/reprocess",
                               headers=headers)
    assert response.status_code == 200, response.text
    _extract(headers)
    assert _status(headers, submission) == "confirmed"
    _chain(headers)

    [row] = [item for group in _overview(headers)["submissions"]
             for item in group["receipts"]]
    assert (row["pages"], row["status"]) == ([2, 3], "reimbursed")
    assert row["statement_document_id"] == statement
    assert len(_cases(headers)) == 1


LAB = ["Labor Muster GmbH", "Rechnung Nr. L-2026-99", "Rechnungsdatum: 25.11.2026",
       "Laborleistung", "Rechnungsbetrag 12,00 EUR"]


def _regroup(headers: Headers, document_id: str, groups: list[list[int]]) -> Any:
    with patch("app.api.v1.routes.reimbursements.enqueue_reimbursement_reconcile"):
        return client.put(f"/v1/reimbursements/documents/{document_id}/receipt-groups",
                          json={"groups": groups}, headers=headers)


def _rows(headers: Headers) -> list[dict[str, Any]]:
    return [item for group in _overview(headers)["submissions"] for item in group["receipts"]]


def test_fotos_lassen_sich_von_hand_zusammenlegen_und_wieder_trennen() -> None:
    headers = _household()
    person_id = _person(headers)
    submission = _submission(headers, person_id, DOCTOR, LAB)
    statement = _upload(headers, person_id, [_statement(
        "01 Ambulante Behandlung TAR2+ 56,30 56,30 56,30 2026", "56,30")], "Abrechnung.pdf")
    _extract(headers)
    _chain(headers)
    [group] = _overview(headers)["submissions"]
    # Zwei Aussteller, zwei Nummern, zwei Betraege: die Regel trennt.
    assert (group["photo_pages"], group["regroupable"], group["grouped_by_hand"]) == (
        [2, 3], True, False)
    assert sorted(row["pages"][0] for row in group["receipts"]) == [2, 3]

    # Die Laborrechnung gehoert zur Arztrechnung: von Hand ein Beleg.
    response = _regroup(headers, submission, [[2, 3]])
    assert response.status_code == 200, response.text
    assert response.json() == {"receipts": 1}
    _chain(headers)
    [group] = _overview(headers)["submissions"]
    [row] = group["receipts"]
    assert (row["pages"], row["billed_minor"], row["status"]) == ([2, 3], 5630, "reimbursed")
    assert row["statement_document_id"] == statement
    assert row["grouping"] == ["von Hand zugeordnet"]
    assert group["grouped_by_hand"] is True
    assert len(_cases(headers)) == 1

    # Eine neue Lesung ueberschreibt die Handzuordnung nicht.
    with patch("app.api.v1.routes.reimbursements.drain_queue_actor.send"):
        client.post(f"/v1/reimbursements/documents/{submission}/reprocess", headers=headers)
    _extract(headers)
    _chain(headers)
    assert [row["pages"] for row in _rows(headers)] == [[2, 3]]

    # Wieder getrennt: zwei Belege, die Abrechnung findet ihren wieder.
    assert _regroup(headers, submission, [[2], [3]]).status_code == 200
    _chain(headers)
    rows = {row["pages"][0]: row for row in _rows(headers)}
    assert (rows[2]["billed_minor"], rows[2]["status"]) == (5630, "reimbursed")
    assert (rows[3]["billed_minor"], rows[3]["status"]) == (1200, "waiting")
    assert len(_cases(headers)) == 2


def _checks_of(row: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {check["key"]: check for check in row["checks"]}


def _judge(headers: Headers, case_id: str, *reviews: dict[str, Any],
           close_case: bool = False) -> Any:
    return client.put(f"/v1/reimbursements/cases/{case_id}/checks",
                      json={"reviews": list(reviews), "close_case": close_case}, headers=headers)


def test_pruefpunkte_je_zeile_mit_regel_und_urteil() -> None:
    headers = _household()
    household_id = headers["X-Household-Id"]
    person_id = _person(headers)
    _submission(headers, person_id, PHARMACY, DOCTOR)
    _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "22,18",
        deductible="10,00")], "Abrechnung.pdf")
    _upload(headers, person_id, [_statement(
        "01 Ambulante Behandlung TAR2+ 56,30 56,30 50,67 2026", "50,67",
        number="26 12 00002", day="07.12.2026")], "Abrechnung-2.pdf")
    [[account_id]] = _sql("insert into accounts (household_id, name, account_type) "
                          "values (%s, 'Girokonto', 'checking') returning id", household_id)
    _sql("insert into transactions (household_id, account_id, booked_date, amount_minor, "
         "payee_label, purpose_raw) values (%s, %s, %s, 2218, 'Musterkasse', 'Erstattung')",
         household_id, account_id, date(2026, 12, 9))
    _extract(headers)
    _chain(headers)
    rows = {row["billed_minor"]: row for row in _rows(headers)}
    assert [check["key"] for check in rows[3218]["checks"]] == [
        "receipt_statement", "covered", "bank"]

    pharmacy = _checks_of(rows[3218])
    assert pharmacy["receipt_statement"]["status"] == "passed"
    assert pharmacy["receipt_statement"]["detail"] == "Beleg 32,18 € = Abrechnung 32,18 €"
    assert pharmacy["covered"]["status"] == "passed"
    assert pharmacy["covered"]["detail"] == "Voll übernommen, davon 10,00 € Selbstbehalt"
    assert pharmacy["bank"]["status"] == "passed"
    assert pharmacy["bank"]["detail"] == "Eingang 22,18 € am 09.12.2026"

    doctor_row = rows[5630]
    doctor = _checks_of(doctor_row)
    assert doctor["receipt_statement"]["status"] == "passed"
    # Gekuerzt nach Tarif: die Regel meldet die Abweichung, urteilen musst du.
    assert doctor["covered"]["status"] == "deviation"
    assert doctor["covered"]["detail"] == "Gekürzt um 5,63 €"
    assert (doctor["covered"]["expected_minor"], doctor["covered"]["actual_minor"]) == (
        5630, 5067)
    assert doctor["bank"]["status"] == "missing"
    assert all(check["review"] is None for check in doctor_row["checks"])

    case_id = doctor_row["case_id"]
    covered = doctor["covered"]
    finding = {"key": "covered", "verdict": "finding", "note": " ",
               "rule_status": covered["status"], "signature": covered["signature"]}
    assert _judge(headers, case_id, finding).status_code == 422
    ok = {**finding, "verdict": "ok", "note": "Tarif zahlt 90 %"}
    assert _judge(headers, case_id, ok).status_code == 204
    review = _checks_of(next(row for row in _rows(headers) if row["case_id"] == case_id))[
        "covered"]["review"]
    assert (review["verdict"], review["note"], review["lapsed"]) == (
        "ok", "Tarif zahlt 90 %", False)
    # Ein Urteil auf andere Werte verfaellt sichtbar.
    assert _judge(headers, case_id, {**ok, "signature": "cv:alt"}).status_code == 204
    review = _checks_of(next(row for row in _rows(headers) if row["case_id"] == case_id))[
        "covered"]["review"]
    assert review["lapsed"] is True
    # Fall abhaken mit dem Konto-Urteil; ein Urteil zuruecknehmen.
    bank = doctor["bank"]
    response = _judge(headers, case_id, {"key": "bank", "verdict": "ok", "note": None,
                                         "rule_status": bank["status"],
                                         "signature": bank["signature"]}, close_case=True)
    assert response.status_code == 204
    row = next(row for row in _rows(headers) if row["case_id"] == case_id)
    assert row["reviewed_at"] is not None
    assert _judge(headers, case_id, {**ok, "verdict": None}).status_code == 204
    row = next(row for row in _rows(headers) if row["case_id"] == case_id)
    assert _checks_of(row)["covered"]["review"] is None
    assert _checks_of(row)["bank"]["review"]["verdict"] == "ok"
    # Ein beurteilter Vorgang gehoert nicht mehr allein der Kette.
    assert any(case["id"] == case_id for case in _cases(headers))
    [[judged]] = _sql("select count(*) from reimbursement_check_reviews where case_id = %s",
                      case_id)
    assert judged == 1


def test_beleg_ohne_einreichung_hat_keinen_belegnachweis() -> None:
    headers = _household()
    person_id = _person(headers)
    _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 61,40 61,40 61,40 2026", "61,40")],
        "Abrechnung.pdf")
    _extract(headers)
    _chain(headers)
    [row] = _rows(headers)
    checks = _checks_of(row)
    assert checks["receipt_statement"]["status"] == "missing"
    assert checks["covered"]["status"] == "passed"
    assert checks["bank"]["status"] == "missing"


def test_handzuordnung_prueft_die_seiten_und_braucht_die_lesung_je_foto() -> None:
    headers = _household()
    person_id = _person(headers)
    submission = _submission(headers, person_id, DOCTOR, LAB)
    _extract(headers)
    # Jede Seite genau einmal.
    assert _regroup(headers, submission, [[2]]).status_code == 422
    assert _regroup(headers, submission, [[2, 3], [3]]).status_code == 422
    assert _regroup(headers, submission, [[2, 3, 4]]).status_code == 422
    # Vor Auslese 2.3 gelesen: ohne Werte je Foto erst neu auswerten.
    _sql("update document_extractions set field_evidence = field_evidence - '_receipt_photos' "
         "where document_id = %s", submission)
    response = _regroup(headers, submission, [[2, 3]])
    assert response.status_code == 409
    assert response.json()["detail"] == "receipt_photos_unavailable"
    [group] = _overview(headers)["submissions"]
    assert group["regroupable"] is False


def test_summen_gehen_auf_selbstbehalt_und_tarifkuerzung_sind_eigenanteil() -> None:
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, PHARMACY, DOCTOR)
    _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "22,18",
        deductible="10,00")], "Abrechnung.pdf")
    _upload(headers, person_id, [_statement(
        "01 Ambulante Behandlung TAR2+ 56,30 56,30 50,67 2026", "50,67",
        number="26 12 00002", day="07.12.2026")], "Abrechnung-2.pdf")
    _extract(headers)
    assert _chain(headers)["decisions"] == 2

    overview = _overview(headers)
    assert overview["submitted_minor"] == 3218 + 5630
    assert overview["approved_minor"] == 2218 + 5067
    # Eigenanteil: der Selbstbehalt und die Kuerzung nach Tarif.
    assert overview["own_share_minor"] == 1000 + 563
    assert overview["deductible_minor"] == 1000
    assert overview["pending_minor"] == 0
    assert overview["submitted_minor"] == (
        overview["approved_minor"] + overview["own_share_minor"] + overview["pending_minor"])
    assert overview["in_transit_minor"] == overview["open_minor"] == 2218 + 5067


def test_erster_beleg_wartet_nicht_wegen_eines_alten_rechnungsdatums() -> None:
    headers = _household()
    person_id = _person(headers)
    old = [line.replace("28.11.2026", "01.09.2026") for line in PHARMACY]
    _submission(headers, person_id, old)
    statement = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "32,18",
        day="20.12.2026")], "Abrechnung.pdf")
    _extract(headers)
    result = _chain(headers)
    assert result["decisions"] == 1
    assert result["statement_cases"] == 0
    [case] = _cases(headers)
    assert case["invoice_date"] == "2026-09-01"
    [row] = _overview(headers)["submissions"][0]["receipts"]
    assert row["statement_document_id"] == statement
    assert "18 Tage nach dem Eingang" in row["evidence"]


def test_abrechnung_ohne_passenden_betrag_wird_eigener_vorgang() -> None:
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, PHARMACY)
    _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 44,25 44,25 44,25 2026", "44,25")],
        "Abrechnung.pdf")
    _extract(headers)
    result = _chain(headers)
    assert result["statement_cases"] == 1
    assert result["decisions"] == 0
    assert _suggestions(headers) == []
    rows = [item for group in _overview(headers)["submissions"] for item in group["receipts"]]
    assert {item["billed_minor"]: item["status"] for item in rows} == {
        3218: "waiting", 4425: "reimbursed"}


def test_von_hand_verknuepfte_abrechnung_laesst_sich_in_der_matrix_loesen() -> None:
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, PHARMACY)
    _extract(headers)
    _chain(headers)
    statement = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 32,18 32,18 32,18 2026", "32,18")],
        "Abrechnung.pdf")
    _extract(headers)
    [case] = _cases(headers)
    # Auf der Dokumentseite als Ganzes verknuepft (setzt auch den Verweis am Dokument).
    linked = client.post(f"/v1/reimbursements/documents/{statement}/case",
                         json={"case_id": case["id"]}, headers=headers)
    assert linked.status_code < 300, linked.text
    [row] = _overview(headers)["submissions"][0]["receipts"]
    assert row["statement_document_id"] == statement

    with patch("app.api.v1.routes.reimbursements.enqueue_reimbursement_reconcile"):
        response = client.post("/v1/reimbursements/auto/revert", json={
            "document_id": statement, "item_index": row["statement_item_index"]},
            headers=headers)
    assert response.status_code == 204, response.text
    [row] = _overview(headers)["submissions"][0]["receipts"]
    assert row["statement_document_id"] is None
    assert row["status"] == "waiting"
    assert _sql("select case_id from reimbursement_documents where id = %s",
                statement) == [(None,)]
    # Geloest heisst "passt nicht": die Abrechnung wird ein eigener Vorgang.
    assert _chain(headers)["statement_cases"] == 1


def test_bestaetigte_zuordnung_laesst_sich_wieder_loesen() -> None:
    headers = _household()
    person_id = _person(headers)
    _submission(headers, person_id, FADED)
    statement = _upload(headers, person_id, [_statement(
        "01 Arznei- und Verbandmittel TAR1+ 44,25 44,25 44,25 2026", "44,25")],
        "Abrechnung.pdf")
    _extract(headers)
    _chain(headers)
    [case] = _cases(headers)
    with patch("app.api.v1.routes.reimbursements.enqueue_reimbursement_reconcile"):
        accepted = client.post("/v1/reimbursements/suggestions/accept", json={"decisions": [{
            "kind": "link", "document_id": statement, "item_index": -1,
            "case_id": case["id"]}]}, headers=headers)
    assert accepted.json()["accepted"] == 1, accepted.text

    with patch("app.api.v1.routes.reimbursements.enqueue_reimbursement_reconcile") as queued:
        response = client.post("/v1/reimbursements/auto/revert", json={
            "document_id": statement, "item_index": -1}, headers=headers)
    assert response.status_code == 204, response.text
    queued.assert_called_once()
    [case] = _cases(headers)
    assert case["billed_source"] == "unknown"
    assert case["expected_minor"] == 0
    # Geloest heisst "passt nicht": die Abrechnung wird ein eigener Vorgang.
    assert _suggestions(headers) == []
    assert _chain(headers)["statement_cases"] == 1
