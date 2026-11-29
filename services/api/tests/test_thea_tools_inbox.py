"""Thea-Werkzeug `review_inbox` gegen die echte Datenbank.

Dieselbe Funktion wie GET /v1/review: die Anzahlen je Abschnitt muessen genau
die der Inbox sein. Dazu die ersten Eintraege mit kurzem Grund, der Verweis
/review, Lesen in read_only_session und die Haushaltstrennung. Am Ende ein
Durchlauf aller neuen Thea-Werkzeuge fuer einen Nutzer ohne jede Daten.
"""

from collections.abc import Iterator
from datetime import date, timedelta
from typing import Any

import psycopg
import pytest

from tests.test_reimbursement_chain import (
    DSN,
    client,
    headers_for,
    install_identity,
    make_account,
    make_household,
    new_user,
    remove_identity,
)
from tests.test_thea_tools_reimbursements import NEW_TOOLS, paths, rows_of, run_tool

TODAY = date.today()


def _transaction(headers: dict[str, str], account: str, amount: int, payee: str) -> str:
    response = client.post(
        "/v1/transactions",
        json={"account_id": account, "booked_date": (TODAY - timedelta(days=3)).isoformat(),
              "amount_minor": amount, "payee_label": payee},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


@pytest.fixture(scope="module")
def world() -> Iterator[dict[str, Any]]:
    """Unkategorisierte Buchungen (zwei davon gleich - eine Dublette im
    Bestand) und ein Vertrag, dessen Zahlung dreimal ausblieb."""
    install_identity()
    owner = new_user()
    household = make_household(owner, "Thea Inbox")
    headers = headers_for(owner, household)
    account = make_account(headers)
    first = _transaction(headers, account, -2599, "Baumarkt")
    second = _transaction(headers, account, -2599, "Baumarkt")
    single = _transaction(headers, account, -1200, "Kiosk")
    contract = client.post(
        "/v1/contracts",
        json={"name": "Altes Abo", "amount_minor": 799, "frequency": "monthly",
              "next_due_date": (TODAY - timedelta(days=5)).isoformat()},
        headers=headers,
    )
    assert contract.status_code == 201, contract.text
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            "update contracts set missed_periods = 3 where id = %s", (contract.json()["id"],)
        )
    inbox = client.get("/v1/review", headers=headers)
    assert inbox.status_code == 200, inbox.text

    other_owner = new_user()
    other_household = make_household(other_owner, "Thea Inbox fremd")
    try:
        yield {
            "household": household,
            "owner": owner,
            "transactions": {first, second, single},
            "contract": str(contract.json()["id"]),
            "inbox": inbox.json(),
            "other_owner": other_owner,
            "other_household": other_household,
        }
    finally:
        remove_identity()


async def test_counts_match_the_inbox(world: dict[str, Any]) -> None:
    reply = await run_tool("review_inbox", world["household"], world["owner"])
    assert reply.summary is not None
    inbox = world["inbox"]
    counts = {item["section"]: item["count"] for item in reply.summary["sections"]}
    assert reply.summary["total_count"] == inbox["total_count"]
    assert counts["unclassified"] == inbox["unclassified_open_count"] == 3
    assert counts["booked_duplicates"] == inbox["booked_duplicate_count"] == 1
    assert counts["contract_ended_checks"] == len(inbox["contract_ended_checks"]) == 1
    assert counts["possible_duplicates"] == len(inbox["possible_duplicates"])
    assert counts["contract_suggestions"] == len(inbox["contract_suggestions"])
    assert sum(counts.values()) == inbox["total_count"]
    assert paths(reply) == ["/review"]


async def test_first_entries_carry_a_short_reason(world: dict[str, Any]) -> None:
    rows = rows_of(await run_tool("review_inbox", world["household"], world["owner"]))
    unclassified = [row for row in rows if row["section"] == "unclassified"]
    assert {row["item_id"] for row in unclassified} == world["transactions"]
    assert {row["reason"] for row in unclassified} == {"ohne Kategorie"}
    assert sorted(row["amount_eur"] for row in unclassified) == [-25.99, -25.99, -12.0]

    (pair,) = [row for row in rows if row["section"] == "booked_duplicates"]
    assert {pair["item_id"], pair["other_id"]} <= world["transactions"]
    (ended,) = [row for row in rows if row["section"] == "contract_ended_checks"]
    assert ended["item_id"] == world["contract"]
    assert ended["amount_eur"] == 7.99 and "3-mal" in ended["reason"]


async def test_other_household_sees_an_empty_inbox(world: dict[str, Any]) -> None:
    own = await run_tool("review_inbox", world["other_household"], world["other_owner"])
    assert own.summary is not None and own.summary["total_count"] == 0
    assert rows_of(own) == []
    intruder = await run_tool("review_inbox", world["household"], world["other_owner"])
    assert intruder.summary is not None and intruder.summary["total_count"] == 0
    assert rows_of(intruder) == []


async def test_every_new_tool_runs_read_only_without_data(world: dict[str, Any]) -> None:
    """Leerer Haushalt: jedes neue Werkzeug antwortet ok (Detailwerkzeuge
    lehnen die fehlende ID ab) - und scheitert nie an READ ONLY."""
    for name in NEW_TOOLS:
        reply = await run_tool(name, world["other_household"], world["other_owner"])
        if name in ("reimbursement_case", "reimbursement_folder_documents", "insurance_policy"):
            assert reply.status == "rejected", name
        else:
            assert reply.status == "ok", f"{name}: {reply.text}"
