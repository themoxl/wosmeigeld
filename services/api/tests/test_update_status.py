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


_APK = "https://github.com/beispiel/wosmeigeld/releases/download/v{v}/finanzplaner-{v}.apk"


def _stand_mit_apk(tmp_path: Path, version: str, **apk: object) -> None:
    (tmp_path / "status.json").write_text(
        json.dumps(
            {
                "zustand": "aktuell",
                "neueste": {
                    "version": version,
                    "android_apk": {
                        "name": f"finanzplaner-{version}.apk",
                        "url": _APK.format(v=version),
                        "groesse": 57_000_000,
                        "sha256": "cd" * 32,
                        **apk,
                    },
                },
            }
        ),
        encoding="utf-8",
    )


def test_android_app_zur_laufenden_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("UPDATE_STATE_DIR", str(tmp_path))
    monkeypatch.setenv("WOSMEIGELD_BUILD_VERSION", "0.3.0")
    _stand_mit_apk(tmp_path, "0.3.0")
    stand = status_modul.update_status()
    assert stand["android_app"] == {
        "version": "0.3.0",
        "url": _APK.format(v="0.3.0"),
        "groesse": 57_000_000,
        "sha256": "cd" * 32,
    }
    # Die Rohdaten des Dienstes gehen nicht ungefiltert hinaus.
    assert "android_apk" not in stand["neueste"]


def test_android_app_erst_wenn_der_server_nachgezogen_hat(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("UPDATE_STATE_DIR", str(tmp_path))
    monkeypatch.setenv("WOSMEIGELD_BUILD_VERSION", "0.2.0")
    _stand_mit_apk(tmp_path, "0.3.0")
    assert status_modul.update_status()["android_app"] is None


@pytest.mark.parametrize(
    "apk",
    [
        {"url": "http://github.com/beispiel/wosmeigeld/releases/download/v0.3.0/a.apk"},
        {"url": "https://example.org/releases/download/v0.3.0/a.apk"},
        {"url": "https://github.com/beispiel/wosmeigeld/releases/download/v0.3.0/a.zip"},
        {"url": None},
    ],
)
def test_android_app_nur_mit_github_download(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, apk: dict[str, object]
) -> None:
    monkeypatch.setenv("UPDATE_STATE_DIR", str(tmp_path))
    monkeypatch.setenv("WOSMEIGELD_BUILD_VERSION", "0.3.0")
    _stand_mit_apk(tmp_path, "0.3.0", **apk)
    assert status_modul.update_status()["android_app"] is None


def test_android_app_ohne_gueltige_angaben(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("UPDATE_STATE_DIR", str(tmp_path))
    monkeypatch.setenv("WOSMEIGELD_BUILD_VERSION", "0.3.0")
    _stand_mit_apk(tmp_path, "0.3.0", groesse=True, sha256="kein-hash")
    app = status_modul.update_status()["android_app"]
    assert app is not None
    assert app["groesse"] is None and app["sha256"] is None


def test_kaputte_datei_bricht_nichts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("UPDATE_STATE_DIR", str(tmp_path))
    (tmp_path / "status.json").write_text("{nicht json", encoding="utf-8")
    assert status_modul.update_status()["dienst"] is False
