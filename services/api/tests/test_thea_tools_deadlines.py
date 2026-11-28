"""Thea-Werkzeug `deadlines` gegen die echte Datenbank.

Der Code sammelt Fristen aus Vertraegen, Policen, Beitragsanpassungen,
Schadenfaellen und Erstattungen, rechnet die Resttage und sortiert nach
Datum. Geprueft werden:

  * jede Art erscheint mit dem Datum ihres Dienstes, sortiert;
  * das Fenster (Standard 60, hoechstens 365 Tage), Erinnerungen auch
    ueberfaellig;
  * eine Police mit berechenbarer Frist ersetzt die Frist ihres Vertrags;
  * angenommene Versicherungsfrist ohne Countdown;
  * Erstattungsfaelle nur fuer Mitglieder mit Gesundheitsfreigabe;
  * Haushaltstrennung und Verweise nur bei kleinen Ergebnissen.

Die Vertragsfristen sind hier von Hand gerechnet (Mindestlaufzeit ab Beginn,
minus Kuendigungsfrist) und nicht ueber contract_service - ein Test, der die
zu pruefende Formel aufruft, prueft nichts.
"""

from collections.abc import Iterator
from datetime import date, timedelta
from typing import Any

import pytest

from app.assistant.tools.deadlines import CLAIM_SILENCE_DAYS
from app.services.reimbursement_chain_service import DECISION_WAIT_DAYS
from tests.test_reimbursement_chain import (
    add_member,
    client,
    headers_for,
    install_identity,
    link,
    make_case,
    make_document,
    make_household,
    make_person,
    new_user,
    remove_identity,
)
from tests.test_thea_tools_reimbursements import paths, rows_of, run_tool

TODAY = date.today()
BASIS = "/v1/insurance"


def _day(offset: int) -> date:
    return TODAY + timedelta(days=offset)


def _post(headers: dict[str, str], path: str, body: dict[str, Any]) -> dict[str, Any]:
    response = client.post(path, json=body, headers=headers)
    assert response.status_code in (200, 201), response.text
    return dict(response.json())


def _fixed_term(deadline_in: int) -> dict[str, Any]:
    """Zwoelf Monate Mindestlaufzeit, 30 Tage Kuendigungsfrist, so begonnen,
    dass die Kuendigung in `deadline_in` Tagen beim Anbieter sein muss: die
    Laufzeit endet am Tag vor dem Jahrestag des Beginns."""
    anniversary = _day(deadline_in + 30 + 1)
    if anniversary.month == 2 and anniversary.day == 29:
        raise AssertionError("Schalttag als Jahrestag - Test mit anderem Abstand anlegen")
    return {
        "starts_on": anniversary.replace(year=anniversary.year - 1).isoformat(),
        "min_term_months": 12,
        "cancellation_period_days": 30,
    }


def _contract(headers: dict[str, str], name: str, **fields: Any) -> dict[str, Any]:
    body: dict[str, Any] = {"name": name, "amount_minor": 999, "frequency": "monthly",
                            "next_due_date": _day(10).isoformat()}
    body.update(fields)
    return _post(headers, "/v1/contracts", body)


@pytest.fixture(scope="module")
def world() -> Iterator[dict[str, Any]]:
    install_identity()
    owner = new_user()
    household = make_household(owner, "Thea Fristen")
    headers = headers_for(owner, household)
    anna = make_person(headers, "Anna Muster")

    cancel = _contract(headers, "Fitnessstudio", **_fixed_term(20))
    far = _contract(headers, "Zeitschrift", **_fixed_term(200))
    ends = _contract(headers, "Leasing", ends_on=_day(10).isoformat())
    linked = _contract(headers, "Hausrat Beitrag", contract_type="insurance",
                       amount_minor=6000, frequency="yearly", **_fixed_term(25))

    main_due = _day(70)
    contents = _post(headers, f"{BASIS}/policies", {
        "line_key": "household_contents", "insurer_name": "Beispiel Hausrat AG",
        "contract_id": linked["id"], "main_due_on": main_due.isoformat(),
        "notice_anchor": "main_due", "notice_period_months": 1,
    })
    _post(headers, f"{BASIS}/policies/{contents['id']}/confirm-main-due",
          {"main_due_on": main_due.isoformat()})
    _post(headers, f"{BASIS}/policies/{contents['id']}/premium-notices", {
        "received_on": _day(-5).isoformat(), "effective_on": _day(30).isoformat(),
        "old_amount_minor": 6000, "new_amount_minor": 7200, "frequency": "yearly",
    })
    assumed = _post(headers, f"{BASIS}/policies", {
        "line_key": "private_liability", "insurer_name": "Beispiel Haftpflicht AG",
        "main_due_on": _day(75).isoformat(), "notice_anchor": "main_due",
        "notice_period_months": 1,
    })
    next_claim = _post(headers, f"{BASIS}/claims", {
        "policy_id": contents["id"], "title": "Fahrraddiebstahl", "status": "reported",
        "occurred_on": _day(-20).isoformat(), "reported_on": _day(-18).isoformat(),
        "next_action": "Polizeibericht senden", "next_action_due": _day(5).isoformat(),
    })
    silent_claim = _post(headers, f"{BASIS}/claims", {
        "policy_id": contents["id"], "title": "Wasserschaden", "status": "reported",
        "occurred_on": _day(-45).isoformat(), "reported_on": _day(-40).isoformat(),
    })

    next_case = make_case(headers, anna, "D-NEXT", 5000, next_action="Unterlagen nachreichen",
                          next_action_due=_day(3).isoformat())
    pay_case = make_case(headers, anna, "D-PAY", 7000, payment_status="unpaid",
                         due_date=_day(7).isoformat())
    wait_case = make_case(headers, anna, "D-WAIT", 9000)
    receipt = make_document(household, anna, "submission_receipt", {
        "document_type": "submission_receipt",
        "submission_date": _day(-45).isoformat(), "items": [],
    })
    link(headers, receipt, wait_case["id"])

    stranger = new_user()
    add_member(household, stranger)
    other_owner = new_user()
    other_household = make_household(other_owner, "Thea Fristen fremd")
    other_contract = _contract(headers_for(other_owner, other_household), "Fremdvertrag",
                               ends_on=_day(10).isoformat())
    try:
        yield {
            "household": household,
            "owner": owner,
            "cancel": cancel,
            "far": far,
            "ends": ends,
            "linked": linked,
            "contents": contents,
            "assumed": assumed,
            "next_claim": next_claim,
            "silent_claim": silent_claim,
            "next_case": next_case,
            "pay_case": pay_case,
            "wait_case": wait_case,
            "stranger": stranger,
            "other_owner": other_owner,
            "other_household": other_household,
            "other_contract": other_contract,
        }
    finally:
        remove_identity()


def _by_kind(rows: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        out.setdefault(row["kind"], []).append(row)
    return out


async def test_every_source_appears_sorted_by_date(world: dict[str, Any]) -> None:
    reply = await run_tool("deadlines", world["household"], world["owner"])
    rows = rows_of(reply)
    assert [row["due_on"] for row in rows] == sorted(row["due_on"] for row in rows)
    kinds = _by_kind(rows)

    (cancel,) = kinds["contract_cancellation"]
    assert cancel["object_id"] == world["cancel"]["id"]
    assert cancel["due_on"] == _day(20).isoformat() and cancel["days_left"] == 20
    (ends,) = kinds["contract_ends"]
    assert ends["object_id"] == world["ends"]["id"] and ends["days_left"] == 10

    insurance = {row["object_id"]: row for row in kinds["insurance_cancellation"]}
    confirmed = insurance[world["contents"]["id"]]
    assert confirmed["certainty"] == "confirmed" and isinstance(confirmed["days_left"], int)
    assumed = insurance[world["assumed"]["id"]]
    assert assumed["certainty"] == "assumed" and assumed["days_left"] is None
    (special,) = kinds["premium_special_termination"]
    assert special["object_id"] == world["contents"]["id"]

    (next_claim,) = kinds["claim_next_action"]
    assert next_claim["object_id"] == world["next_claim"]["id"]
    assert next_claim["days_left"] == 5 and next_claim["detail"] == "Polizeibericht senden"
    (silent,) = kinds["claim_awaiting_response"]
    assert silent["object_id"] == world["silent_claim"]["id"]
    assert silent["due_on"] == _day(-40 + CLAIM_SILENCE_DAYS).isoformat()

    (next_case,) = kinds["reimbursement_next_action"]
    assert next_case["object_id"] == world["next_case"]["id"] and next_case["days_left"] == 3
    (payment,) = kinds["invoice_payment_due"]
    assert payment["object_id"] == world["pay_case"]["id"] and payment["days_left"] == 7
    (waiting,) = kinds["reimbursement_decision_overdue"]
    assert waiting["object_id"] == world["wait_case"]["id"]
    assert waiting["days_left"] == -45 + DECISION_WAIT_DAYS

    assert reply.summary is not None
    assert reply.summary["days"] == 60
    assert reply.summary["overdue_count"] == 2
    assert reply.summary["count"] == len(rows)
    # Mehr als fuenf Zeilen: keine Einzelverweise.
    assert reply.links == ()


async def test_policy_replaces_the_deadline_of_its_contract(world: dict[str, Any]) -> None:
    rows = rows_of(await run_tool("deadlines", world["household"], world["owner"],
                                  {"days": 365}))
    contract_ids = {row["object_id"] for row in rows if row["kind"] == "contract_cancellation"}
    assert world["linked"]["id"] not in contract_ids
    assert world["cancel"]["id"] in contract_ids


async def test_window_bounds_what_is_listed(world: dict[str, Any]) -> None:
    short = rows_of(await run_tool("deadlines", world["household"], world["owner"]))
    assert world["far"]["id"] not in {row["object_id"] for row in short}
    assert "insurance_task" not in {row["kind"] for row in short}

    long = rows_of(await run_tool("deadlines", world["household"], world["owner"],
                                  {"days": 365}))
    far = next(row for row in long if row["object_id"] == world["far"]["id"])
    assert far["days_left"] == 200
    (task,) = [row for row in long if row["kind"] == "insurance_task"]
    assert task["object_id"] == world["assumed"]["id"]
    assert task["due_on"] == _day(75).isoformat()


@pytest.mark.parametrize("days", [0, 366, "viele"])
async def test_invalid_window_is_rejected(world: dict[str, Any], days: Any) -> None:
    reply = await run_tool("deadlines", world["household"], world["owner"], {"days": days})
    assert reply.status == "rejected"
    assert reply.text is not None and "'days'" in reply.text


async def test_member_without_health_grant_gets_no_reimbursement_rows(
    world: dict[str, Any],
) -> None:
    rows = rows_of(await run_tool("deadlines", world["household"], world["stranger"]))
    kinds = {row["kind"] for row in rows}
    assert not kinds & {
        "reimbursement_next_action", "invoice_payment_due", "reimbursement_decision_overdue"
    }
    assert {"contract_cancellation", "insurance_cancellation"} <= kinds
    assert "Anna" not in repr(rows)


async def test_other_household_sees_only_its_own(world: dict[str, Any]) -> None:
    reply = await run_tool("deadlines", world["other_household"], world["other_owner"])
    (row,) = rows_of(reply)
    assert row["object_id"] == world["other_contract"]["id"]
    assert row["kind"] == "contract_ends"
    assert paths(reply) == [f"/fixkosten?contract_id={world['other_contract']['id']}"]

    intruder = await run_tool("deadlines", world["household"], world["other_owner"])
    assert rows_of(intruder) == []


def test_claim_silence_matches_the_nightly_run() -> None:
    from worker.insurance.scan import _CLAIM_SILENCE_DAYS

    assert CLAIM_SILENCE_DAYS == _CLAIM_SILENCE_DAYS
    assert DECISION_WAIT_DAYS == _CLAIM_SILENCE_DAYS
