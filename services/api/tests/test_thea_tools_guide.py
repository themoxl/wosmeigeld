"""Thea: Gruppe hilfe (app_guide, import_status, processing_status).

Ohne Datenbank: Der Katalog nennt dieselben Grenzen und Formate wie die
Pruefungen beim Hochladen (Einstellungen der API, worker.imports), seine Links
zeigen auf Routen, die die Web-App bedient, Themen lassen sich auch mit
naheliegenden Woertern finden, und kein Text enthaelt einen Pfad.

Mit Datenbank: import_status zeigt die Laeufe wie die Seite Importe (Stand in
Worten), processing_status zaehlt Dokumente, Gesundheitsbelege ohne Fall und
KI-Auftraege - Gesundheitsbelege nur mit Freigabe und ohne Dateinamen; ein
fremder Haushalt sieht nichts.
"""

import re
import sys
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import psycopg
import pytest

# services/worker liegt sonst erst auf dem Pfad, wenn eine andere Testdatei
# app.main importiert hat (app/services/worker_dispatch.py).
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))

from worker.imports.registry import PARSERS  # noqa: E402
from worker.imports.security import MAX_FILE_SIZE_BYTES, MAX_ROWS  # noqa: E402

from app.assistant.tools import domain_tools  # noqa: E402
from app.assistant.tools.base import ToolContext, ToolRejected  # noqa: E402
from app.assistant.tools.guide import (  # noqa: E402
    GUIDE,
    IMPORT_FORMATS,
    IMPORT_MAX_FILE_MB,
    IMPORT_MAX_ROWS,
    TOPICS,
    import_state,
    resolve_topic,
    topic_text,
)
from app.core.config import get_settings  # noqa: E402
from app.schemas.import_platform import ImportRun  # noqa: E402
from tests.test_reimbursement_chain import (  # noqa: E402
    DSN,
    add_member,
    headers_for,
    install_identity,
    make_account,
    make_case,
    make_document,
    make_household,
    make_person,
    new_user,
    remove_identity,
)
from tests.test_thea_tools_reimbursements import TODAY, paths, rows_of, run_tool  # noqa: E402

WEB = Path(__file__).resolve().parents[3] / "apps" / "web" / "src"
HELP_TOOLS = ["app_guide", "import_status", "processing_status"]


# ---------------------------------------------------------------- Katalog


def test_import_limits_and_formats_match_the_worker() -> None:
    assert list(IMPORT_FORMATS) == [parser.format_name for parser in PARSERS]
    assert IMPORT_MAX_FILE_MB * 1024 * 1024 == MAX_FILE_SIZE_BYTES
    assert IMPORT_MAX_ROWS == MAX_ROWS
    text = topic_text(TOPICS["kontoauszuege"])
    assert f"Höchstens {IMPORT_MAX_FILE_MB} MB und 50.000 Zeilen" in text
    for label in IMPORT_FORMATS.values():
        assert label in text


def test_document_limits_come_from_the_settings() -> None:
    settings = get_settings()
    documents = topic_text(TOPICS["dokumente"])
    health = topic_text(TOPICS["gesundheitsbelege"])
    assert f"{settings.household_document_max_bytes // (1024 * 1024)} MB" in documents
    assert f"{settings.household_document_max_pages} Seiten" in documents
    assert f"{settings.health_document_max_bytes // (1024 * 1024)} MB" in health
    assert f"{settings.health_document_max_pages} Seiten" in health


def _web_routes() -> set[str]:
    nav = (WEB / "nav.ts").read_text(encoding="utf-8")
    return set(re.findall(r'path: "(/[^"]*)"', nav))


def _settings_tabs() -> set[str]:
    page = (WEB / "pages" / "SettingsPage.tsx").read_text(encoding="utf-8")
    match = re.search(r"type SettingsTab =\s*([^;]+);", page)
    assert match, "SettingsTab nicht gefunden"
    return set(re.findall(r'"([a-z]+)"', match.group(1)))


def test_every_topic_links_to_a_page_the_web_app_serves() -> None:
    routes, tabs = _web_routes(), _settings_tabs()
    assert len(GUIDE) == len(TOPICS)
    for topic in GUIDE:
        assert topic.steps and topic.facts(), topic.key
        topic_links = topic.links()
        assert topic_links, topic.key
        for link in topic_links:
            base, _, query = link.path.partition("?")
            assert base in routes, f"{topic.key}: {link.path}"
            if base == "/einstellungen":
                assert query.removeprefix("tab=") in tabs, link.path


def test_topic_texts_hold_no_paths_or_urls() -> None:
    for topic in GUIDE:
        text = topic_text(topic)
        assert not re.search(r"(?:^|\s)/[a-z]", text), topic.key
        assert "http" not in text, topic.key


def test_topics_are_found_by_near_words_and_unknown_ones_are_rejected() -> None:
    assert resolve_topic("kontoauszuege").key == "kontoauszuege"
    assert resolve_topic(" Import ").key == "kontoauszuege"
    assert resolve_topic("Verträge").key == "vertragserkennung"
    assert resolve_topic("Review Inbox").key == "review_inbox"
    assert resolve_topic("Backup").key == "sicherung"
    with pytest.raises(ToolRejected, match="Themen: kontoauszuege"):
        resolve_topic("Steuererklärung")


def _ctx() -> ToolContext:
    return ToolContext(session=MagicMock(), household_id=uuid.uuid4(), user_id=uuid.uuid4(),
                       today=TODAY)


async def test_app_guide_lists_topics_and_explains_one() -> None:
    spec = next(item for item in domain_tools() if item.name == "app_guide")
    assert spec.handler is not None and spec.needs_db is False
    listing = await spec.handler(_ctx(), {})
    assert listing.table is not None
    assert [row[0] for row in listing.table.rows] == list(TOPICS)

    detail = await spec.handler(_ctx(), {"topic": "dokumente"})
    assert detail.summary == {
        "topic": "dokumente", "title": "Haushaltsdokumente ablegen",
        "where": "Ablage & Import › Dokumente",
    }
    assert detail.text is not None and "„Hochladen“" in detail.text
    assert [link.path for link in detail.links] == ["/dokumente"]
    ki = await spec.handler(_ctx(), {"topic": "ki"})
    assert [link.path for link in ki.links] == ["/einstellungen?tab=ki"]

    with pytest.raises(ToolRejected, match="Unbekannte Argumente"):
        await spec.handler(_ctx(), {"thema": "ki"})


def test_help_tools_are_small_enough_for_small_models() -> None:
    specs = {spec.name: spec for spec in domain_tools()}
    for name in HELP_TOOLS:
        assert specs[name].definition()["function"]["parameters"]["type"] == "object"
        assert len(specs[name].description) <= 420, name


def _run(**values: Any) -> ImportRun:
    base: dict[str, Any] = {"is_stale": False, "committed_count": 0,
                            "active_transaction_count": 0}
    return ImportRun.model_construct(**{**base, **values})


def test_import_state_reads_like_the_import_page() -> None:
    assert import_state(_run(status="analysing")) == "wird gelesen"
    assert import_state(_run(status="pending", is_stale=True)).startswith("hängt")
    assert import_state(_run(status="needs_mapping")) == "wartet auf „Spalten zuordnen“"
    assert import_state(_run(status="ready")) == "bereit zur Übernahme"
    assert import_state(_run(status="ready", committed_count=3)).startswith("teilweise")
    assert import_state(_run(status="completed", committed_count=3,
                             active_transaction_count=3)) == "übernommen"
    assert import_state(_run(status="completed", committed_count=3)) == (
        "übernommen, Buchungen wieder entfernt"
    )
    assert import_state(_run(status="failed")) == "fehlgeschlagen"
    assert import_state(_run(status="cancelled")) == "abgebrochen"


# ---------------------------------------------------------------- mit Datenbank


def _sql(query: str, params: tuple[Any, ...]) -> None:
    with psycopg.connect(DSN, autocommit=True) as connection:
        connection.execute(query, params)


def _import_run(household: str, account: str | None, filename: str, status: str,
                **values: Any) -> str:
    run_id = str(uuid.uuid4())
    _sql(
        "insert into import_runs (id, household_id, account_id, filename, file_hash, "
        "file_size_bytes, detected_format, status, total_rows, new_count, duplicate_count, "
        "error_count, error_message, created_at) values (%s, %s, %s, %s, %s, 100, %s, %s, "
        "%s, %s, %s, %s, %s, now() - make_interval(mins => %s))",
        (
            run_id, household, account, filename, uuid.uuid4().hex, values.get("format", "mt940"),
            status, values.get("rows", 0), values.get("new", 0), values.get("duplicates", 0),
            values.get("errors", 0), values.get("error"), values.get("age_minutes", 1),
        ),
    )
    return run_id


def _household_document(household: str, title: str, status: str, error: str | None) -> str:
    document_id = str(uuid.uuid4())
    _sql(
        "insert into household_documents (id, household_id, title, original_filename, "
        "mime_type, size_bytes, sha256, storage_key, status, error) values (%s, %s, %s, %s, "
        "'application/pdf', 1, %s, %s, %s, %s)",
        (
            document_id, household, title, f"{title}.pdf", uuid.uuid4().hex + uuid.uuid4().hex,
            f"test/{document_id}.pdf", status, error,
        ),
    )
    return document_id


def _ai_task(household: str, task_type: str, status: str, age_days: int = 0) -> None:
    _sql(
        "insert into ai_tasks (household_id, task_type, status, route_path, created_at, "
        "completed_at) values (%s, %s, %s, '/test', now() - make_interval(days => %s), "
        "case when %s in ('failed', 'completed') then now() - make_interval(days => %s) end)",
        (household, task_type, status, age_days, status, age_days),
    )


@pytest.fixture(scope="module")
def world() -> Iterator[dict[str, Any]]:
    """Ein Haushalt mit Importlaeufen in jedem Stand, einem gescheiterten und
    einem abzulegenden Dokument, einem Gesundheitsbeleg ohne und einem mit
    Fall, KI-Auftraegen (laufend, gescheitert, alt, Theas eigener Lauf); dazu
    ein Mitglied ohne Gesundheitsfreigabe und ein fremder Haushalt."""
    install_identity()
    owner = new_user()
    household = make_household(owner, "Thea Hilfe")
    headers = headers_for(owner, household)
    account = make_account(headers)
    runs = {
        "done": _import_run(household, account, "giro-oktober.sta", "completed", rows=40,
                            new=38, duplicates=2, age_minutes=600),
        "ready": _import_run(household, account, "giro-november.sta", "ready", rows=12,
                             new=12, age_minutes=300),
        "mapping": _import_run(household, None, "export.csv", "needs_mapping",
                               format="csv_generic", age_minutes=200),
        "failed": _import_run(household, account, "kaputt.xml", "failed", format="camt",
                              error="Datei ist kein gültiges CAMT", age_minutes=100),
        "stuck": _import_run(household, account, "haengt.sta", "pending", age_minutes=90),
    }
    failed_document = _household_document(household, "Mietvertrag Scan", "failed", "ocr_failed")
    _household_document(household, "Stromrechnung", "ready", None)

    person = make_person(headers, "Anna")
    loose = make_document(household, person, "invoice", {"total_minor": 4200}, confirmed=False)
    filed = make_document(household, person, "invoice", {"total_minor": 9900})
    case = make_case(headers, person, "R-1", 9900)
    _sql("update reimbursement_documents set case_id = %s where id = %s", (case["id"], filed))

    _ai_task(household, "transaction_classification", "queued")
    _ai_task(household, "health_document_extraction", "failed", age_days=1)
    _ai_task(household, "category_suggestions", "failed", age_days=10)
    _ai_task(household, "assistant_chat", "queued")

    member = new_user()
    add_member(household, member, "editor")
    other_owner = new_user()
    other_household = make_household(other_owner, "Thea Hilfe fremd")
    try:
        yield {
            "household": household,
            "owner": owner,
            "member": member,
            "runs": runs,
            "failed_document": failed_document,
            "loose": loose,
            "other_owner": other_owner,
            "other_household": other_household,
        }
    finally:
        remove_identity()


async def test_import_status_shows_each_run_in_words(world: dict[str, Any]) -> None:
    reply = await run_tool("import_status", world["household"], world["owner"])
    rows = {row["run_id"]: row for row in rows_of(reply)}
    runs = world["runs"]
    assert [row["run_id"] for row in rows_of(reply)] == [
        runs["stuck"], runs["failed"], runs["mapping"], runs["ready"], runs["done"],
    ]
    assert rows[runs["done"]]["state"] == "übernommen"
    assert rows[runs["done"]]["duplicates"] == 2
    assert rows[runs["ready"]]["state"] == "bereit zur Übernahme"
    assert rows[runs["mapping"]]["state"] == "wartet auf „Spalten zuordnen“"
    assert rows[runs["mapping"]]["account"] is None
    assert rows[runs["failed"]]["state"] == "fehlgeschlagen"
    assert rows[runs["failed"]]["error"] == "Datei ist kein gültiges CAMT"
    assert rows[runs["stuck"]]["state"].startswith("hängt")
    assert rows[runs["ready"]]["account"] == "Girokonto"
    assert rows[runs["ready"]]["format"] == IMPORT_FORMATS["mt940"]
    assert reply.summary is not None
    assert reply.summary == {
        "runs": 5,
        "latest_at": reply.summary["latest_at"],
        "ready_to_commit": 1,
        "partly_committed": 0,
        "needs_mapping": 1,
        "failed": 1,
        "stuck": 1,
    }
    assert paths(reply) == ["/importe"]


async def test_processing_status_counts_what_needs_attention(world: dict[str, Any]) -> None:
    reply = await run_tool("processing_status", world["household"], world["owner"])
    assert reply.summary is not None
    documents = reply.summary["documents"]
    assert documents["total"] == 2 and documents["failed"] == 1
    assert documents["inbox"] == 2 and documents["inbox_ready_to_file"] == 1
    health = reply.summary["health_documents"]
    assert health == {"visible": 2, "without_case": 1, "needs_review": 1, "failed": 0}
    assert reply.summary["ai_tasks"] == {"active": 1, "failed_last_7_days": 1}

    rows = rows_of(reply)
    (failed,) = [row for row in rows if row["area"] == "Dokumente"]
    assert failed["item"] == "Mietvertrag Scan"
    assert failed["state"] == "Texterkennung gescheitert"
    (loose,) = [row for row in rows if row["area"] == "Gesundheitsbelege ohne Fall"]
    assert loose["item"] == "Rechnung" and loose["state"] == "Felder prüfen und bestätigen"
    tasks = {(row["item"], row["state"]): row["count"] for row in rows
             if row["area"] == "KI-Aufträge"}
    assert tasks == {
        ("Buchungen kategorisieren", "wartet"): 1,
        ("Gesundheitsbeleg auslesen", "gescheitert (letzte 7 Tage)"): 1,
    }
    # Weder Dateinamen noch Personen von Gesundheitsbelegen gehen an das Modell.
    flat = repr(rows)
    assert ".pdf" not in flat and "Anna" not in flat
    assert paths(reply) == [
        "/dokumente",
        "/erstattungen",
        f"/dokumente?document_id={world['failed_document']}",
        f"/erstattungen?document_id={world['loose']}",
    ]


async def test_member_without_health_grant_sees_no_health_documents(
    world: dict[str, Any],
) -> None:
    reply = await run_tool("processing_status", world["household"], world["member"])
    assert reply.summary is not None
    assert reply.summary["health_documents"]["visible"] == 0
    assert reply.summary["documents"]["total"] == 2
    assert all(row["area"] != "Gesundheitsbelege ohne Fall" for row in rows_of(reply))


async def test_other_household_sees_nothing(world: dict[str, Any]) -> None:
    intruder = await run_tool("import_status", world["household"], world["other_owner"])
    assert rows_of(intruder) == []
    status = await run_tool("processing_status", world["household"], world["other_owner"])
    assert status.summary is not None
    assert status.summary["documents"]["total"] == 0
    assert status.summary["health_documents"]["visible"] == 0
    assert status.summary["ai_tasks"] == {"active": 0, "failed_last_7_days": 0}


async def test_every_help_tool_runs_read_only_without_data(world: dict[str, Any]) -> None:
    for name in HELP_TOOLS:
        reply = await run_tool(name, world["other_household"], world["other_owner"])
        assert reply.status == "ok", f"{name}: {reply.text}"
    empty = await run_tool("import_status", world["other_household"], world["other_owner"])
    assert empty.text is not None and "Noch keine Kontoauszüge" in empty.text
