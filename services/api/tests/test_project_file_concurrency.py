"""Dateiverarbeitung blockiert nicht die API-Ereignisschleife."""

import asyncio
import csv
import threading
from datetime import date
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.services import funding_catalog_service, project_service
from app.services import project_cost_import_service as cost_import
from app.services import project_export_service as project_export


def test_csv_fallback_preserves_global_dialect(monkeypatch: pytest.MonkeyPatch) -> None:
    def fail_sniff(*args: Any, **kwargs: Any) -> None:
        raise csv.Error("Kein Dialekt erkannt")

    monkeypatch.setattr(csv.Sniffer, "sniff", fail_sniff)
    original_delimiter = csv.excel.delimiter
    file_format, rows, sheets = cost_import._parse_and_normalize(
        b"Position;Betrag\nFenster;100,50\n", "kosten.csv", None, 1,
        {"item_name": "Position", "estimate_manual_minor": "Betrag"},
    )
    assert csv.excel.delimiter == original_delimiter
    assert file_format == "csv_generic"
    assert sheets == []
    assert rows[0].item_name == "Fenster"
    assert rows[0].estimate_manual_minor == 10_050


def test_import_parses_and_prepares_preview_in_threads(monkeypatch: pytest.MonkeyPatch) -> None:
    event_loop_thread = threading.get_ident()
    parse = cost_import._parse_and_normalize
    prepare = cost_import._prepare_preview

    def parse_in_thread(*args: Any) -> Any:
        assert threading.get_ident() != event_loop_thread
        return parse(*args)

    def preview_in_thread(*args: Any) -> Any:
        assert threading.get_ident() != event_loop_thread
        return prepare(*args)

    async def db_read(*args: Any) -> list[Any]:
        assert threading.get_ident() == event_loop_thread
        return []

    monkeypatch.setattr(cost_import, "_parse_and_normalize", parse_in_thread)
    monkeypatch.setattr(cost_import, "_prepare_preview", preview_in_thread)
    for name in ("require_scenario", "list_cost_sections", "list_cost_items"):
        monkeypatch.setattr(project_service, name, db_read)

    result = asyncio.run(
        cost_import.build_preview(
            AsyncMock(), uuid4(), uuid4(), uuid4(),
            file_bytes=b"Position;Betrag\nFenster;100,50\n",
            filename="kosten.csv",
            column_mapping={"item_name": "Position", "estimate_manual_minor": "Betrag"},
            sheet_name=None,
            header_row=1,
        )
    )
    assert result.rows[0].item_name == "Fenster"
    assert result.sums.estimate_total_minor == 10_050


def test_exports_build_files_in_threads(monkeypatch: pytest.MonkeyPatch) -> None:
    event_loop_thread = threading.get_ident()
    build_csv = project_export._build_cost_items_csv

    def csv_in_thread(*args: Any) -> str:
        assert threading.get_ident() != event_loop_thread
        return build_csv(*args)

    def xlsx_in_thread(*args: Any) -> bytes:
        assert threading.get_ident() != event_loop_thread
        return b"xlsx"

    def db_result(value: Any) -> Any:
        async def read(*args: Any) -> Any:
            assert threading.get_ident() == event_loop_thread
            return value

        return read

    for name in (
        "list_cost_sections", "list_cost_items", "list_financing_sources",
        "list_recurring_impacts", "list_goal_assumptions",
    ):
        monkeypatch.setattr(project_service, name, db_result([]))
    monkeypatch.setattr(
        project_service, "require_project", db_result(SimpleNamespace(currency="EUR"))
    )
    monkeypatch.setattr(project_service, "require_scenario", db_result(object()))
    monkeypatch.setattr(project_service, "calculate_scenario", db_result(SimpleNamespace(
        as_of_date=date(2026, 11, 29), engine_version="test"
    )))
    monkeypatch.setattr(project_service, "get_timeline", db_result(object()))
    monkeypatch.setattr(project_service, "get_cashflow_assumptions", db_result(None))
    monkeypatch.setattr(
        funding_catalog_service, "get_eligibility_profile", db_result(None)
    )
    monkeypatch.setattr(
        funding_catalog_service, "get_latest_funding_check", db_result(None)
    )
    monkeypatch.setattr(project_export, "_build_cost_items_csv", csv_in_thread)
    monkeypatch.setattr(project_export, "_build_scenario_xlsx", xlsx_in_thread)

    session = AsyncMock()
    xlsx = asyncio.run(project_export.export_scenario_xlsx(session, uuid4(), uuid4(), uuid4()))
    csv = asyncio.run(project_export.export_cost_items_csv(session, uuid4(), uuid4()))
    assert xlsx == b"xlsx"
    assert csv.startswith("\ufeffAbschnitt;Position;")
