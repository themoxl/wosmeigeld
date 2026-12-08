"""Thea: Dokumente an einer Frage (docs/THEA.md 4.10) gegen die echte Datenbank.

Geprueft wird der ganze Weg: Datei ueber den normalen Upload des
Haushalts-DMS (Eingang, Texterkennung im Worker), Verweis an der Frage,
Pruefung beim Senden (fremdes oder unbekanntes Dokument -> 422), Chip-Daten
im Verlauf, der Hinweis an der Frage im Lauf (Kennung, Titel, Seiten, Stand)
und das begrenzte Warten, solange der Text noch nicht gelesen ist.

Die Ablage liegt je Test in einem temporaeren Verzeichnis. Verarbeitet wird
mit ausgeschalteter KI (nur Textebene), damit kein echter Modellserver
gefragt wird; fuer den Lauf ist die KI wieder an und das Modell eine
Attrappe (tests/assistant_fakes.py).
"""

import asyncio
import uuid
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any
from unittest.mock import patch

import psycopg
import pymupdf as fitz
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.assistant import attachments, prompts
from app.assistant.events import MemoryBus, get_event_bus
from app.assistant.runner import execute_run
from app.assistant.tools import tool_groups
from app.core.config import get_settings
from app.main import app
from tests.assistant_fakes import FakeModelServer, Reply
from tests.conftest import _drain_stub_queue
from tests.test_household_isolation import _auth_headers, _invite_member, _signup

client = TestClient(app)
_DSN = get_settings().database_url.replace("postgresql+psycopg://", "postgresql://")
DRAIN = "app.api.v1.routes.assistant.drain_queue_actor.send"
Headers = dict[str, str]

LETTER = [
    "Stadtwerke Musterstadt GmbH",
    "Preisanpassung Strom",
    "Neuer monatlicher Abschlag ab 01.03.2026: 94,00 EUR",
]


def _pdf(lines: list[str]) -> bytes:
    with fitz.open() as source:
        page = source.new_page()
        for index, line in enumerate(lines):
            page.insert_text((50, 60 + index * 24), line, fontsize=11)
        return bytes(source.tobytes())


def _sql(query: str, params: dict[str, Any] | None = None) -> list[tuple[Any, ...]]:
    with psycopg.connect(_DSN) as conn:
        cursor = conn.execute(query, params or {})
        rows = cursor.fetchall() if cursor.description is not None else []
        conn.commit()
        return rows


@pytest.fixture(autouse=True)
def storage_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Eigene Ablage je Test - lokales Dateisystem, nie die echte Ablage."""
    root = tmp_path / "household-documents"
    settings = get_settings()
    monkeypatch.setattr(settings, "household_documents_local_path", str(root))
    monkeypatch.setattr(settings, "storage_backend", "local")
    return root


@pytest.fixture()
def bus() -> Iterator[MemoryBus]:
    memory = MemoryBus()
    app.dependency_overrides[get_event_bus] = lambda: memory
    try:
        yield memory
    finally:
        app.dependency_overrides.pop(get_event_bus, None)


@pytest.fixture()
async def session_factory() -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    engine = create_async_engine(get_settings().database_url, poolclass=NullPool)
    try:
        yield async_sessionmaker(engine, expire_on_commit=False)
    finally:
        await engine.dispose()


def _household(name: str) -> tuple[str, Headers]:
    token = _signup(f"anhang-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-12")
    household = client.post(
        "/v1/households", json={"name": name}, headers=_auth_headers(token)
    ).json()["id"]
    return household, {**_auth_headers(token), "X-Household-Id": household}


@pytest.fixture(scope="module")
def world() -> dict[str, Any]:
    household, owner = _household("Anhang-Test")
    viewer = _invite_member(client, owner, household, "viewer", "anhang-viewer")
    other, stranger = _household("Anhang-Fremd")
    return {
        "household": household,
        "owner": owner,
        "viewer": viewer,
        "other": other,
        "stranger": stranger,
    }


def _set_ai(household: str, enabled: bool) -> None:
    _sql(
        "update ai_household_settings set is_enabled = %(on)s where household_id = %(h)s",
        {"on": enabled, "h": household},
    )


def _process(household: str) -> None:
    """Liest wartende Dokumente wie der Worker - mit ausgeschalteter KI nur
    die Textebene, kein Modellserver."""
    from worker.actors import process_household_document

    _set_ai(household, False)
    try:
        _drain_stub_queue(process_household_document)
    finally:
        _set_ai(household, True)


def _upload(headers: Headers, lines: list[str], filename: str) -> str:
    response = client.post(
        "/v1/documents",
        files={"file": (filename, _pdf(lines), "application/pdf")},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return str(response.json()["document"]["id"])


def _chat(headers: Headers) -> str:
    response = client.post("/v1/assistant/chats", json={}, headers=headers)
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def _send(headers: Headers, chat_id: str, content: str, document_ids: list[str]) -> Any:
    body = {"content": content, "request_id": uuid.uuid4().hex, "document_ids": document_ids}
    with patch(DRAIN):
        return client.post(f"/v1/assistant/chats/{chat_id}/messages", json=body, headers=headers)


async def _run(
    run_id: str,
    script: list[Reply],
    bus: MemoryBus,
    session_factory: async_sessionmaker[AsyncSession],
    *,
    window: int = 32768,
) -> FakeModelServer:
    server = FakeModelServer(list(script), window=window)
    async with server.client() as http:
        result = await execute_run(
            uuid.UUID(run_id), session_factory=session_factory, bus=bus, client=http
        )
    assert result.status == "done", result
    return server


def _question_text(server: FakeModelServer, call: int = 0) -> str:
    return str(server.bodies[call]["messages"][-1]["content"])


# ---------------------------------------------------------------- Senden


def test_upload_then_attach_keeps_the_file_in_the_document_inbox(
    world: dict[str, Any], bus: MemoryBus
) -> None:
    document_id = _upload(world["owner"], LETTER, "Preisanpassung.pdf")
    chat_id = _chat(world["owner"])
    response = _send(world["owner"], chat_id, "Was ändert sich?", [document_id, document_id])
    assert response.status_code == 201, response.text
    question = response.json()["user_message"]
    # dieselbe ID zweimal ergibt einen Anhang
    assert question["attachments"] == [
        {
            "document_id": document_id,
            "available": True,
            "title": "Preisanpassung",
            "status": "pending",
            "page_count": 1,
        }
    ]
    assert response.json()["assistant_message"]["attachments"] == []
    assert _sql(
        "select document_ids::text[] from assistant_messages where id = %(id)s",
        {"id": question["id"]},
    ) == [([document_id],)]

    detail = client.get(f"/v1/assistant/chats/{chat_id}", headers=world["owner"]).json()
    assert detail["messages"][0]["attachments"][0]["document_id"] == document_id

    # Kein zweiter Ablageort: das Dokument liegt im Eingang des Haushalts-DMS.
    inbox = client.get(
        "/v1/documents", params={"review_state": "inbox"}, headers=world["owner"]
    ).json()
    assert document_id in [item["id"] for item in inbox["items"]]

    # Geloescht: die Frage bleibt, der Anhang heisst "nicht mehr vorhanden".
    assert client.delete(f"/v1/documents/{document_id}", headers=world["owner"]).status_code == 204
    detail = client.get(f"/v1/assistant/chats/{chat_id}", headers=world["owner"]).json()
    assert detail["messages"][0]["attachments"] == [
        {
            "document_id": document_id,
            "available": False,
            "title": None,
            "status": None,
            "page_count": None,
        }
    ]


def test_a_viewer_may_attach_a_household_document(world: dict[str, Any], bus: MemoryBus) -> None:
    document_id = _upload(world["owner"], LETTER, "Brief.pdf")
    chat_id = _chat(world["viewer"])
    response = _send(world["viewer"], chat_id, "Worum geht es?", [document_id])
    assert response.status_code == 201, response.text
    assert response.json()["user_message"]["attachments"][0]["title"] == "Brief"


def test_foreign_unknown_and_too_many_documents_are_rejected(
    world: dict[str, Any], bus: MemoryBus
) -> None:
    foreign = _upload(world["stranger"], LETTER, "Fremd.pdf")
    own = _upload(world["owner"], LETTER, "Eigen.pdf")
    chat_id = _chat(world["owner"])

    for ids in ([foreign], [own, foreign], [str(uuid.uuid4())]):
        response = _send(world["owner"], chat_id, "Was steht drin?", ids)
        assert response.status_code == 422, response.text
        assert response.json()["detail"]["code"] == "assistant_attachment_not_found"

    too_many = _send(world["owner"], chat_id, "Alle?", [str(uuid.uuid4()) for _ in range(6)])
    assert too_many.status_code == 422

    # Leere Frage ohne Anhang bleibt verboten.
    empty = _send(world["owner"], chat_id, "   ", [])
    assert empty.status_code == 422
    assert empty.json()["detail"]["code"] == "assistant_empty_question"

    # Nichts davon hat eine Frage angelegt.
    detail = client.get(f"/v1/assistant/chats/{chat_id}", headers=world["owner"]).json()
    assert detail["messages"] == []


# ---------------------------------------------------------------- Lauf


async def test_the_run_gets_a_note_and_reads_the_document_right_away(
    world: dict[str, Any], bus: MemoryBus, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    document_id = _upload(world["owner"], LETTER, "Abschlag Strom.pdf")
    await asyncio.to_thread(_process, world["household"])
    chat_id = _chat(world["owner"])
    sent = _send(world["owner"], chat_id, "Wie hoch ist der neue Abschlag?", [document_id])
    assert sent.status_code == 201, sent.text
    assert sent.json()["user_message"]["attachments"][0]["status"] == "ready"

    server = await _run(
        sent.json()["run_id"],
        [
            Reply(tool_calls=[("document_read", {"id": document_id})]),
            Reply(content="Der neue Abschlag beträgt 94,00 € ab März."),
        ],
        bus,
        session_factory,
    )
    note = _question_text(server)
    assert note.startswith("Wie hoch ist der neue Abschlag?\n\n[Angehängte Dokumente")
    assert f"- id {document_id} · „Abschlag Strom“ · 1 Seite · Text gelesen" in note
    assert "document_read" in note and "wird noch gelesen" not in note
    # Das Werkzeug liest dieselbe Seite unter der RLS des Nutzers.
    tool_message = next(m for m in server.bodies[1]["messages"] if m["role"] == "tool")
    assert "Stadtwerke Musterstadt" in tool_message["content"]

    log = client.get(f"/v1/assistant/runs/{sent.json()['run_id']}", headers=world["owner"]).json()
    assert log["tools"][0]["tool_name"] == "document_read"
    assert not any(event["kind"].startswith("attachments_") for event in log["events"])
    answer = client.get(f"/v1/assistant/chats/{chat_id}", headers=world["owner"]).json()
    assert answer["messages"][-1]["numbers"]["unverified"] == 0

    # Folgefrage: im Verlauf steht die Kurzform an der ersten Frage.
    follow = _send(world["owner"], chat_id, "Und seit wann?", [])
    second = await _run(follow.json()["run_id"], [Reply(content="Ab März.")], bus, session_factory)
    first_question = next(
        m for m in second.bodies[0]["messages"] if m["role"] == "user"
    )
    assert first_question["content"].endswith(f"[Angehängt: „Abschlag Strom“ (id {document_id})]")
    assert _question_text(second) == "Und seit wann?"


async def test_unread_text_waits_briefly_then_says_so(
    world: dict[str, Any],
    bus: MemoryBus,
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(attachments, "WAIT_SECONDS", 0.3)
    monkeypatch.setattr(attachments, "POLL_SECONDS", 0.05)
    document_id = _upload(world["owner"], LETTER, "Noch offen.pdf")
    chat_id = _chat(world["owner"])
    # Ohne Text: Thea soll das Dokument zusammenfassen; der Chat heisst wie es.
    sent = _send(world["owner"], chat_id, "", [document_id])
    assert sent.status_code == 201, sent.text
    assert sent.json()["user_message"]["content"] == ""

    server = await _run(
        sent.json()["run_id"],
        [Reply(content="Das Dokument wird noch gelesen - frag gleich noch einmal.")],
        bus,
        session_factory,
    )
    note = _question_text(server)
    assert note.startswith("[Angehängte Dokumente")
    assert f"- id {document_id} · „Noch offen“ · Text wird noch gelesen" in note
    assert "sag dem Nutzer offen" in note
    assert "keine Frage dazu geschrieben" in note

    log = client.get(f"/v1/assistant/runs/{sent.json()['run_id']}", headers=world["owner"]).json()
    kinds = [event["kind"] for event in log["events"]]
    assert kinds[:2] == ["attachments_wait", "attachments_pending"]
    wait = log["events"][0]
    assert wait["details"]["documents"] == [document_id]
    assert wait["details"]["limit_seconds"] == pytest.approx(0.3)
    detail = client.get(f"/v1/assistant/chats/{chat_id}", headers=world["owner"]).json()
    assert detail["title"] == "Noch offen"
    await asyncio.to_thread(_process, world["household"])


async def test_text_that_arrives_while_waiting_is_used(
    world: dict[str, Any],
    bus: MemoryBus,
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(attachments, "WAIT_SECONDS", 10.0)
    monkeypatch.setattr(attachments, "POLL_SECONDS", 0.05)
    document_id = _upload(world["owner"], LETTER, "Gleich fertig.pdf")
    chat_id = _chat(world["owner"])
    sent = _send(world["owner"], chat_id, "Was steht drin?", [document_id])
    run_id = sent.json()["run_id"]

    async def finish_reading() -> None:
        # Erst lesen, wenn der Lauf wartet (Einstellungen sind dann geladen).
        for _ in range(200):
            if _sql(
                "select 1 from assistant_run_events where run_id = %(run)s "
                "and payload->>'kind' = 'attachments_wait'",
                {"run": run_id},
            ):
                break
            await asyncio.sleep(0.05)
        await asyncio.to_thread(_process, world["household"])

    reader = asyncio.ensure_future(finish_reading())
    server = await _run(
        sent.json()["run_id"], [Reply(content="Eine Preisanpassung.")], bus, session_factory
    )
    await reader
    assert f"- id {document_id} · „Gleich fertig“ · 1 Seite · Text gelesen" in _question_text(
        server
    )
    log = client.get(f"/v1/assistant/runs/{sent.json()['run_id']}", headers=world["owner"]).json()
    kinds = [event["kind"] for event in log["events"]]
    assert kinds[:2] == ["attachments_wait", "attachments_ready"]


async def test_compact_mode_opens_the_document_tools_for_an_attachment(
    bus: MemoryBus, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    assert attachments.DOCUMENT_GROUP in {group.name for group in tool_groups()}
    household, owner = _household("Anhang-Kompakt")
    document_id = _upload(owner, LETTER, "Kompakt.pdf")
    await asyncio.to_thread(_process, household)
    chat_id = _chat(owner)
    sent = _send(owner, chat_id, "Was steht drin?", [document_id])
    script = [
        Reply(tool_calls=[("document_read", {"id": document_id})]),
        Reply(content="Eine Preisanpassung."),
    ]
    for reply in script:
        # ohne usage bleibt die Messung beim Startwert - 8k ergibt den kompakten Modus
        reply.prompt_tokens = None
    server = await _run(sent.json()["run_id"], script, bus, session_factory, window=8192)
    offered = {tool["function"]["name"] for tool in server.bodies[0]["tools"]}
    assert "document_read" in offered and "open_tools" in offered
    assert "list_accounts" not in offered
    log = client.get(f"/v1/assistant/runs/{sent.json()['run_id']}", headers=owner).json()
    assert log["tool_mode"] == "compact"
    assert log["open_tool_groups"] == ["dokumente"]
    opened = next(event for event in log["events"] if event["kind"] == "tools_opened")
    assert "angehängte Dokumente" in opened["message"]
    assert log["tools"][0]["status"] == "ok"


def test_an_invisible_attachment_is_named_without_title() -> None:
    # Ein Dokument ausserhalb der Freigabe des Verfassers (RLS) erscheint nur
    # mit Kennung als nicht verfuegbar - kein Titel, keine Seiten, kein Warten.
    state = attachments.AttachmentState(document_id="d1", available=False)
    item = state.prompt_item()
    assert item == {"id": "d1", "title": "", "pages": None, "state": "missing"}
    assert not state.waiting
    note = prompts.attachment_note([item], question_empty=True)
    assert "id d1 · nicht mehr verfügbar (gelöscht oder nicht sichtbar)" in note
    history = prompts.attachment_history_note([item])
    assert history == "[Angehängt: nicht mehr verfügbar (id d1)]"
