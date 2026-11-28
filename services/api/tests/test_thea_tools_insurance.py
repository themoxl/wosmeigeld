"""Thea-Werkzeuge fuer Versicherungen gegen die echte Datenbank.

insurance_policies, insurance_policy und insurance_claims laufen in
read_only_session() unter der RLS des Nutzers. Geprueft werden:

  * dieselben Zahlen und Fristen wie die Versicherungsansicht - ein
    angenommenes Datum ohne Countdown (days_left null);
  * die Detailsicht mit Kuendigungsbedingungen, Beitragsverlauf,
    Sonderkuendigungsfenster (Paragraph 40 VVG), verknuepftem Vertrag und
    Schadenfaellen samt Verweisen;
  * eine gesundheitsnahe Police mit Personenbezug bleibt fuer ein Mitglied
    ohne Gesundheitsfreigabe unsichtbar - auch ueber die Werkzeuge;
  * Haushaltstrennung.
"""

from collections.abc import Iterator
from datetime import date, timedelta
from typing import Any

import pytest

from tests.test_reimbursement_chain import (
    add_member,
    client,
    headers_for,
    install_identity,
    make_household,
    make_person,
    new_user,
    remove_identity,
)
from tests.test_thea_tools_reimbursements import paths, rows_of, run_tool

TODAY = date.today()
BASIS = "/v1/insurance"


def _post(headers: dict[str, str], path: str, body: dict[str, Any]) -> dict[str, Any]:
    response = client.post(path, json=body, headers=headers)
    assert response.status_code in (200, 201), response.text
    return dict(response.json())


@pytest.fixture(scope="module")
def world() -> Iterator[dict[str, Any]]:
    """Hausrat mit Vertrag, bestaetigter Hauptfaelligkeit, Beitragsanpassung
    und Schadenfall; Haftpflicht mit angenommener Hauptfaelligkeit; eine
    Zahnzusatzversicherung fuer Anna (gesundheitsnah). Ein Mitglied ohne
    Gesundheitsfreigabe und ein fremder Haushalt mit eigener Police."""
    install_identity()
    owner = new_user()
    household = make_household(owner, "Thea Versicherungen")
    headers = headers_for(owner, household)
    anna = make_person(headers, "Anna Muster")

    main_due = TODAY + timedelta(days=70)
    contract = _post(headers, "/v1/contracts", {
        "name": "Hausrat Beitrag", "amount_minor": 6000, "frequency": "yearly",
        "next_due_date": main_due.isoformat(), "contract_type": "insurance",
    })
    contents = _post(headers, f"{BASIS}/policies", {
        "line_key": "household_contents", "insurer_name": "Beispiel Hausrat AG",
        "contract_id": contract["id"], "main_due_on": main_due.isoformat(),
        "notice_anchor": "main_due", "notice_period_months": 1,
    })
    _post(headers, f"{BASIS}/policies/{contents['id']}/confirm-main-due",
          {"main_due_on": main_due.isoformat()})
    notice = _post(headers, f"{BASIS}/policies/{contents['id']}/premium-notices", {
        "received_on": (TODAY - timedelta(days=5)).isoformat(),
        "effective_on": (TODAY + timedelta(days=30)).isoformat(),
        "old_amount_minor": 6000, "new_amount_minor": 7200, "frequency": "yearly",
    })
    claim = _post(headers, f"{BASIS}/claims", {
        "policy_id": contents["id"], "title": "Wasserschaden Küche",
        "occurred_on": (TODAY - timedelta(days=30)).isoformat(),
        "reported_on": (TODAY - timedelta(days=25)).isoformat(), "status": "reported",
        "claimed_minor": 150000, "next_action": "Gutachten nachreichen",
        "next_action_due": (TODAY + timedelta(days=5)).isoformat(),
    })
    _post(headers, f"{BASIS}/claims/{claim['id']}/payments", {
        "direction": "inbound", "kind": "advance", "amount_minor": 50000,
        "booked_on": (TODAY - timedelta(days=3)).isoformat(),
    })
    liability = _post(headers, f"{BASIS}/policies", {
        "line_key": "private_liability", "insurer_name": "Beispiel Haftpflicht AG",
        "main_due_on": (TODAY + timedelta(days=200)).isoformat(),
    })
    dental = _post(headers, f"{BASIS}/policies", {
        "line_key": "dental_supplementary", "insurer_name": "Zahnkasse AG",
    })
    _post(headers, f"{BASIS}/policies/{dental['id']}/persons",
          {"insured_person_id": anna, "role": "insured"})

    stranger = new_user()
    add_member(household, stranger)
    other_owner = new_user()
    other_household = make_household(other_owner, "Thea Versicherungen fremd")
    other_policy = _post(headers_for(other_owner, other_household), f"{BASIS}/policies", {
        "line_key": "private_liability", "insurer_name": "Fremd Versicherung AG",
    })
    try:
        yield {
            "household": household,
            "owner": owner,
            "contract": contract,
            "contents": contents,
            "notice": notice,
            "claim": claim,
            "liability": liability,
            "dental": dental,
            "stranger": stranger,
            "other_owner": other_owner,
            "other_household": other_household,
            "other_policy": other_policy,
        }
    finally:
        remove_identity()


async def test_policies_with_figures_tasks_and_deadlines(world: dict[str, Any]) -> None:
    reply = await run_tool("insurance_policies", world["household"], world["owner"])
    assert reply.summary is not None
    assert reply.summary["policy_count"] == 3
    assert reply.summary["yearly_in_fixed_costs_eur"] == 60.0
    assert reply.summary["next_deadline_policy_id"] == world["contents"]["id"]
    tasks = {(task["kind"], task["policy_id"]) for task in reply.summary["tasks"]}
    assert ("unconfirmed_main_due", world["liability"]["id"]) in tasks

    rows = {row["id"]: row for row in rows_of(reply)}
    assert set(rows) == {world[key]["id"] for key in ("contents", "liability", "dental")}
    contents = rows[world["contents"]["id"]]
    assert contents["premium_kind"] == "contract" and contents["premium_eur"] == 60.0
    assert contents["contract_id"] == world["contract"]["id"]
    assert contents["deadline_certainty"] == "confirmed"
    assert isinstance(contents["days_left"], int)
    assert contents["cancel_action_on"] is not None
    liability = rows[world["liability"]["id"]]
    # Angenommenes Datum: Frist ja, Countdown nein.
    assert liability["deadline_certainty"] == "assumed"
    assert liability["days_left"] is None
    assert rows[world["dental"]["id"]]["is_health_scoped"] is True
    assert len(reply.links) == 3

    filtered = rows_of(
        await run_tool("insurance_policies", world["household"], world["owner"],
                       {"search": "Haftpflicht"})
    )
    assert [row["id"] for row in filtered] == [world["liability"]["id"]]


async def test_policy_detail_with_terms_history_notice_and_claims(world: dict[str, Any]) -> None:
    reply = await run_tool(
        "insurance_policy", world["household"], world["owner"], {"id": world["contents"]["id"]}
    )
    assert reply.status == "ok", reply.text
    summary = reply.summary
    assert summary is not None
    assert summary["notice_terms"]["anchor"] == "main_due"
    assert summary["notice_terms"]["notice_period_months"] == 1
    assert summary["contract"]["name"] == "Hausrat Beitrag"
    assert summary["contract"]["amount_eur"] == 60.0
    (notice,) = summary["premium_notices"]
    assert notice["id"] == world["notice"]["id"]
    assert notice["change_percent"] == 20.0
    assert notice["special_termination"]["state"] == "open"
    assert notice["special_termination"]["action_on"] is not None
    (claim,) = summary["claims"]
    assert claim["id"] == world["claim"]["id"] and claim["open_eur"] == 1000.0

    steps = rows_of(reply)
    assert steps and steps[-1]["yearly_eur"] == 60.0
    assert paths(reply) == [
        f"/versicherungen?policy_id={world['contents']['id']}",
        f"/fixkosten?contract_id={world['contract']['id']}",
        f"/versicherungen?claim_id={world['claim']['id']}",
    ]


async def test_claims_list_and_detail(world: dict[str, Any]) -> None:
    household, owner = world["household"], world["owner"]
    listed = await run_tool("insurance_claims", household, owner)
    (row,) = rows_of(listed)
    assert row["id"] == world["claim"]["id"]
    assert row["claimed_eur"] == 1500.0 and row["settled_eur"] == 500.0
    assert row["open_eur"] == 1000.0
    assert row["termination_basis"] == "vvg_92"
    assert row["next_action"] == "Gutachten nachreichen"
    assert paths(listed) == [f"/versicherungen?claim_id={world['claim']['id']}"]

    detail = await run_tool("insurance_claims", household, owner, {"id": world["claim"]["id"]})
    assert detail.summary is not None
    assert detail.summary["special_termination"]["basis"] == "vvg_92"
    assert detail.summary["timeline"]
    (payment,) = rows_of(detail)
    assert payment["amount_eur"] == 500.0 and payment["kind"] == "advance"
    assert paths(detail) == [
        f"/versicherungen?claim_id={world['claim']['id']}",
        f"/versicherungen?policy_id={world['contents']['id']}",
    ]

    by_policy = await run_tool(
        "insurance_claims", household, owner, {"policy_id": world["liability"]["id"]}
    )
    assert rows_of(by_policy) == []


@pytest.mark.parametrize(
    ("name", "args", "expected"),
    [
        ("insurance_policy", {}, "'id' fehlt"),
        ("insurance_policy", {"id": "00000000-0000-0000-0000-000000000001"}, "freigegeben"),
        ("insurance_policies", {"status": "aktiv"}, "'status'"),
        ("insurance_claims", {"id": "00000000-0000-0000-0000-000000000001"}, "gibt es"),
        (
            "insurance_claims",
            {"id": "00000000-0000-0000-0000-000000000001", "status": "paid"},
            "keine weiteren",
        ),
        ("insurance_claims", {"policy_id": "00000000-0000-0000-0000-000000000001"}, "Police"),
    ],
)
async def test_invalid_arguments_are_rejected(
    world: dict[str, Any], name: str, args: dict[str, Any], expected: str
) -> None:
    reply = await run_tool(name, world["household"], world["owner"], args)
    assert reply.status == "rejected"
    assert reply.text is not None and expected in reply.text


async def test_health_scoped_policy_is_hidden_without_grant(world: dict[str, Any]) -> None:
    household, stranger = world["household"], world["stranger"]
    reply = await run_tool("insurance_policies", household, stranger)
    assert reply.summary is not None and reply.summary["policy_count"] == 2
    assert world["dental"]["id"] not in {row["id"] for row in rows_of(reply)}
    assert "Zahnkasse" not in repr(reply)
    detail = await run_tool("insurance_policy", household, stranger,
                            {"id": world["dental"]["id"]})
    assert detail.status == "rejected"
    # Sachpolicen sieht er wie jedes Mitglied.
    contents = await run_tool("insurance_policy", household, stranger,
                              {"id": world["contents"]["id"]})
    assert contents.status == "ok"


async def test_other_household_never_sees_household_a(world: dict[str, Any]) -> None:
    other, other_household = world["other_owner"], world["other_household"]
    own = rows_of(await run_tool("insurance_policies", other_household, other))
    assert [row["id"] for row in own] == [world["other_policy"]["id"]]
    assert rows_of(await run_tool("insurance_claims", other_household, other)) == []
    foreign = await run_tool("insurance_policy", other_household, other,
                             {"id": world["contents"]["id"]})
    assert foreign.status == "rejected"
    claim = await run_tool("insurance_claims", other_household, other,
                           {"id": world["claim"]["id"]})
    assert claim.status == "rejected"

    # Mit dem Haushaltskontext von A, aber ohne Mitgliedschaft: nichts.
    reply = await run_tool("insurance_policies", world["household"], other)
    assert reply.summary is not None and reply.summary["policy_count"] == 0
    assert rows_of(reply) == []
    assert rows_of(await run_tool("insurance_claims", world["household"], other)) == []
