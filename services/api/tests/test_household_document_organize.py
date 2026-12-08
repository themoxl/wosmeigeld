"""KI-Ablage ohne KI: Anwenden, Journal, Rueckgaengig, Duplikate, Anfragen.

Die Ablage laeuft im Worker ohne RLS - hier mit einer Sitzung aus
get_session_factory() wie dort. Rueckgaengig, Laeufe und Anfragen gehen ueber
die API unter der RLS des Nutzers. Synthetische PDFs, keine echten Belege.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import date
from typing import Any

from app.core.db import get_session_factory
from app.services import household_document_duplicates as duplicates
from app.services import household_document_organize as organize
from tests.test_household_documents import (  # noqa: F401 - storage_root ist autouse
    Headers,
    _household,
    _pdf,
    _process,
    _sql,
    _upload,
    client,
    storage_root,
)
from tests.test_household_isolation import _invite_member

LETTER = [
    "Stadtwerke Musterstadt GmbH",
    "Ihre Jahresabrechnung Strom fuer den Zeitraum 2025",
    "Datum: 03.02.2026",
    "Kundennummer 4711-0815, Zaehlernummer 99887766",
    "Verbrauch 2.345 kWh, Arbeitspreis 31,20 Cent je kWh",
    "Grundpreis 12,50 Euro im Monat, Abschlag kuenftig 79,00 Euro",
    "Bitte ueberweisen Sie den Nachzahlungsbetrag bis zum 28.02.2026.",
    "Mit freundlichen Gruessen, Ihr Kundenservice der Stadtwerke",
]


def _doc(headers: Headers, lines: list[str], filename: str) -> str:
    response = _upload(headers, _pdf(lines), filename=filename)
    assert response.status_code == 201, response.text
    return str(response.json()["document"]["id"])


def _run_async(coro: Any) -> Any:
    return asyncio.run(coro)


async def _apply(household: str, document_id: str, plan: organize.DocumentPlan) -> tuple[
    str, organize.ApplyResult
]:
    household_id, doc = uuid.UUID(household), uuid.UUID(document_id)
    async with get_session_factory()() as session:
        snapshot = await organize.load_snapshot(session, household_id, doc)
        assert snapshot is not None
        run_id = await organize.begin_run(session, household_id, origin="auto")
        result = await organize.apply_document_plan(
            session, household_id, doc, plan, snapshot, run_id=run_id, model_name="stub"
        )
        await session.commit()
    return str(run_id), result


def _collections(household: str) -> dict[str, tuple[Any, ...]]:
    rows = _sql(
        "select name, id, parent_id, origin, health_person_id from household_document_collections "
        "where household_id = %s",
        household,
    )
    return {str(row[0]): row for row in rows}


def test_apply_files_documents_and_reuses_folders_by_normalized_name() -> None:
    owner = _household()
    household = owner["X-Household-Id"]
    first = _doc(owner, LETTER, "scan_0001.pdf")
    second = _doc(owner, [*LETTER, "Anlage: Preisblatt"], "scan_0002.pdf")
    _process()

    plan = organize.DocumentPlan(
        title="Stadtwerke Musterstadt – Jahresabrechnung Strom (Feb 2026)",
        doc_type="utility_bill",
        document_date=date(2026, 2, 3),
        tags=("Energie", "Strom"),
        folder=organize.FolderChoice(new_names=("Verträge", "Strom")),
    )
    run_id, result = _run_async(_apply(household, first, plan))
    assert result.outcome == "applied" and result.filed
    assert len(result.created_collections) == 2

    row = _sql(
        "select title, title_source, tags, filed_at is not null, document_date, "
        "document_date_source from household_documents where id = %s",
        first,
    )[0]
    assert row[0].startswith("Stadtwerke Musterstadt") and row[1] == "model"
    assert {"Energie", "Strom"} <= set(row[2])
    assert row[3] is True
    assert row[4] == date(2026, 2, 3)
    folders = _collections(household)
    assert folders["Verträge"][3] == "ai" and folders["Strom"][2] == folders["Verträge"][1]
    kinds = [r[0] for r in _sql(
        "select kind from household_document_ai_changes where run_id = %s order by seq", run_id
    )]
    assert kinds.count("collection_created") == 2 and "membership_added" in kinds
    assert "filed" in kinds and "title" in kinds
    # Der Dokumentverlauf traegt das Etikett der Ablage.
    origins = _sql(
        "select facts->>'origin', facts->>'run_id' from household_document_history "
        "where document_id = %s and event = 'document_updated'",
        first,
    )
    assert ("ai", run_id) in origins
    assert _sql(
        "select outcome from household_document_ai_filing where document_id = %s", first
    ) == [("applied",)]

    # Gleicher Pfad in anderer Schreibweise: keine neue Akte.
    plan_two = organize.DocumentPlan(folder=organize.FolderChoice(new_names=("vertraege", "STROM")))
    _, again = _run_async(_apply(household, second, plan_two))
    assert again.created_collections == [] and again.filed
    assert len(_collections(household)) == 2


def test_user_values_are_never_overwritten() -> None:
    owner = _household()
    household = owner["X-Household-Id"]
    document = _doc(owner, LETTER, "Rechnung.pdf")
    _process()
    edited = client.patch(
        f"/v1/documents/{document}",
        json={"title": "Mein Titel", "document_date": "2026-01-01", "doc_type": "invoice"},
        headers=owner,
    )
    assert edited.status_code == 200, edited.text
    collection = client.post(
        "/v1/documents/collections", json={"name": "Meine Akte", "kind": "manual"}, headers=owner
    ).json()
    added = client.put(
        f"/v1/documents/collections/{collection['id']}/documents/{document}", headers=owner
    )
    assert added.status_code in (200, 204), added.text

    plan = organize.DocumentPlan(
        title="KI-Titel",
        doc_type="utility_bill",
        document_date=date(2026, 2, 3),
        folder=organize.FolderChoice(new_names=("Neu",)),
    )
    _, result = _run_async(_apply(household, document, plan))
    row = _sql(
        "select title, title_source, doc_type, document_date from household_documents "
        "where id = %s",
        document,
    )[0]
    assert row == ("Mein Titel", "user", "invoice", date(2026, 1, 1))
    assert not result.filed and result.reason == "filed_by_user"
    assert "Neu" not in _collections(household)


def test_revert_run_with_conflict_and_folder_cleanup() -> None:
    owner = _household()
    household = owner["X-Household-Id"]
    first = _doc(owner, LETTER, "a.pdf")
    second = _doc(owner, [*LETTER, "Zweite Seite"], "b.pdf")
    _process()
    plan = organize.DocumentPlan(
        title="Stadtwerke – Abrechnung", folder=organize.FolderChoice(new_names=("Energie",))
    )
    run_one, _ = _run_async(_apply(household, first, plan))
    run_two, _ = _run_async(_apply(household, second, plan))
    # Der Nutzer aendert danach selbst den Titel des ersten Dokuments.
    client.patch(f"/v1/documents/{first}", json={"title": "Von Hand"}, headers=owner)

    reverted = client.post(f"/v1/documents/ai-filing/runs/{run_one}/revert", headers=owner)
    assert reverted.status_code == 200, reverted.text
    body = reverted.json()
    assert body["conflicts"] == 1 and body["applied"] >= 2
    assert _sql("select title from household_documents where id = %s", first) == [("Von Hand",)]
    # Die Akte enthaelt noch das zweite Dokument und bleibt.
    assert "Energie" in _collections(household)
    assert _sql(
        "select outcome from household_document_ai_filing where document_id = %s", first
    ) == [("reverted",)]
    run = client.get(f"/v1/documents/ai-filing/runs/{run_one}", headers=owner).json()
    assert run["status"] == "partially_reverted"

    # Rueckgaengig des zweiten Dokuments, dann der Rest von Lauf 1: Akte weg.
    doc_revert = client.post(f"/v1/documents/{second}/ai-filing/revert", headers=owner)
    assert doc_revert.status_code == 200, doc_revert.text
    rest = client.post(f"/v1/documents/ai-filing/runs/{run_one}/revert", headers=owner)
    assert rest.status_code == 200, rest.text
    assert "Energie" not in _collections(household)
    assert _sql("select title from household_documents where id = %s", second)[0][0] == "b"
    assert _sql("select filed_at from household_documents where id = %s", second) == [(None,)]
    # Doppeltes Rueckgaengig aendert nichts mehr.
    again = client.post(f"/v1/documents/ai-filing/runs/{run_two}/revert", headers=owner).json()
    assert again == {"applied": 0, "conflicts": 0, "skipped": 0}


def test_identical_files_are_marked_and_not_duplicate_sticks() -> None:
    owner = _household()
    household = owner["X-Household-Id"]
    content = _pdf(LETTER)
    original = _upload(owner, content, filename="original.pdf").json()["document"]["id"]
    copy = _upload(owner, content, filename="kopie.pdf").json()["document"]["id"]
    _process()

    async def check_and_mark() -> duplicates.Verdict | None:
        household_id = uuid.UUID(household)
        async with get_session_factory()() as session:
            verdict = await duplicates.find(session, household_id, uuid.UUID(copy))
            if verdict is not None and verdict.mark:
                run_id = await organize.begin_run(session, household_id, origin="auto")
                await organize.mark_duplicate(
                    session, household_id, uuid.UUID(copy), verdict.original_id, run_id=run_id
                )
                await session.commit()
            return verdict

    verdict = _run_async(check_and_mark())
    assert verdict is not None and verdict.mark and str(verdict.original_id) == original
    assert verdict.signal == "sha256"
    listing = client.get("/v1/documents", headers=owner).json()
    assert copy not in {item["id"] for item in listing["items"]}
    only = client.get("/v1/documents", params={"duplicates": "only"}, headers=owner).json()
    assert [item["id"] for item in only["items"]] == [copy]
    assert only["items"][0]["duplicate_of_title"] == "original"
    summary = client.get("/v1/documents/summary", headers=owner).json()
    assert summary["duplicates"] == 1

    # Ein schlichtes Rueckgaengig ist kein Urteil: die naechste Pruefung markiert wieder.
    undone = client.post(f"/v1/documents/{copy}/ai-filing/revert", headers=owner)
    assert undone.status_code == 200, undone.text
    assert _sql("select duplicate_of_id from household_documents where id = %s", copy) == [(None,)]
    again = _run_async(check_and_mark())
    assert again is not None and again.mark and str(again.original_id) == original

    freed = client.post(f"/v1/documents/{copy}/not-duplicate", headers=owner)
    assert freed.status_code == 200, freed.text
    assert _sql("select duplicate_of_id from household_documents where id = %s", copy) == [(None,)]
    # Das Paar wird nie wieder markiert.
    assert _run_async(check_and_mark()) is None


def test_same_text_in_different_files_is_a_content_duplicate() -> None:
    owner = _household()
    household = owner["X-Household-Id"]
    first = _doc(owner, LETTER, "erste.pdf")
    second = _doc(owner, [line.upper() for line in LETTER], "zweite.pdf")
    _process()
    digests = _sql(
        "select content_digest from household_documents where id in (%s, %s)", first, second
    )
    assert len({row[0] for row in digests}) == 1 and digests[0][0] is not None

    async def find() -> duplicates.Verdict | None:
        async with get_session_factory()() as session:
            return await duplicates.find(session, uuid.UUID(household), uuid.UUID(second))

    verdict = _run_async(find())
    assert verdict is not None and verdict.signal == "content"
    assert str(verdict.original_id) == first


def test_settings_owner_only_cleanup_requests_backlog() -> None:
    owner = _household()
    household = owner["X-Household-Id"]
    editor = _invite_member(client, owner, household, "editor", "filing-editor")
    _doc(owner, LETTER, "a.pdf")
    _doc(owner, [*LETTER, "Nachtrag"], "b.pdf")
    _process()

    settings = client.get("/v1/documents/ai-filing/settings", headers=owner).json()
    assert settings["enabled"] is False and settings["can_change"] is True
    assert settings["pending"] == 0
    denied = client.put(
        "/v1/documents/ai-filing/settings", json={"enabled": True}, headers=editor
    )
    assert denied.status_code == 403, denied.text
    assert client.get("/v1/documents/ai-filing/settings", headers=editor).json()[
        "can_change"
    ] is False

    started = client.post("/v1/documents/ai-filing/cleanup", headers=owner)
    assert started.status_code == 200, started.text
    body = started.json()
    assert body["requested"] == 2 and body["task_id"] and body["run_id"]
    assert _sql(
        "select task_type, status from ai_tasks where id = %s", body["task_id"]
    ) == [("document_filing", "queued")]
    settings = client.get("/v1/documents/ai-filing/settings", headers=owner).json()
    assert settings["enabled"] is True and settings["scope"] == "all"
    assert settings["pending"] == 2 and settings["task_id"] == body["task_id"]
    # Ein zweiter Aufruf fragt nichts doppelt an.
    assert client.post("/v1/documents/ai-filing/cleanup", headers=owner).json()["requested"] == 0
    runs = client.get("/v1/documents/ai-filing/runs", headers=owner).json()["runs"]
    assert runs[0]["id"] == body["run_id"] and runs[0]["counts"] == {"requested": 2}


def test_request_selection_and_move() -> None:
    owner = _household()
    first = _doc(owner, LETTER, "a.pdf")
    second = _doc(owner, [*LETTER, "Nachtrag"], "b.pdf")
    _process()
    invalid = client.post(
        "/v1/documents/ai-filing/requests", json={"inbox": True, "document_ids": [first]},
        headers=owner,
    )
    assert invalid.status_code == 422
    requested = client.post(
        "/v1/documents/ai-filing/requests", json={"document_ids": [first]}, headers=owner
    )
    assert requested.status_code == 200, requested.text
    assert requested.json()["requested"] == 1
    state = client.get(f"/v1/documents/{first}/ai-filing", headers=owner).json()
    assert state["outcome"] == "requested" and state["changes"] == []

    target = client.post(
        "/v1/documents/collections", json={"name": "Ziel", "kind": "manual"}, headers=owner
    ).json()
    moved = client.post(
        "/v1/documents/organize/move",
        json={"document_ids": [first, second, first], "collection_id": target["id"]},
        headers=owner,
    )
    assert moved.status_code == 200, moved.text
    assert moved.json() == {"moved": 2, "unchanged": 0, "skipped": []}
    filed = _sql(
        "select count(*) from household_documents where id in (%s, %s) and filed_at is not null",
        first,
        second,
    )
    assert filed == [(2,)]
    members = _sql(
        "select origin from household_document_collection_members where collection_id = %s",
        target["id"],
    )
    assert sorted(row[0] for row in members) == ["user", "user"]
