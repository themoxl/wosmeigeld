"""Thea-Werkzeuge fuer Erstattungen gegen die echte Datenbank.

Jedes Werkzeug laeuft wie in der Schleife in read_only_session() - READ ONLY
als erste Anweisung, dann Rolle und Claims des Nutzers (RLS). Ein gruener
Lauf zeigt deshalb auch, dass keines schreibt.

Pflichtfaelle:
  * Haushaltstrennung - ein fremder Haushalt sieht nichts, auch nicht mit dem
    Haushaltskontext von A.
  * Gesundheitsdaten sind je Person geschuetzt (health_can_access_person):
    ein Mitglied ohne Freigabe sieht die Faelle ueber die Werkzeuge nicht,
    eines mit Freigabe fuer Ben nur Bens Faelle.
  * reimbursement_case nutzt dieselbe Kette wie GET /cases/{id}/chain.

Die Helfer `run_tool` und `rows_of` nutzen auch die anderen
tests/test_thea_tools_*.py.
"""

from collections.abc import Iterator
from datetime import date, timedelta
from typing import Any
from uuid import UUID, uuid4

import psycopg
import pytest

from app.assistant.tools import domain_tools
from app.assistant.tools.base import (
    ToolContext,
    ToolRejected,
    ToolReply,
    read_only_session,
)
from app.core.db import get_session_factory
from tests.test_reimbursement_chain import (
    DSN,
    INVOICE_DATE,
    add_member,
    allocate,
    attach_invoice,
    client,
    decide,
    get_chain,
    grant_health,
    headers_for,
    install_identity,
    link,
    make_account,
    make_case,
    make_document,
    make_household,
    make_person,
    new_user,
    remove_identity,
)

TODAY = date.today()
_TIMEOUT_MS = 60_000

NEW_TOOLS = [
    "reimbursements_overview",
    "reimbursement_cases",
    "reimbursement_case",
    "reimbursement_documents",
    "insurance_policies",
    "insurance_policy",
    "insurance_claims",
    "deadlines",
    "review_inbox",
]


async def run_tool(
    name: str, household_id: str | UUID, user_id: UUID, args: dict[str, Any] | None = None
) -> ToolReply:
    """Ein Werkzeug wie in der Schleife: eigene READ-ONLY-Transaktion, RLS des
    Nutzers; ToolRejected wird zum Ergebnis mit status rejected."""
    spec = next(item for item in domain_tools() if item.name == name)
    assert spec.handler is not None
    household = UUID(str(household_id))
    async with read_only_session(
        get_session_factory(), household_id=household, user_id=user_id, timeout_ms=_TIMEOUT_MS
    ) as session:
        ctx = ToolContext(session=session, household_id=household, user_id=user_id, today=TODAY)
        try:
            return await spec.handler(ctx, args or {})
        except ToolRejected as error:
            return ToolReply(status="rejected", text=str(error))


def rows_of(reply: ToolReply) -> list[dict[str, Any]]:
    assert reply.status == "ok", reply.text
    assert reply.table is not None
    return [dict(zip(reply.table.columns, row, strict=True)) for row in reply.table.rows]


def paths(reply: ToolReply) -> list[str]:
    return [link.path for link in reply.links]


@pytest.fixture(scope="module")
def world() -> Iterator[dict[str, Any]]:
    """Haushalt A: Anna mit einem abgeschlossenen (voll erstattet, mit Belegen
    und Bankeingang) und einem seit 45 Tagen eingereichten Fall; Ben mit einem
    heute eingereichten und einem nicht eingereichten Fall; eine markierte
    Buchung ohne Fall. Dazu ein Mitglied ohne Gesundheitsfreigabe, eines mit
    Freigabe fuer Ben und ein fremder Haushalt mit eigenem Fall."""
    install_identity()
    owner = new_user()
    household = make_household(owner, "Thea Erstattungen")
    headers = headers_for(owner, household)
    anna = make_person(headers, "Anna Muster")
    ben = make_person(headers, "Ben Muster")
    account = make_account(headers)

    full = make_case(headers, anna, "T-FULL", 40000)
    invoice_document = attach_invoice(headers, household, full)
    statement_document = decide(headers, household, full, approved=40000, reference="TS-1")
    full_transaction = allocate(headers, account, full["id"], 40000)

    waiting_old = make_case(headers, anna, "T-OLD", 12000)
    receipt = make_document(household, anna, "submission_receipt", {
        "document_type": "submission_receipt",
        "submission_date": (TODAY - timedelta(days=45)).isoformat(),
        "items": [],
    })
    link(headers, receipt, waiting_old["id"])

    waiting_new = make_case(headers, ben, "T-NEW", 15000, submission_status="submitted",
                            expected_minor=12000, reimbursement_status="expected")
    draft = make_case(headers, ben, "T-DRAFT", 9000, payment_status="unpaid",
                      due_date=(TODAY + timedelta(days=7)).isoformat(),
                      next_action="Rechnung prüfen",
                      next_action_due=(TODAY + timedelta(days=3)).isoformat())

    marked = client.post(
        "/v1/transactions",
        json={"account_id": account, "booked_date": (TODAY - timedelta(days=2)).isoformat(),
              "amount_minor": -5000, "payee_label": "Apotheke"},
        headers=headers,
    )
    assert marked.status_code == 201, marked.text
    mark = client.put(
        f"/v1/reimbursements/marks/{marked.json()['id']}",
        json={"expectation_mode": "fixed", "expectation_minor": 4000},
        headers=headers,
    )
    assert mark.status_code == 200, mark.text

    stranger = new_user()
    add_member(household, stranger)
    ben_reader = new_user()
    add_member(household, ben_reader)
    grant_health(household, ben, ben_reader)

    other_owner = new_user()
    other_household = make_household(other_owner, "Thea Erstattungen fremd")
    other_headers = headers_for(other_owner, other_household)
    other_case = make_case(other_headers, make_person(other_headers, "Olga Fremd"), "F-1", 7000)
    try:
        yield {
            "household": household,
            "owner": owner,
            "anna": anna,
            "ben": ben,
            "full": full,
            "invoice_document": invoice_document,
            "statement_document": statement_document,
            "full_transaction": full_transaction,
            "waiting_old": waiting_old,
            "waiting_new": waiting_new,
            "draft": draft,
            "stranger": stranger,
            "ben_reader": ben_reader,
            "other_owner": other_owner,
            "other_household": other_household,
            "other_case": other_case,
            "chain_full": get_chain(headers, full["id"]),
        }
    finally:
        remove_identity()


def test_new_tools_are_registered_once() -> None:
    names = [spec.name for spec in domain_tools()]
    for name in NEW_TOOLS:
        assert names.count(name) == 1, name
    for spec in domain_tools():
        if spec.name in NEW_TOOLS:
            assert spec.definition()["function"]["parameters"]["type"] == "object"
            # Knapp halten: kleine lokale Modelle haben 8k-16k Kontext.
            assert len(spec.description) <= 420, spec.name


# ---------------------------------------------------------------------------
# Uebersicht
# ---------------------------------------------------------------------------


async def test_overview_counts_open_cases_and_waiting_time(world: dict[str, Any]) -> None:
    reply = await run_tool(
        "reimbursements_overview", world["household"], world["owner"],
        {"year": INVOICE_DATE.year},
    )
    assert reply.status == "ok", reply.text
    summary = reply.summary
    assert summary is not None
    assert summary["open_case_count"] == 3
    assert summary["open_by_status"] == {"waiting": 2, "action_required": 1}
    # offen: 12.000 (T-OLD ohne Bescheid, Erwartung 0 -> 0) + 12.000 (T-NEW)
    assert summary["outstanding_eur"] == 120.0
    assert summary["waiting_for_decision_count"] == 2
    assert summary["waiting_over_threshold_count"] == 1
    oldest = summary["oldest_waiting"]
    assert oldest["case_id"] == world["waiting_old"]["id"]
    assert oldest["submitted_on_basis"] == "submission_receipt"
    assert oldest["waiting_days"] == 45
    assert summary["open_marks"] == {"count": 1, "expected_eur": 40.0, "amount_unknown_count": 0}
    assert summary["year_figures"]["received_eur"] == 400.0
    assert "outstanding_minor" not in summary

    people = {row["person_name"]: row for row in rows_of(reply)}
    assert people["Anna Muster"]["open_case_count"] == 1
    assert people["Ben Muster"]["open_case_count"] == 2
    assert people["Ben Muster"]["person_id"] == world["ben"]
    assert sorted(paths(reply)) == sorted(
        f"/erstattungen?case_id={world[key]['id']}" for key in ("waiting_old", "waiting_new")
    )


# ---------------------------------------------------------------------------
# Faelle
# ---------------------------------------------------------------------------


async def test_cases_filter_and_show_state(world: dict[str, Any]) -> None:
    household, owner = world["household"], world["owner"]

    every = rows_of(await run_tool("reimbursement_cases", household, owner))
    assert len(every) == 4
    full = next(row for row in every if row["id"] == world["full"]["id"])
    assert full["billed_eur"] == 400.0 and full["received_eur"] == 400.0
    assert full["outstanding_eur"] == 0.0
    assert full["payers"] == ["Muster PKV"]
    assert full["overall_status"] == "reconciled"
    assert "billed_minor" not in full and "version" not in full

    old = next(row for row in every if row["id"] == world["waiting_old"]["id"])
    assert old["submitted_on"] == (TODAY - timedelta(days=45)).isoformat()
    assert old["waiting_days"] == 45
    draft = next(row for row in every if row["id"] == world["draft"]["id"])
    assert draft["submitted_on"] is None and draft["waiting_days"] is None
    assert draft["next_action"] == "Rechnung prüfen"

    open_reply = await run_tool("reimbursement_cases", household, owner, {"status": "open"})
    assert {row["id"] for row in rows_of(open_reply)} == {
        world[key]["id"] for key in ("waiting_old", "waiting_new", "draft")
    }
    # Drei Zeilen: jede bekommt einen Verweis.
    assert len(open_reply.links) == 3

    ben = rows_of(
        await run_tool("reimbursement_cases", household, owner, {"person_id": world["ben"]})
    )
    assert {row["person_name"] for row in ben} == {"Ben Muster"} and len(ben) == 2
    searched = rows_of(
        await run_tool("reimbursement_cases", household, owner, {"search": "T-FULL"})
    )
    assert [row["id"] for row in searched] == [world["full"]["id"]]
    other_year = rows_of(await run_tool("reimbursement_cases", household, owner, {"year": 2001}))
    assert other_year == []


async def test_case_detail_carries_the_chain_and_documents(world: dict[str, Any]) -> None:
    reply = await run_tool(
        "reimbursement_case", world["household"], world["owner"], {"id": world["full"]["id"]}
    )
    assert reply.status == "ok", reply.text
    summary = reply.summary
    assert summary is not None
    assert summary["case"]["overall_status"] == "reconciled"

    # Dieselbe Kette wie GET /cases/{id}/chain - nur in Euro und ohne Boxen.
    chain = world["chain_full"]
    (line,) = summary["lines"]
    assert line["outcome"] == chain["lines"][0]["outcome"] == "full"
    assert line["approved_eur"] == chain["lines"][0]["approved_minor"] / 100
    assert line["invoice"]["evidence_page"] == 2
    assert line["invoice"]["document_id"] == world["invoice_document"]
    (decision,) = line["decisions"]
    assert decision["payer_name"] == "Muster PKV"
    assert decision["evidence_page"] == 1 and decision["evidence_approximate"] is False
    assert summary["totals"]["approved_eur"] == chain["totals"]["approved_minor"] / 100
    assert summary["totals"]["received_eur"] == 400.0
    assert summary["totals"]["outstanding_eur"] == 0.0
    assert summary["findings"] == chain["notes"] == []

    documents = {item["id"]: item for item in summary["documents"]}
    assert documents[world["invoice_document"]]["document_type"] == "invoice"
    assert documents[world["statement_document"]]["document_type"] == "benefit_statement"
    assert documents[world["statement_document"]]["document_date"] == (
        TODAY - timedelta(days=20)
    ).isoformat()
    # Kein Volltext, keine Geometrie fuer das Modell.
    rendered = repr(summary)
    assert "structured_data" not in rendered and "'box'" not in rendered

    (bank,) = rows_of(reply)
    assert bank["amount_eur"] == 400.0 and bank["transaction_id"] == world["full_transaction"]

    # Detail: der Fall, seine Belege und die zugeordnete Buchung.
    found = paths(reply)
    assert found[0] == f"/erstattungen?case_id={world['full']['id']}"
    assert set(found[1:3]) == {
        f"/erstattungen?document_id={world[key]}"
        for key in ("invoice_document", "statement_document")
    }
    assert found[3:] == [f"/buchungen?transaction_id={world['full_transaction']}"]


@pytest.mark.parametrize(
    ("name", "args", "expected"),
    [
        ("reimbursement_case", {}, "'id' fehlt"),
        ("reimbursement_case", {"id": "kein-uuid"}, "keine gültige ID"),
        ("reimbursement_case", {"id": "00000000-0000-0000-0000-000000000001"}, "freigegeben"),
        ("reimbursement_cases", {"status": "offen"}, "'status'"),
        ("reimbursement_cases", {"jahr": 2026}, "Unbekannte Argumente: jahr"),
        ("reimbursements_overview", {"year": 1999}, "'year'"),
    ],
)
async def test_invalid_arguments_are_rejected(
    world: dict[str, Any], name: str, args: dict[str, Any], expected: str
) -> None:
    reply = await run_tool(name, world["household"], world["owner"], args)
    assert reply.status == "rejected"
    assert reply.text is not None and expected in reply.text


# ---------------------------------------------------------------------------
# Gesundheitsschutz je Person
# ---------------------------------------------------------------------------


async def test_member_without_health_grant_sees_no_case(world: dict[str, Any]) -> None:
    household, stranger = world["household"], world["stranger"]

    overview = await run_tool("reimbursements_overview", household, stranger)
    assert overview.summary is not None
    assert overview.summary["open_case_count"] == 0
    assert overview.summary["oldest_waiting"] is None
    assert rows_of(overview) == []
    assert overview.links == ()
    # Die Marke liegt am Buchungsstrom unter Haushalts-RLS - sie traegt bewusst
    # keine Person und keinen Fall.
    assert overview.summary["open_marks"]["count"] == 1

    assert rows_of(await run_tool("reimbursement_cases", household, stranger)) == []
    detail = await run_tool("reimbursement_case", household, stranger,
                            {"id": world["full"]["id"]})
    assert detail.status == "rejected"
    assert "Anna" not in repr(detail) and detail.links == ()


async def test_member_with_grant_for_ben_sees_only_ben(world: dict[str, Any]) -> None:
    household, reader = world["household"], world["ben_reader"]
    cases = rows_of(await run_tool("reimbursement_cases", household, reader))
    assert {row["person_name"] for row in cases} == {"Ben Muster"}
    assert len(cases) == 2
    anna = await run_tool("reimbursement_case", household, reader, {"id": world["full"]["id"]})
    assert anna.status == "rejected"
    ben = await run_tool(
        "reimbursement_case", household, reader, {"id": world["waiting_new"]["id"]}
    )
    assert ben.status == "ok" and ben.summary is not None
    assert ben.summary["lines"][0]["outcome"] == "open"


# ---------------------------------------------------------------------------
# Haushaltstrennung
# ---------------------------------------------------------------------------


async def test_other_household_never_sees_household_a(world: dict[str, Any]) -> None:
    other = world["other_owner"]
    own = rows_of(await run_tool("reimbursement_cases", world["other_household"], other))
    assert [row["id"] for row in own] == [world["other_case"]["id"]]
    foreign = await run_tool(
        "reimbursement_case", world["other_household"], other, {"id": world["full"]["id"]}
    )
    assert foreign.status == "rejected"

    # Haushaltskontext zeigt auf A, der Nutzer ist dort kein Mitglied: RLS
    # allein liefert nichts.
    assert rows_of(await run_tool("reimbursement_cases", world["household"], other)) == []
    overview = await run_tool("reimbursements_overview", world["household"], other)
    assert overview.summary is not None and overview.summary["open_case_count"] == 0
    assert overview.summary["open_marks"]["count"] == 0


def _dms_document_for(household: str, person: str, facet_id: str) -> str:
    """DMS-Dokument zur Facette (wie nach dem Umzug), direkt per SQL."""
    document_id = str(uuid4())
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            "insert into household_documents (id, household_id, title, title_source, "
            "original_filename, mime_type, size_bytes, sha256, storage_key, status, "
            "health_person_id, filed_at) values (%s, %s, 'Rechnung Zahnarzt', 'model', "
            "'rechnung.pdf', 'application/pdf', 1234, %s, %s, 'ready', %s, now())",
            (document_id, household, uuid4().hex * 2, f"test/{document_id}", person),
        )
        connection.execute(
            "update reimbursement_documents set household_document_id = %s where id = %s",
            (document_id, facet_id),
        )
    return document_id


def _member(household: str, collection_id: str, document_id: str) -> None:
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(
            "insert into household_document_collection_members "
            "(household_id, collection_id, document_id) values (%s, %s, %s)",
            (household, collection_id, document_id),
        )


def _akte(headers: dict[str, str], name: str, **extra: Any) -> str:
    created = client.post(
        "/v1/documents/collections", json={"name": name, "kind": "manual", **extra},
        headers=headers,
    )
    assert created.status_code == 201, created.text
    return str(created.json()["id"])


async def test_reimbursement_documents_follow_akten_and_health_rls(
    world: dict[str, Any],
) -> None:
    """Belege einer Akte samt Unterakten; private Akten und Gesundheitsbelege
    nur mit Freigabe - auch eine direkt geratene Akten-ID eroeffnet nichts."""
    household, owner = world["household"], world["owner"]
    headers = headers_for(owner, household)
    root = _akte(headers, "Belege")
    anna_akte = _akte(headers, "Anna Zahnarzt", parent_id=root, health_person_id=world["anna"])
    ben_akte = _akte(headers, "Ben", parent_id=root, health_person_id=world["ben"])
    invoice = world["invoice_document"]
    dms = _dms_document_for(household, world["anna"], invoice)
    _member(household, anna_akte, dms)

    tree = await run_tool("reimbursement_documents", household, owner, {"collection_id": root})
    assert [row["id"] for row in rows_of(tree)] == [invoice]
    flat = await run_tool(
        "reimbursement_documents", household, owner,
        {"collection_id": root, "include_subfolders": False},
    )
    assert rows_of(flat) == []
    anna = await run_tool(
        "reimbursement_documents", household, owner, {"collection_id": anna_akte}
    )
    [row] = rows_of(anna)
    assert row["title"] == "Rechnung Zahnarzt" and row["household_document_id"] == dms
    assert row["collection_ids"] == [anna_akte]
    assert paths(anna) == [
        f"/erstattungen?collection_id={anna_akte}",
        f"/erstattungen?document_id={invoice}",
    ]
    assert world["statement_document"] not in repr(anna)

    ben = await run_tool(
        "reimbursement_documents", household, world["ben_reader"], {"collection_id": ben_akte}
    )
    assert rows_of(ben) == []
    general = await run_tool(
        "reimbursement_documents", household, world["stranger"], {"collection_id": root}
    )
    assert rows_of(general) == []
    for reader, scope in (
        (world["stranger"], household),
        (world["ben_reader"], household),
        (world["other_owner"], world["other_household"]),
    ):
        hidden = await run_tool(
            "reimbursement_documents", scope, reader, {"collection_id": anna_akte}
        )
        assert hidden.status == "rejected" and hidden.links == ()
        assert "Anna" not in repr(hidden)
