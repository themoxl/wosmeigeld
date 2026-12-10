"""Thea: Werkzeuggruppen und kompakter Modus (docs/THEA.md 4.8).

Thea muss mit kleinen lokalen Modellen (8k-Fenster) laufen. Passen
Systemauftrag, alle Werkzeugdefinitionen und Feldkatalog nicht neben
Antwortreserve und einer Ergebnisseite ins wirksame Fenster, bietet der Lauf
nur open_tools (plus result_page/reopen_result) an; geoeffnete Gruppen
bleiben bis zum Ende des Laufs - auch nach einer Verdichtung.

Ohne Datenbank: Aufteilung der Gruppen, Entscheidungsregel, Tokenschaetzung
kompakt gegen voll, Verdichtung mit offener Gruppe (echte Schleife, echte
RunTools). Mit Datenbank und gefaelschtem Modellserver: kompakter Lauf bei
8k, voller Lauf bei 32k, open_tools, unbekannte Gruppe, automatisches
Oeffnen, Stillstand, Protokoll der offenen Gruppen.
"""

import json
import time
import uuid
from collections.abc import AsyncIterator, Iterator
from datetime import date
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app import llm
from app.assistant.events import MemoryBus, get_event_bus
from app.assistant.loop import AgentLoop, KeyAllocator
from app.assistant.runner import RunTools, _choose_tool_mode, execute_run, full_tools_fit
from app.assistant.tools import ToolGroup, domain_tools, tool_groups
from app.assistant.tools.base import ToolContext, ToolReply, ToolSpec, object_schema
from app.core.config import get_settings
from app.llm.budget import compute
from app.llm.measurements import start_measurement
from app.llm.window import ReasoningCapability, WindowInfo
from app.main import app
from tests.assistant_fakes import MODEL, FakeModelServer, Reply
from tests.test_household_isolation import _auth_headers, _signup

client = TestClient(app)
DRAIN = "app.api.v1.routes.assistant.drain_queue_actor.send"
SMALL, LARGE = 8192, 32768
BASE = ["open_tools", "result_page", "reopen_result"]
FACTS = {
    "today": "2026-11-28",
    "transactions": {"first_booked_date": "2024-01-02", "last_booked_date": "2026-11-27",
                     "count": 2000},
    "accounts": [{"id": str(uuid.uuid4()), "name": "Girokonto", "balance_eur": 1.0}],
}


def _settings(**overrides: Any) -> llm.LLMSettings:
    values: dict[str, Any] = {
        "is_enabled": True,
        "min_confidence": 0.85,
        "custom_base_url": None,
        "model_name": None,
        "temperature": 1.0,
        "request_timeout_seconds": 30.0,
        "answer_reserve_share": 0.25,
        "result_page_share": 0.1,
        "run_time_limit_minutes": 20,
        "start_chars_per_token": 3.0,
        "start_estimate_error": 0.15,
        "context_line_enabled": True,
    }
    values.update(overrides)
    return llm.LLMSettings(**values)


def _window(size: int) -> WindowInfo:
    return WindowInfo(
        loaded=size,
        cap=None,
        effective=size,
        source="test",
        reasoning_capability=ReasoningCapability(kind="switchable"),
    )


def _run_tools(specs: list[ToolSpec] | None = None, groups: list[ToolGroup] | None = None) -> Any:
    tools = RunTools(
        specs=specs if specs is not None else domain_tools(),
        session_factory=MagicMock(),
        session=MagicMock(),
        run=MagicMock(),
        today=date.today(),
        groups=groups if groups is not None else tool_groups(),
    )
    tools.page_size = lambda: 1_000_000
    return tools


def _names(definitions: list[dict[str, Any]]) -> list[str]:
    return [str(item["function"]["name"]) for item in definitions]


# ---------------------------------------------------------------- Gruppen


def test_groups_partition_the_tool_set() -> None:
    groups = tool_groups()
    grouped = [spec.name for group in groups for spec in group.specs]
    # jedes Werkzeug in genau einer Gruppe
    assert sorted(grouped) == sorted(spec.name for spec in domain_tools())
    assert len(grouped) == len(set(grouped))
    assert [group.name for group in groups] == [
        "auswertung", "finanzen", "vertraege", "erstattungen", "versicherungen", "vorhaben",
        "lebensmittel", "fristen", "dokumente", "hilfe", "vorschlaege",
    ]
    by_name = {spec.name: group.name for group in groups for spec in group.specs}
    assert by_name["query_analytics"] == "auswertung"
    assert [name for name, group in by_name.items() if group == "finanzen"] == [
        "list_accounts", "overview", "cashflow_trend", "fixed_costs_trend", "variable_costs",
        "budget", "budget_year", "categories", "transaction", "insights",
    ]
    assert [name for name, group in by_name.items() if group == "vertraege"] == [
        "contracts", "contract", "contract_summary", "goals", "net_worth", "forecast",
        "reserves",
    ]
    assert {by_name[name] for name in (
        "reimbursements_overview", "reimbursement_cases", "reimbursement_case",
        "reimbursement_documents",
    )} == {"erstattungen"}
    assert {by_name[name] for name in ("insurance_policies", "insurance_policy",
                                       "insurance_claims")} == {"versicherungen"}
    assert {
        by_name[name]
        for name in (
            "projects", "project", "funding_programs", "funding_program_versions", "funding_check"
        )
    } == {"vorhaben"}
    assert {
        by_name[name]
        for name in ("grocery_dishes", "grocery_dish", "grocery_menu_cost", "grocery_week_plan")
    } == {"lebensmittel"}
    assert by_name["deadlines"] == by_name["review_inbox"] == by_name["open_payments"] == "fristen"
    assert [name for name, group in by_name.items() if group == "hilfe"] == [
        "app_guide", "import_status", "processing_status",
    ]
    assert by_name["suggest_action"] == "vorschlaege"
    assert [group.name for group in groups if group.field_catalog] == ["auswertung"]


async def test_open_tools_adds_the_group_and_rejects_unknown_ones() -> None:
    tools = _run_tools()
    tools.compact = True
    assert _names(tools.definitions()) == BASE
    events: list[tuple[str, str, dict[str, Any]]] = []

    async def note(kind: str, message: str, details: dict[str, Any]) -> None:
        events.append((kind, message, details))

    tools.on_event = note
    unknown = await tools.run("W1", "open_tools", {"group": "internet"}, remaining_ms=1000)
    assert unknown.status == "rejected" and "unbekannte Gruppe" in unknown.text
    assert _names(tools.definitions()) == BASE

    opened = await tools.run("W2", "open_tools", {"group": "fristen"}, remaining_ms=1000)
    assert opened.status == "ok" and "deadlines, review_inbox, open_payments" in opened.text
    assert _names(tools.definitions()) == ["deadlines", "review_inbox", "open_payments", *BASE]
    again = await tools.run("W3", "open_tools", {"group": "fristen"}, remaining_ms=1000)
    assert again.status == "ok" and "schon offen" in again.text

    catalog = await tools.run("W4", "open_tools", {"group": "auswertung"}, remaining_ms=1000)
    assert "Feldkatalog von query_analytics" in catalog.text
    assert _names(tools.definitions())[:2] == ["describe_fields", "query_analytics"]
    assert [details["open"] for _kind, _message, details in events] == [
        ["fristen"], ["fristen", "auswertung"],
    ]
    # Passt eine Gruppe nicht mehr neben den offenen, bleibt sie zu.
    tools.fits = lambda definitions: len(definitions) <= len(_names(tools.definitions()))
    refused = await tools.run("W5", "open_tools", {"group": "finanzen"}, remaining_ms=1000)
    assert refused.status == "rejected" and "nicht mehr ins Kontextfenster" in refused.text
    assert "finanzen" not in tools.open_groups
    direct = await tools.run("W6", "goals", {}, remaining_ms=1000)
    assert direct.status == "rejected" and "Gruppe vertraege passt" in direct.text
    assert events[-1][0] == "tools_not_opened"
    # Im vollen Modus gibt es open_tools nicht.
    full = _run_tools()
    assert "open_tools" not in _names(full.definitions())
    assert full.parameters_of("open_tools") is None


# ---------------------------------------------------------------- Entscheidung


def test_full_mode_needs_room_for_reserve_and_one_page() -> None:
    message = [{"role": "system", "content": "x" * 3000}]  # 1.000 Token bei 3,0
    budget = compute(window=2000, messages=message, chars_per_token=3.0, estimate_error=0.0,
                     reserve_share=0.25)
    # 2.000 - 500 Reserve - 200 Seite = 1.300 >= 1.000
    assert full_tools_fit(budget, 0.1) is True
    assert full_tools_fit(budget, 0.3) is False  # 2.000 - 500 - 600 = 900 < 1.000
    with pytest.raises(llm.BudgetInputError):
        full_tools_fit(budget, None)


@pytest.mark.parametrize(("window", "mode"), [(SMALL, "compact"), (LARGE, "full")])
def test_token_estimate_compact_against_full(window: int, mode: str) -> None:
    settings = _settings()
    tools = _run_tools()
    system, (message, details) = _choose_tool_mode(
        tools, FACTS, settings=settings, window=_window(window),
        measurement=start_measurement(settings),
    )
    assert details["mode"] == mode and tools.compact is (mode == "compact")
    assert details["window_tokens"] == window
    if mode == "compact":
        # Kompakt passt mit Reserve und Seite in das 8k-Fenster, voll nicht.
        assert details["full_tokens"] > details["room_tokens"]
        assert details["compact_tokens"] <= details["room_tokens"]
        assert details["compact_tokens"] * 4 < details["full_tokens"]
        assert "Feldkatalog von query_analytics" not in system
        assert "open_tools" in system and "  erstattungen:" in system
        assert "kompakt" in message
    else:
        assert details["full_tokens"] <= details["room_tokens"]
        assert "Feldkatalog von query_analytics" in system
        assert "open_tools" not in system


# ---------------------------------------------------------------- Verdichtung


async def _big(_ctx: ToolContext, args: dict[str, Any]) -> ToolReply:
    return ToolReply(text=f"Zeilen {args.get('n', 1)}: " + "abc " * 2250)


async def _small(_ctx: ToolContext, _args: dict[str, Any]) -> ToolReply:
    return ToolReply(text="klein")


async def test_an_open_group_survives_compaction() -> None:
    big = ToolSpec("big", "Grosses Ergebnis.", object_schema({"n": {"type": "integer"}}),
                   _big, needs_db=False)
    small = ToolSpec("small", "Kleines Ergebnis.", object_schema(), _small, needs_db=False)
    tools = _run_tools([big, small], [ToolGroup("daten", "Testdaten", (big, small))])
    tools.compact = True
    server = FakeModelServer(
        [
            Reply(tool_calls=[("open_tools", {"group": "daten"})], prompt_tokens=None),
            Reply(tool_calls=[("big", {"n": 1})], prompt_tokens=None),
            Reply(tool_calls=[("big", {"n": 2})], prompt_tokens=None),
            Reply(content="Fertig.", prompt_tokens=None),
        ],
        window=SMALL,
    )
    messages: list[dict[str, Any]] = [
        {"role": "system", "content": "Test."},
        {"role": "user", "content": "Zeig die Daten."},
    ]
    recorder = MagicMock()
    for name in ("call_started", "call_finished", "round_message", "tool_started",
                 "tool_finished", "event", "meter", "live"):
        setattr(recorder, name, _noop)
    agent = AgentLoop(
        run_id="run-1",
        target=llm.Target(base_url="http://lm.test:1234/v1", model=MODEL, window=_window(SMALL)),
        settings=_settings(context_line_enabled=False),
        scope=None,
        recorder=recorder,
        tools=tools,
        cancel=llm.CancelToken(),
        transcript=messages,
        question=messages[-1],
        keys=KeyAllocator(0),
        deadline=time.monotonic() + 600,
        runtime_seconds=600,
        client=server.client(),
        measurement=None,
    )
    outcome = await agent.run()
    assert outcome.content == "Fertig."
    last = server.bodies[-1]
    assert _names(last["tools"]) == ["big", "small", *BASE]
    assert "[Verdichtet · Ergebnis W" in json.dumps(last["messages"], ensure_ascii=False)


async def _noop(*_args: Any, **_kwargs: Any) -> None:
    return None


# ---------------------------------------------------------------- Lauf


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


@pytest.fixture()
def owner() -> dict[str, str]:
    """Eigener Haushalt je Test: die Messung des Modells (Zeichen je Token)
    bleibt beim Startwert - die Antworten melden keine usage."""
    token = _signup(f"thea-g-{uuid.uuid4().hex}@finanzplaner.test", "correct-horse-battery-5")
    household = client.post(
        "/v1/households", json={"name": "Thea Gruppen"}, headers=_auth_headers(token)
    ).json()["id"]
    headers = {**_auth_headers(token), "X-Household-Id": household}
    client.post(
        "/v1/accounts", json={"name": "Giro", "account_type": "checking"}, headers=headers
    )
    return headers


async def _ask(
    headers: dict[str, str],
    script: list[Reply],
    window: int,
    bus: MemoryBus,
    session_factory: async_sessionmaker[AsyncSession],
) -> tuple[FakeModelServer, dict[str, Any]]:
    chat = client.post("/v1/assistant/chats", json={}, headers=headers).json()["id"]
    with patch(DRAIN):
        sent = client.post(
            f"/v1/assistant/chats/{chat}/messages",
            json={"content": "Wie viele Konten habe ich?", "request_id": uuid.uuid4().hex},
            headers=headers,
        )
    run_id = sent.json()["run_id"]
    for reply in script:
        reply.prompt_tokens = None
    server = FakeModelServer(list(script), window=window)
    async with server.client() as http:
        result = await execute_run(
            uuid.UUID(run_id), session_factory=session_factory, bus=bus, client=http
        )
    assert result.status == "done", result
    log = client.get(f"/v1/assistant/runs/{run_id}", headers=headers).json()
    return server, log


def _tool_texts(server: FakeModelServer) -> list[str]:
    return [m["content"] for m in server.bodies[-1]["messages"] if m["role"] == "tool"]


async def test_a_small_window_runs_compact_and_opens_groups(
    owner: dict[str, str], bus: MemoryBus, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    server, log = await _ask(
        owner,
        [
            Reply(tool_calls=[("open_tools", {"group": "internet"})]),
            Reply(tool_calls=[("open_tools", {"group": "finanzen"})]),
            Reply(tool_calls=[("list_accounts", {})]),
            Reply(tool_calls=[("open_tools", {"group": "vertraege"})]),
            Reply(tool_calls=[("open_tools", {"group": "auswertung"})]),
            Reply(content="Du hast ein Konto."),
        ],
        SMALL,
        bus,
        session_factory,
    )
    first = server.bodies[0]
    assert _names(first["tools"]) == BASE
    system = first["messages"][0]["content"]
    assert system.startswith("Du bist Thea") and "  finanzen:" in system
    assert "Feldkatalog von query_analytics" not in system
    after_finance = _names(server.bodies[2]["tools"])
    assert "list_accounts" in after_finance and "query_analytics" not in after_finance
    texts = _tool_texts(server)
    assert "unbekannte Gruppe" in texts[0]
    assert "Gruppe finanzen ist offen" in texts[1]
    # finanzen und vertraege passen gemeinsam in 8k; auswertung daneben
    # nicht mehr: abgelehnt statt eines gescheiterten Laufs.
    assert "Gruppe vertraege ist offen" in texts[3]
    assert "contracts" in _names(server.bodies[4]["tools"])
    assert "passt neben finanzen, vertraege nicht mehr" in texts[4]
    assert "query_analytics" not in _names(server.bodies[5]["tools"])

    assert log["tool_mode"] == "compact"
    assert log["open_tool_groups"] == ["finanzen", "vertraege"]
    assert [tool["status"] for tool in log["tools"]] == [
        "rejected", "ok", "ok", "ok", "rejected",
    ]
    kinds = [event["kind"] for event in log["events"]]
    assert kinds.count("tools_opened") == 2 and "tool_mode" in kinds
    assert "tools_not_opened" in kinds
    mode = next(event for event in log["events"] if event["kind"] == "tool_mode")
    assert mode["details"]["window_tokens"] == SMALL
    assert mode["details"]["compact_tokens"] < mode["details"]["full_tokens"]


async def test_a_tool_of_a_closed_group_opens_it(
    owner: dict[str, str], bus: MemoryBus, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    server, log = await _ask(
        owner,
        [Reply(tool_calls=[("goals", {})]), Reply(content="Keine Ziele.")],
        SMALL,
        bus,
        session_factory,
    )
    assert log["tools"][0]["status"] == "ok"
    assert "goals" in _names(server.bodies[1]["tools"])
    assert log["open_tool_groups"] == ["vertraege"]
    opened = next(event for event in log["events"] if event["kind"] == "tools_opened")
    assert opened["details"]["automatic"] is True


async def test_opening_the_same_group_again_ends_in_a_stall(
    owner: dict[str, str], bus: MemoryBus, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    # 1. geoeffnet (neu), 2. "schon offen" (neu), 3. dasselbe (Hinweis),
    # 4. dasselbe -> Stillstand, Abschlussaufruf ohne Werkzeuge
    _server, log = await _ask(
        owner,
        [
            *(Reply(tool_calls=[("open_tools", {"group": "fristen"})]) for _ in range(4)),
            Reply(content="Keine Fristen."),
        ],
        SMALL,
        bus,
        session_factory,
    )
    assert log["end_reason"] == "stall"
    assert log["open_tool_groups"] == ["fristen"]


async def test_a_large_window_offers_every_tool(
    owner: dict[str, str], bus: MemoryBus, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    server, log = await _ask(
        owner,
        [Reply(tool_calls=[("open_tools", {"group": "finanzen"})]), Reply(content="Ein Konto.")],
        LARGE,
        bus,
        session_factory,
    )
    offered = _names(server.bodies[0]["tools"])
    assert offered == [*(spec.name for spec in domain_tools()), "result_page", "reopen_result"]
    assert "Feldkatalog von query_analytics" in server.bodies[0]["messages"][0]["content"]
    assert "unbekanntes Werkzeug" in _tool_texts(server)[0]
    assert log["tool_mode"] == "full" and log["open_tool_groups"] == []
