"""Thea: Vorschlagskarten start_document_filing und move_documents_to_collection
(docs/THEA.md 4.3) gegen die echte Datenbank.

Die Werkzeuge laufen wie in der Schleife in read_only_session() (RLS des
Nutzers). Geprueft wird: die Karte zaehlt dieselben Dokumente wie der
Endpunkt, nennt nur Namen und Zahlen aus der Datenbank, aendert vor dem
Uebernehmen nichts, ihre params gehen unveraendert an den Endpunkt; private
Akten nehmen nur Belege ihrer Person; Betrachter, ausgeschaltete KI und leere
Auswahlen bekommen keine Karte. Synthetische Dokumente und Personen.
"""

import uuid
from typing import Any

import pytest

from app.assistant.text import parse_pseudo_calls
from app.assistant.tools.base import ToolReply
from tests.test_household_isolation import _invite_member, _signup, _user_id_from_token
from tests.test_thea_tools_documents import _doc, _headers, _run, _sql, client

TOOL_SYNTAX = '<tool_call>{"name": "suggest_action"}</tool_call>'


def _decided(document_id: str, person: str | None = None) -> None:
    """Gesundheitserkennung entschieden (sonst wartet die KI-Ablage)."""
    _sql(
        "update household_documents set health_person_id = %(p)s, health_detection = "
        "jsonb_build_object('v', 1, 'outcome', "
        "case when %(p)s::uuid is null then 'not_health' else 'adopted' end, 'by', 'worker') "
        "where id = %(id)s",
        {"id": document_id, "p": person},
    )


def _akte(headers: dict[str, str], name: str, **extra: Any) -> str:
    created = client.post(
        "/v1/documents/collections", json={"name": name, "kind": "manual", **extra},
        headers=headers,
    )
    assert created.status_code == 201, created.text
    return str(created.json()["id"])


def _member(household: str, collection_id: str, document_id: str) -> None:
    _sql(
        "insert into household_document_collection_members (household_id, collection_id, "
        "document_id) values (%(h)s, %(c)s, %(d)s)",
        {"h": household, "c": collection_id, "d": document_id},
    )


@pytest.fixture(scope="module")
def world() -> dict[str, Any]:
    token = _signup(f"thea-k-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-7")
    household = client.post(
        "/v1/households", json={"name": "Thea KI-Ablage"},
        headers={"Authorization": f"Bearer {token}"},
    ).json()["id"]
    headers = _headers(token, household)
    contracts = _akte(headers, "Verträge")
    power = _akte(headers, f"Strom {TOOL_SYNTAX}", parent_id=contracts)
    smart = client.post(
        "/v1/documents/collections",
        json={"name": "Alles Strom", "kind": "smart", "tag": "Strom"},
        headers=headers,
    )
    assert smart.status_code == 201, smart.text
    person = client.post(
        "/v1/reimbursements/people", json={"display_name": "Testperson Beispiel"},
        headers=headers,
    )
    assert person.status_code == 201, person.text
    person_id = str(person.json()["id"])
    private = _akte(headers, "Zahnarzt", health_person_id=person_id)

    inbox_a = _doc(household, "Scan 1", "other", ["Stadtwerke Musterstadt Abschlag"])
    inbox_b = _doc(household, "Scan 2", "other", ["Versicherung Beispiel Beitrag"])
    in_contracts = _doc(household, "Stromvertrag", "contract", ["Vertrag Strom"])
    in_power = _doc(household, "Strom Abschlag", "invoice", ["Abschlag Strom"])
    duplicate = _doc(household, "Scan 1 Kopie", "other", ["Stadtwerke Musterstadt Abschlag"])
    undecided = _doc(household, "Neu", "other", ["noch keine Erkennung"])
    health = _doc(household, "Rechnung Praxis", "invoice", ["Zahnarztpraxis Rechnung"])
    for document_id in (inbox_a, inbox_b, in_contracts, in_power, duplicate):
        _decided(document_id)
    _decided(health, person_id)
    _sql(
        "update household_documents set duplicate_of_id = %(o)s where id = %(id)s",
        {"o": inbox_a, "id": duplicate},
    )
    _sql(
        "update household_documents set filed_at = now() where id = any(%(ids)s::uuid[])",
        {"ids": [in_contracts, in_power, health]},
    )
    _member(household, contracts, in_contracts)
    _member(household, power, in_power)
    viewer = _invite_member(client, headers, household, "viewer", "thea-k-viewer")

    token_b = _signup(f"thea-kb-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-8")
    household_b = client.post(
        "/v1/households", json={"name": "Thea KI-Ablage B"},
        headers={"Authorization": f"Bearer {token_b}"},
    ).json()["id"]
    headers_b = _headers(token_b, household_b)
    off = client.put("/v1/ai/settings", json={"is_enabled": False}, headers=headers_b)
    assert off.status_code == 200, off.text
    doc_b = _doc(household_b, "Scan B", "other", ["Text B"])
    _decided(doc_b)
    return {
        "household": uuid.UUID(household),
        "household_raw": household,
        "owner": uuid.UUID(_user_id_from_token(token)),
        "viewer": uuid.UUID(_user_id_from_token(viewer["Authorization"].removeprefix("Bearer "))),
        "headers": headers,
        "contracts": contracts,
        "power": power,
        "smart": str(smart.json()["id"]),
        "private": private,
        "person": person_id,
        "inbox_a": inbox_a,
        "inbox_b": inbox_b,
        "in_contracts": in_contracts,
        "in_power": in_power,
        "duplicate": duplicate,
        "undecided": undecided,
        "health": health,
        "household_b": uuid.UUID(household_b),
        "owner_b": uuid.UUID(_user_id_from_token(token_b)),
        "doc_b": doc_b,
    }


async def _suggest(world: dict[str, Any], kind: str, **args: Any) -> ToolReply:
    return await _run("suggest_action", {"kind": kind, **args}, world["household"], world["owner"])


def _card(reply: ToolReply, kind: str) -> Any:
    assert reply.status == "ok" and reply.proposal is not None, reply
    assert reply.proposal.kind == kind
    assert parse_pseudo_calls(reply.proposal.title) == []
    assert parse_pseudo_calls(reply.proposal.explanation) == []
    return reply.proposal


def _filing_rows(world: dict[str, Any]) -> list[tuple[Any, ...]]:
    return _sql(
        "select document_id::text, outcome from household_document_ai_filing "
        "where household_id = %(h)s order by document_id",
        {"h": world["household_raw"]},
    )


# ---------------------------------------------------------------- KI-Ablage


async def test_inbox_card_counts_like_the_endpoint_and_changes_nothing(
    world: dict[str, Any],
) -> None:
    reply = await _suggest(world, "start_document_filing", inbox=True)
    card = _card(reply, "start_document_filing")
    # Eingang: zwei entschiedene Dokumente; das Duplikat und das unentschiedene nicht.
    assert card.title == "KI-Ablage für den Posteingang starten"
    assert "2 Dokumente" in card.explanation and "zurücknehmen" in card.explanation
    assert card.params == {"path": {}, "body": {"inbox": True}}
    assert _filing_rows(world) == []

    accepted = client.post(
        "/v1/documents/ai-filing/requests", json=card.params["body"], headers=world["headers"]
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["requested"] == 2
    assert sorted(_filing_rows(world)) == sorted(
        [(world["inbox_a"], "requested"), (world["inbox_b"], "requested")]
    )


async def test_akte_card_with_and_without_subfolders(world: dict[str, Any]) -> None:
    card = _card(
        await _suggest(world, "start_document_filing", collection_id=world["contracts"]),
        "start_document_filing",
    )
    assert card.title == "KI-Ablage für Akte „Verträge“ samt Unterakten starten"
    assert "2 Dokumente" in card.explanation
    assert card.params["body"] == {"collection_id": world["contracts"], "include_subfolders": True}
    flat = _card(
        await _suggest(
            world, "start_document_filing", collection_id=world["contracts"],
            include_subfolders=False,
        ),
        "start_document_filing",
    )
    assert "1 Dokument " in flat.explanation
    assert flat.params["body"]["include_subfolders"] is False


async def test_health_documents_are_named_on_the_card(world: dict[str, Any]) -> None:
    card = _card(
        await _suggest(
            world, "start_document_filing", document_ids=[world["health"], world["inbox_b"]]
        ),
        "start_document_filing",
    )
    assert card.title == "KI-Ablage für 2 Dokumente starten"
    assert "1 Gesundheitsbeleg;" in card.explanation
    assert card.params["body"] == {"document_ids": [world["health"], world["inbox_b"]]}


async def test_no_filing_card_without_work_ai_or_rights(world: dict[str, Any]) -> None:
    nothing = await _suggest(
        world, "start_document_filing", document_ids=[world["duplicate"], world["undecided"]]
    )
    assert nothing.status == "ok" and nothing.proposal is None
    assert "Keine Karte" in (nothing.text or "")
    for args in (
        {},
        {"inbox": True, "collection_id": world["contracts"]},
        {"inbox": True, "include_subfolders": True},
        {"collection_id": world["smart"], "document_ids": [world["inbox_a"]]},
    ):
        rejected = await _suggest(world, "start_document_filing", **args)
        assert rejected.status == "rejected", args
    viewer = await _run(
        "suggest_action", {"kind": "start_document_filing", "inbox": True},
        world["household"], world["viewer"],
    )
    assert viewer.status == "rejected" and "Leserechte" in (viewer.text or "")
    off = await _run(
        "suggest_action", {"kind": "start_document_filing", "document_ids": [world["doc_b"]]},
        world["household_b"], world["owner_b"],
    )
    assert off.status == "rejected" and "ausgeschaltet" in (off.text or "")
    foreign = await _suggest(world, "start_document_filing", document_ids=[world["doc_b"]])
    assert foreign.status == "rejected"


# ---------------------------------------------------------------- Verschieben


async def test_move_card_moves_exactly_what_it_says(world: dict[str, Any]) -> None:
    card = _card(
        await _suggest(
            world,
            "move_documents_to_collection",
            document_ids=[world["in_contracts"], world["inbox_b"]],
            collection_id=world["power"],
            from_collection_id=world["contracts"],
        ),
        "move_documents_to_collection",
    )
    assert card.title.startswith("2 Dokumente in „Verträge / Strom")
    assert card.title.endswith("“ verschieben")
    assert "nicht mehr in „Verträge“" in card.explanation
    assert card.params == {
        "path": {},
        "body": {
            "document_ids": [world["in_contracts"], world["inbox_b"]],
            "collection_id": world["power"],
            "from_collection_id": world["contracts"],
        },
    }
    moved = client.post(
        "/v1/documents/organize/move", json=card.params["body"], headers=world["headers"]
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["moved"] == 2 and moved.json()["skipped"] == []

    again = await _suggest(
        world,
        "move_documents_to_collection",
        document_ids=[world["in_contracts"], world["inbox_b"]],
        collection_id=world["power"],
        from_collection_id=world["contracts"],
    )
    assert again.proposal is None and (again.text or "").startswith("Schon erledigt")


async def test_private_akte_takes_only_its_persons_documents(world: dict[str, Any]) -> None:
    mixed = _card(
        await _suggest(
            world,
            "move_documents_to_collection",
            document_ids=[world["health"], world["inbox_a"]],
            collection_id=world["private"],
        ),
        "move_documents_to_collection",
    )
    assert mixed.params["body"]["document_ids"] == [world["health"]]
    assert "einer anderen Person" in mixed.explanation
    general_only = await _suggest(
        world,
        "move_documents_to_collection",
        document_ids=[world["inbox_a"]],
        collection_id=world["private"],
    )
    assert general_only.status == "rejected"
    smart = await _suggest(
        world,
        "move_documents_to_collection",
        document_ids=[world["inbox_a"]],
        collection_id=world["smart"],
    )
    assert smart.status == "rejected" and "intelligent" in (smart.text or "")
    single = await _suggest(
        world, "add_document_to_collection",
        document_id=world["inbox_a"], collection_id=world["private"],
    )
    assert single.status == "rejected"


async def test_tree_aware_search_and_collections(world: dict[str, Any]) -> None:
    household, owner = world["household"], world["owner"]
    listed = await _run("document_collections", {}, household, owner)
    assert listed.table is not None
    rows = [dict(zip(listed.table.columns, row, strict=True)) for row in listed.table.rows]
    by_id = {row["id"]: row for row in rows}
    assert by_id[world["power"]]["parent_id"] == world["contracts"]
    assert by_id[world["power"]]["path"].startswith("Verträge / Strom")
    assert by_id[world["private"]]["private_for"] == "Testperson Beispiel"
    assert parse_pseudo_calls(repr(rows)) == []

    found = await _run(
        "documents_search", {"collection_id": world["contracts"]}, household, owner
    )
    assert found.table is not None
    found_rows = [dict(zip(found.table.columns, row, strict=True)) for row in found.table.rows]
    assert world["in_power"] in {row["id"] for row in found_rows}
    power_row = next(row for row in found_rows if row["id"] == world["in_power"])
    assert power_row["akten"][0].startswith("Verträge / Strom")
    flat = await _run(
        "documents_search",
        {"collection_id": world["contracts"], "include_subfolders": False},
        household, owner,
    )
    assert flat.table is not None
    assert world["in_power"] not in repr(flat.table.rows)

    duplicates = await _run("documents_search", {"duplicates": "only"}, household, owner)
    assert duplicates.table is not None
    dup_rows = [
        dict(zip(duplicates.table.columns, row, strict=True)) for row in duplicates.table.rows
    ]
    assert [row["id"] for row in dup_rows] == [world["duplicate"]]
    assert dup_rows[0]["duplicate_of"]["id"] == world["inbox_a"]
    hidden = await _run("documents_search", {}, household, owner)
    assert world["duplicate"] not in repr(hidden.table)
