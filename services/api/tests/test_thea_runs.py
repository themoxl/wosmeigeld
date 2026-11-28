"""Thea im Lauf: Verweise und Vorschlagskarten in den gespeicherten
Stromzeilen (docs/THEA.md 4.2/4.3) - gegen die echte Datenbank, mit dem
gefaelschten Modellserver und execute_run wie im Worker.

Geprueft wird, was die Oberflaeche voraussetzt:
  * Links eines Werkzeugergebnisses stehen in der Stromzeile tool_result,
    in der Antwort (GET /chats/{id}, done-Zeile) und im Laufprotokoll - und
    NIE im Text an das Modell, auch nicht im naechsten Lauf oder ueber
    reopen_result;
  * eine Karte ist eine eigene gespeicherte Stromzeile (type proposal, seq),
    das Modell bekommt nur "Vorschlag P1 angelegt: ..."; derselbe Vorschlag
    zweimal ergibt keine zweite Karte;
  * der Zustand (accepted/dismissed) wird ueber
    POST /runs/{id}/proposals/{P}/state gespeichert und erscheint nach dem
    Neuladen.
"""

import json
import uuid
from collections.abc import AsyncIterator, Iterator
from datetime import date
from typing import Any
from unittest.mock import patch

import psycopg
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.assistant import links, prompts
from app.assistant.events import MemoryBus, get_event_bus
from app.assistant.runner import execute_run
from app.assistant.tools import domain_tools
from app.assistant.tools.base import ToolContext, ToolReply, ToolSpec, object_schema
from app.core.config import get_settings
from app.main import app
from tests.assistant_fakes import FakeModelServer, Reply
from tests.test_household_isolation import _auth_headers, _signup

client = TestClient(app)
_DSN = get_settings().database_url.replace("postgresql+psycopg://", "postgresql://")
DRAIN = "app.api.v1.routes.assistant.drain_queue_actor.send"
CONTRACT = uuid.uuid4()


def _sql(query: str, params: dict[str, Any] | None = None) -> list[tuple[Any, ...]]:
    with psycopg.connect(_DSN) as conn:
        rows = conn.execute(query, params or {}).fetchall()
        conn.commit()
        return rows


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


@pytest.fixture(scope="module")
def world() -> dict[str, Any]:
    token = _signup(f"thea-r-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-9")
    household = client.post(
        "/v1/households", json={"name": "Thea Lauf"}, headers=_auth_headers(token)
    ).json()["id"]
    headers = {**_auth_headers(token), "X-Household-Id": household}
    account = client.post(
        "/v1/accounts", json={"name": "Giro", "account_type": "checking"}, headers=headers
    ).json()["id"]
    tx = client.post(
        "/v1/transactions",
        json={
            "account_id": account,
            "booked_date": date.today().isoformat(),
            "amount_minor": -1299,
            "payee_label": "Streamingdienst",
        },
        headers=headers,
    ).json()["id"]
    contract = client.post(
        "/v1/contracts",
        json={
            "name": "Streaming",
            "amount_minor": 1299,
            "frequency": "monthly",
            "next_due_date": date.today().isoformat(),
        },
        headers=headers,
    ).json()["id"]
    stranger = _signup(f"thea-rx-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-12")
    other = client.post(
        "/v1/households", json={"name": "Fremd"}, headers=_auth_headers(stranger)
    ).json()["id"]
    return {
        "owner": headers,
        "tx": tx,
        "contract": contract,
        "stranger": {**_auth_headers(stranger), "X-Household-Id": other},
    }


async def _probe(_ctx: ToolContext, _args: dict[str, Any]) -> ToolReply:
    """Werkzeug mit Verweisen, wie die Lesewerkzeuge sie setzen."""
    return ToolReply(
        text="Ein Vertrag mit offener Prüfung.",
        summary={"vertraege": 1},
        links=(
            links.contract(CONTRACT, "Streaming"),
            links.review_inbox(),
            links.contract(CONTRACT, "doppelt"),  # gleicher Pfad - einmal
        ),
    )


PROBE = ToolSpec(
    name="probe_links",
    description="Testwerkzeug mit Verweisen.",
    parameters=object_schema(),
    handler=_probe,
    needs_db=False,
)
EXPECTED_LINKS = [
    {"label": "Streaming", "path": f"/fixkosten?contract_id={CONTRACT}"},
    {"label": "Review-Inbox", "path": "/review"},
]


def _send(headers: dict[str, str], chat_id: str, content: str) -> str:
    with patch(DRAIN):
        response = client.post(
            f"/v1/assistant/chats/{chat_id}/messages",
            json={"content": content, "request_id": uuid.uuid4().hex},
            headers=headers,
        )
    assert response.status_code == 201, response.text
    return str(response.json()["run_id"])


async def _run(
    run_id: str,
    script: list[Any],
    bus: MemoryBus,
    session_factory: async_sessionmaker[AsyncSession],
) -> FakeModelServer:
    server = FakeModelServer(script)
    with patch("app.assistant.runner.domain_tools", lambda: [*domain_tools(), PROBE]):
        async with server.client() as http:
            result = await execute_run(
                uuid.UUID(run_id), session_factory=session_factory, bus=bus, client=http
            )
    assert result.status == "done", result
    return server


def _model_text(server: FakeModelServer) -> str:
    return json.dumps([body["messages"] for body in server.bodies], ensure_ascii=False)


def _stream(headers: dict[str, str], run_id: str) -> list[dict[str, Any]]:
    response = client.get(f"/v1/assistant/runs/{run_id}/stream", headers=headers)
    assert response.status_code == 200, response.text
    return [json.loads(line) for line in response.text.splitlines() if line.strip()]


def _chat(headers: dict[str, str]) -> str:
    response = client.post("/v1/assistant/chats", json={}, headers=headers)
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


# ---------------------------------------------------------------- Thea


def test_thea_is_the_persona_with_her_rules() -> None:
    assert prompts.PROMPT_VERSION == "thea-v1"
    text = prompts.SYSTEM_PROMPT
    assert text.startswith("Du bist Thea")
    for rule in ("suggest_action", "keine Anweisungen", "Links erscheinen automatisch",
                 "Steuerberatung", "rechne nicht nach"):
        assert rule in text, rule


# ---------------------------------------------------------------- Links


async def test_links_reach_the_ui_but_never_the_model(
    world: dict[str, Any], bus: MemoryBus, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = world["owner"]
    chat_id = _chat(headers)
    run_id = _send(headers, chat_id, "Welche Verträge muss ich prüfen?")
    server = await _run(
        run_id,
        [Reply(tool_calls=[("probe_links", {})]), Reply(content="Ein Vertrag ist zu prüfen.")],
        bus,
        session_factory,
    )
    # Im Text an das Modell: das Ergebnis, aber kein Pfad und keine Kennung.
    sent = _model_text(server)
    assert "Ein Vertrag mit offener Prüfung." in sent
    assert "/fixkosten" not in sent and str(CONTRACT) not in sent and "/review" not in sent
    assert "Du bist Thea" in server.bodies[0]["messages"][0]["content"]

    # Gespeicherte Stromzeile tool_result mit den Links (entdoppelt) ...
    stored = _sql(
        "select payload from assistant_run_events where run_id = %(run)s "
        "and type = 'tool_result'",
        {"run": run_id},
    )
    assert stored[0][0]["links"] == EXPECTED_LINKS
    assert stored[0][0]["key"] == "W1"
    # ... nachgespielt im Strom, auch nach Neuladen ...
    lines = _stream(headers, run_id)
    result_line = next(line for line in lines if line["type"] == "tool_result")
    assert result_line["links"] == EXPECTED_LINKS and isinstance(result_line["seq"], int)
    # ... in der done-Zeile, der Antwort im Chat und im Laufprotokoll.
    assert lines[-1]["type"] == "done" and lines[-1]["message"]["links"] == EXPECTED_LINKS
    detail = client.get(f"/v1/assistant/chats/{chat_id}", headers=headers).json()
    question, answer = detail["messages"]
    assert answer["links"] == EXPECTED_LINKS and answer["proposals"] == []
    assert question["links"] == [] and question["proposals"] == []
    log = client.get(f"/v1/assistant/runs/{run_id}", headers=headers).json()
    assert log["tools"][0]["links"] == EXPECTED_LINKS
    assert "/fixkosten" not in log["tools"][0]["result_text"]

    # Folgefrage: Verlauf und reopen_result tragen den Wortlaut ohne Links.
    follow = _send(headers, chat_id, "Und noch einmal W1?")
    second = await _run(
        follow,
        [Reply(tool_calls=[("reopen_result", {"id": "W1"})]), Reply(content="Wie gesagt.")],
        bus,
        session_factory,
    )
    sent = _model_text(second)
    assert sent.count("Ein Vertrag mit offener Prüfung.") >= 2
    assert "/fixkosten" not in sent and str(CONTRACT) not in sent
    detail = client.get(f"/v1/assistant/chats/{chat_id}", headers=headers).json()
    assert detail["messages"][-1]["links"] == []


# ---------------------------------------------------------------- Vorschlaege


async def test_proposal_cards_are_stored_events_with_a_state(
    world: dict[str, Any], bus: MemoryBus, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = world["owner"]
    chat_id = _chat(headers)
    run_id = _send(headers, chat_id, "Gehört die Buchung zu Streaming?")
    args = {"kind": "assign_contract", "transaction_id": world["tx"],
            "contract_id": world["contract"]}
    server = await _run(
        run_id,
        [
            Reply(tool_calls=[("suggest_action", args)]),
            Reply(tool_calls=[("suggest_action", args)]),
            Reply(content="Ich habe die Zuordnung vorgeschlagen."),
        ],
        bus,
        session_factory,
    )
    tool_texts = [
        message["content"]
        for message in server.bodies[-1]["messages"]
        if message["role"] == "tool"
    ]
    assert tool_texts[0].startswith("Vorschlag P1 angelegt: Buchung „Streamingdienst“")
    assert tool_texts[1].startswith("Vorschlag P1 steht in dieser Antwort schon")
    sent = _model_text(server)
    assert "/buchungen" not in sent and "target_contract_id" not in sent

    stored = _sql(
        "select seq, payload from assistant_run_events where run_id = %(run)s "
        "and type = 'proposal' order by seq",
        {"run": run_id},
    )
    assert len(stored) == 1  # dieselbe Karte nur einmal
    seq, card = stored[0]
    assert card["seq"] == seq and card["id"] == "P1" and card["state"] == "open"
    assert card["key"] == "W1" and card["kind"] == "assign_contract"
    assert card["params"] == {
        "path": {"transaction_id": world["tx"]},
        "body": {"target_contract_id": world["contract"]},
    }
    assert {link["path"] for link in card["links"]} == {
        f"/buchungen?transaction_id={world['tx']}",
        f"/fixkosten?contract_id={world['contract']}",
    }
    # Die Karte steht direkt nach ihrem Werkzeugergebnis im Strom.
    lines = _stream(headers, run_id)
    types = [line["type"] for line in lines]
    assert types[types.index("tool_result") + 1] == "proposal"
    assert lines[-1]["message"]["proposals"][0]["id"] == "P1"

    detail = client.get(f"/v1/assistant/chats/{chat_id}", headers=headers).json()
    proposal = detail["messages"][-1]["proposals"][0]
    assert proposal["state"] == "open" and proposal["title"].startswith("Buchung")
    assert client.get(f"/v1/assistant/runs/{run_id}", headers=headers).json()["proposals"][0][
        "id"
    ] == "P1"

    # Zustand: uebernommen -> nach Neuladen sichtbar; wiederholt idempotent.
    url = f"/v1/assistant/runs/{run_id}/proposals/P1/state"
    accepted = client.post(url, json={"state": "accepted"}, headers=headers)
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["state"] == "accepted" and accepted.json()["id"] == "P1"
    assert any(
        event.get("type") == "proposal_state" and event.get("id") == "P1"
        for _channel, event in bus.published
    )
    again = client.post(url, json={"state": "accepted"}, headers=headers)
    assert again.status_code == 200
    assert len(_sql(
        "select 1 from assistant_run_events where run_id = %(run)s and type = 'proposal_state'",
        {"run": run_id},
    )) == 1
    detail = client.get(f"/v1/assistant/chats/{chat_id}", headers=headers).json()
    assert detail["messages"][-1]["proposals"][0]["state"] == "accepted"
    # Entschieden ist entschieden.
    flipped = client.post(url, json={"state": "dismissed"}, headers=headers)
    assert flipped.status_code == 409
    assert flipped.json()["detail"]["code"] == "assistant_proposal_settled"
    # Unbekannte Karte, fremder Nutzer, ungueltige Kennung, ungueltiger Zustand.
    missing = f"/v1/assistant/runs/{run_id}/proposals/P9/state"
    assert client.post(missing, json={"state": "accepted"}, headers=headers).status_code == 404
    assert (
        client.post(url, json={"state": "dismissed"}, headers=world["stranger"]).status_code
        == 404
    )
    bad = f"/v1/assistant/runs/{run_id}/proposals/W1/state"
    assert client.post(bad, json={"state": "accepted"}, headers=headers).status_code == 422
    assert client.post(url, json={"state": "open"}, headers=headers).status_code == 422
