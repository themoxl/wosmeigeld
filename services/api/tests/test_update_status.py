"""Versionsnummer und Update-Stand fuer die Einstellungen."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.core import version as version_modul
from app.services import update_status as status_modul


@pytest.fixture(autouse=True)
def _frische_version(monkeypatch: pytest.MonkeyPatch) -> None:
    version_modul.app_version.cache_clear()
    monkeypatch.delenv("WOSMEIGELD_BUILD_VERSION", raising=False)
    yield
    version_modul.app_version.cache_clear()


def test_version_kommt_aus_der_datei_version() -> None:
    erwartet = (Path(__file__).resolve().parents[3] / "VERSION").read_text(encoding="utf-8").strip()
    assert version_modul.app_version() == erwartet


def test_eingebrannte_version_gewinnt(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WOSMEIGELD_BUILD_VERSION", "9.8.7")
    assert version_modul.app_version() == "9.8.7"


def test_ohne_update_dienst_nur_version(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("UPDATE_STATE_DIR", str(tmp_path / "gibt-es-nicht"))
    stand = status_modul.update_status()
    assert stand["dienst"] is False
    assert stand["version"]


def test_stand_wird_gefiltert(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("UPDATE_STATE_DIR", str(tmp_path))
    (tmp_path / "status.json").write_text(
        json.dumps(
            {
                "zustand": "verfuegbar",
                "meldung": "Version 0.3.0 ist verfuegbar.",
                "modus": "melden",
                "neueste": {"version": "0.3.0", "url": "https://example.org", "intern": 1},
                "gesperrt": {"0.2.5": {"zustand": "fehlgeschlagen"}},
                "verlauf": [
                    {"von": "0.1.0", "nach": "0.2.0", "ergebnis": "erfolgreich",
                     "sicherung": "vor-schema-x.dump", "stack_dateien": ["docker-compose.yml"]}
                ]
                * 15,
            }
        ),
        encoding="utf-8",
    )
    stand = status_modul.update_status()
    assert stand["dienst"] is True
    assert stand["zustand"] == "verfuegbar"
    assert stand["neueste"]["version"] == "0.3.0"
    assert "intern" not in stand["neueste"]
    assert "gesperrt" not in stand
    assert len(stand["verlauf"]) == 10
    assert "sicherung" not in stand["verlauf"][0]
    assert stand["lauf"] is None


def test_kaputte_datei_bricht_nichts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("UPDATE_STATE_DIR", str(tmp_path))
    (tmp_path / "status.json").write_text("{nicht json", encoding="utf-8")
    assert status_modul.update_status()["dienst"] is False
