"""KI-Ablage im Worker mit Datenbank und Modell-Attrappe.

Echter Gateway, falscher Modellserver (tests/ki_attrappe.py). Synthetische
PDFs, keine echten Belege. Der Worker laeuft wie dort ohne RLS.
"""

from __future__ import annotations

import asyncio
import json
import sys
import uuid
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))

from worker.ai import document_filing  # noqa: E402
from worker.ai.task_processor import drain_household_queue  # noqa: E402

from app.core.db import get_session_factory
from tests import ki_attrappe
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


def _household_with_documents(*variants: list[str], copies: int = 0) -> tuple[Headers, list[str]]:
    """Haushalt ohne KI hochladen und lesen lassen, dann die KI einschalten."""
    owner = _household()
    ids: list[str] = []
    first_bytes: bytes | None = None
    for index, lines in enumerate(variants):
        content = _pdf(lines)
        first_bytes = first_bytes or content
        response = _upload(owner, content, filename=f"scan_{index:04d}.pdf")
        assert response.status_code == 201, response.text
        ids.append(str(response.json()["document"]["id"]))
    for index in range(copies):
        assert first_bytes is not None
        response = _upload(owner, first_bytes, filename=f"kopie_{index}.pdf")
        assert response.status_code == 201, response.text
        ids.append(str(response.json()["document"]["id"]))
    _process()
    enabled = client.put("/v1/ai/settings", json={"is_enabled": True}, headers=owner)
    assert enabled.status_code == 200, enabled.text
    return owner, ids


def _drain(household: str) -> None:
    async def run() -> None:
        async with get_session_factory()() as session:
            await drain_household_queue(session, uuid.UUID(household))

    asyncio.run(run())


def _filing_answer(prompt: str) -> dict[str, Any]:
    data = json.loads(prompt)
    new = {item["pfad"]: item["alias"] for item in data["neu_in_diesem_lauf"]}
    folder: dict[str, Any] = (
        {"alias": new["Energie / Strom"], "parent_alias": None, "new_names": []}
        if "Energie / Strom" in new
        else {"alias": None, "parent_alias": "ROOT", "new_names": ["Energie", "Strom"]}
    )
    return {
        "title": "Stadtwerke Musterstadt – Jahresabrechnung Strom (Feb 2026)",
        "doc_type": "utility_bill",
        "document_date": "2026-02-03",
        "tags": ["Energie"],
        "folder": folder,
        "confidence": "high",
    }


def _task(task_id: str) -> tuple[Any, ...]:
    return _sql(
        "select status, result_summary, error_message from ai_tasks where id = %s", task_id
    )[0]


def _outcomes(ids: list[str]) -> dict[str, str]:
    rows = _sql(
        "select document_id::text, outcome from household_document_ai_filing "
        "where document_id = any(%s::uuid[])",
        ids,
    )
    return {str(row[0]): str(row[1]) for row in rows}


def test_cleanup_files_backlog_creates_path_once_and_skips_duplicates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server = ki_attrappe.install(monkeypatch, ki_attrappe.json_server(_filing_answer))
    owner, ids = _household_with_documents(LETTER, [*LETTER, "Anlage: Preisblatt"], copies=1)
    household = owner["X-Household-Id"]
    original, second, copy = ids

    started = client.post("/v1/documents/ai-filing/cleanup", headers=owner).json()
    assert started["requested"] == 3
    _drain(household)

    status, summary, error = _task(started["task_id"])
    assert status == "completed", error
    assert summary["processed"] == 3 and summary["duplicates"] == 1
    assert summary["applied"] == 2 and summary["folders_created"] == 2
    # Das Duplikat kostet keinen Modellaufruf.
    assert len(server.bodies) == 2
    first, then = (body["messages"] for body in server.bodies)
    # Stabiler Anfang (Prompt-Caching): Systemauftrag und eingefrorener Baum.
    assert first[0] == then[0] and first[1] == then[1]
    assert json.loads(first[1]["content"]) == {"akten": []}
    tail = json.loads(then[-1]["content"])
    assert [item["pfad"] for item in tail["neu_in_diesem_lauf"]] == [
        "Energie", "Energie / Strom"
    ]

    folders = _sql(
        "select c.name, c.origin, c.ai_run_id::text, p.name from household_document_collections c "
        "left join household_document_collections p on p.id = c.parent_id "
        "where c.household_id = %s order by c.name",
        household,
    )
    assert folders == [
        ("Energie", "ai", started["run_id"], None),
        ("Strom", "ai", started["run_id"], "Energie"),
    ]
    members = _sql(
        "select m.document_id::text from household_document_collection_members m "
        "join household_document_collections c on c.id = m.collection_id "
        "where c.household_id = %s and c.name = 'Strom'",
        household,
    )
    assert sorted(row[0] for row in members) == sorted([original, second])
    assert _sql("select duplicate_of_id::text from household_documents where id = %s", copy) == [
        (original,)
    ]
    assert _outcomes(ids) == {original: "applied", second: "applied", copy: "applied"}

    run = client.get(f"/v1/documents/ai-filing/runs/{started['run_id']}", headers=owner).json()
    assert run["status"] == "completed"
    assert run["counts"]["processed"] == 3 and run["counts"]["duplicates"] == 1
    assert run["model_name"] == ki_attrappe.MODEL
    calls = _sql(
        "select stage, status, ai_task_id::text from llm_calls where household_id = %s",
        household,
    )
    assert calls == [("household_document_filing", "success", started["task_id"])] * 2

    # Nichts mehr offen: kein neuer Task.
    assert household not in {str(item) for item in _enqueue()}


def _enqueue() -> list[uuid.UUID]:
    async def run() -> list[uuid.UUID]:
        async with get_session_factory()() as session:
            return await document_filing.enqueue_due(session)

    return asyncio.run(run())


def test_unusable_answers_trip_the_breaker_and_leave_the_rest(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server = ki_attrappe.install(monkeypatch, ki_attrappe.json_server({"unerwartet": 1}))
    owner, ids = _household_with_documents(
        LETTER, [*LETTER, "Nachtrag eins"], [*LETTER, "Nachtrag zwei"]
    )
    started = client.post("/v1/documents/ai-filing/cleanup", headers=owner).json()
    _drain(owner["X-Household-Id"])

    status, summary, error = _task(started["task_id"])
    assert status == "failed" and error.startswith("model_output_unusable")
    assert summary["failed"] == 2 and summary["processed"] == 2
    assert len(server.bodies) == 2
    assert sorted(_outcomes(ids).values()) == ["failed", "failed", "requested"]


def test_unreachable_model_fails_task_keeps_requests_and_backs_off(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ki_attrappe.install(
        monkeypatch, ki_attrappe.json_server(_filing_answer), found=ki_attrappe.offline()
    )
    owner, ids = _household_with_documents(LETTER)
    household = owner["X-Household-Id"]
    started = client.post("/v1/documents/ai-filing/cleanup", headers=owner).json()
    _drain(household)

    status, _summary, error = _task(started["task_id"])
    assert status == "failed" and error.startswith("model_unavailable")
    assert _outcomes(ids) == {ids[0]: "requested"}
    # Direkt danach nicht wieder einreihen, nach der Wartezeit schon.
    assert household not in {str(item) for item in _enqueue()}
    _sql(
        "update ai_tasks set completed_at = completed_at - interval '6 minutes' where id = %s",
        started["task_id"],
    )
    assert household in {str(item) for item in _enqueue()}
    queued = _sql(
        "select count(*) from ai_tasks where household_id = %s and task_type = 'document_filing' "
        "and status = 'queued'",
        household,
    )
    assert queued == [(1,)]


def _run_directly(
    household: str, task_id: str, *, cancelled: bool = False
) -> document_filing.FilingTaskResult:
    async def progress(_current: int, _total: int, _message: str) -> None:
        return None

    async def is_cancelled() -> bool:
        return cancelled

    async def run() -> document_filing.FilingTaskResult:
        async with get_session_factory()() as session:
            return await document_filing.run_document_filing(
                session, uuid.UUID(household), uuid.UUID(task_id), progress, is_cancelled
            )

    return asyncio.run(run())


def test_yields_to_waiting_tasks_and_cancel_waits_for_news(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ki_attrappe.install(monkeypatch, ki_attrappe.json_server(_filing_answer))
    owner, ids = _household_with_documents(LETTER, [*LETTER, "Nachtrag"])
    household = owner["X-Household-Id"]
    started = client.post("/v1/documents/ai-filing/cleanup", headers=owner).json()
    _sql(
        "insert into ai_tasks (household_id, task_type, route_path) "
        "values (%s, 'category_suggestions', '/kategorien')",
        household,
    )

    result = _run_directly(household, started["task_id"])
    assert result.ending == "yielded" and result.processed == 1
    assert sorted(_outcomes(ids).values()) == ["applied", "requested"]

    cancelled = _run_directly(household, started["task_id"], cancelled=True)
    assert cancelled.ending == "cancelled" and cancelled.processed == 0

    # Nach einem Abbruch zaehlen nur neue Anfragen und neue Dokumente.
    _sql(
        "update ai_tasks set status = 'cancelled', completed_at = now() where household_id = %s",
        household,
    )
    assert household not in {str(item) for item in _enqueue()}
    again = client.post(
        "/v1/documents/ai-filing/requests", json={"inbox": True}, headers=owner
    ).json()
    assert again["requested"] >= 1 and again["task_id"]
    _sql("update ai_tasks set status = 'cancelled' where id = %s", again["task_id"])
    _sql(
        "update ai_tasks set completed_at = now() - interval '1 second' where id = %s",
        again["task_id"],
    )
    assert household in {str(item) for item in _enqueue()}


def test_auto_filing_only_for_documents_in_scope(monkeypatch: pytest.MonkeyPatch) -> None:
    server = ki_attrappe.install(monkeypatch, ki_attrappe.json_server(_filing_answer))
    owner, ids = _household_with_documents(LETTER)
    household = owner["X-Household-Id"]
    switched = client.put(
        "/v1/documents/ai-filing/settings", json={"enabled": True}, headers=owner
    )
    assert switched.status_code == 200, switched.text
    # Umfang new: das vorher hochgeladene Dokument bleibt liegen.
    assert household not in {str(item) for item in _enqueue()}

    response = _upload(owner, _pdf([*LETTER, "Neu nach dem Einschalten"]), filename="neu.pdf")
    new_id = str(response.json()["document"]["id"])
    _process()
    assert household in {str(item) for item in _enqueue()}
    _drain(household)
    assert len(server.bodies) == 1
    assert _outcomes([*ids, new_id]) == {new_id: "applied"}
    run = _sql(
        "select origin, status from household_document_ai_runs where household_id = %s",
        household,
    )
    assert run == [("auto", "completed")]


def test_private_folders_never_reach_prompts_of_general_documents(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services import household_document_filing_context as filing_context
    from tests.test_health_dms_bridge import _person

    server = ki_attrappe.install(monkeypatch, ki_attrappe.json_server(_filing_answer))
    owner, ids = _household_with_documents(LETTER)
    household = owner["X-Household-Id"]
    person = _person(owner)
    private = client.post(
        "/v1/documents/collections",
        json={"name": "Sentinel Privatakte", "kind": "manual", "health_person_id": person},
        headers=owner,
    )
    assert private.status_code == 201, private.text
    shared = client.post(
        "/v1/documents/collections", json={"name": "Haushalt", "kind": "manual"}, headers=owner
    )
    assert shared.status_code == 201, shared.text

    client.post("/v1/documents/ai-filing/cleanup", headers=owner)
    _drain(household)
    assert len(server.bodies) == 1
    prompt = json.dumps(server.bodies[0], ensure_ascii=False)
    assert "Sentinel Privatakte" not in prompt and "Haushalt" in prompt
    assert _outcomes(ids) == {ids[0]: "applied"}

    async def trees() -> tuple[set[str], set[str]]:
        async with get_session_factory()() as session:
            general = await filing_context.load_scope_tree(session, uuid.UUID(household), None)
            own = await filing_context.load_scope_tree(
                session, uuid.UUID(household), uuid.UUID(person)
            )
        return {entry.name for entry in general}, {entry.name for entry in own}

    general, own = asyncio.run(trees())
    assert "Sentinel Privatakte" not in general and "Haushalt" in general
    assert {"Sentinel Privatakte", "Haushalt"} <= own
