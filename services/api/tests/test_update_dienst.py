"""Reine Logik des Update-Dienstes (infra/update/updater.py) und der
Umbau-Erkennung im Schemaabgleich (scripts/schema_sync.py).

Beides laeuft spaeter in eigenen Containern; hier werden nur die Teile
geprueft, die ohne Docker und GitHub auskommen.
"""

from __future__ import annotations

import datetime as dt
import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType

import pytest

_REPO = Path(__file__).resolve().parents[3]


def _lade(name: str, pfad: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, pfad)
    assert spec and spec.loader
    modul = importlib.util.module_from_spec(spec)
    sys.modules[name] = modul
    spec.loader.exec_module(modul)
    return modul


@pytest.fixture()
def updater(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    modul = _lade("wosmeigeld_updater", _REPO / "infra" / "update" / "updater.py")
    stack = tmp_path / "stack"
    stack.mkdir()
    zustand = tmp_path / "update-state"
    monkeypatch.setenv("UPDATE_STACK_DIR", str(stack))
    monkeypatch.setattr(modul, "STATUS_DIR", zustand)
    monkeypatch.setattr(modul, "STATUS_DATEI", zustand / "status.json")
    monkeypatch.setattr(modul, "STACK_VORHER", zustand / "stack-vorher")
    return modul


def test_versionen_vergleichen(updater: ModuleType) -> None:
    assert updater.ist_neuer("0.2.0", "0.1.9")
    assert updater.ist_neuer("v1.0.0", "0.9.9")
    assert updater.ist_neuer("0.10.0", "0.9.0")
    assert not updater.ist_neuer("0.2.0", "0.2.0")
    assert not updater.ist_neuer("0.1.0", "0.2.0")
    # Unbekannter Iststand: jede gueltige Version gilt als neuer.
    assert updater.ist_neuer("0.2.0", "")
    # Ungueltige Tags werden nie eingespielt.
    assert not updater.ist_neuer("nightly", "0.1.0")
    assert not updater.ist_neuer("0.2.0-rc1", "0.1.0")


def test_zeitfenster(updater: ModuleType) -> None:
    um = lambda h, m: dt.datetime(2026, 1, 1, h, m)  # noqa: E731
    assert updater.im_fenster("03:00-05:00", um(3, 0))
    assert updater.im_fenster("03:00-05:00", um(4, 59))
    assert not updater.im_fenster("03:00-05:00", um(5, 0))
    assert not updater.im_fenster("03:00-05:00", um(12, 0))
    # ueber Mitternacht
    assert updater.im_fenster("23:30-01:00", um(23, 45))
    assert updater.im_fenster("23:30-01:00", um(0, 30))
    assert not updater.im_fenster("23:30-01:00", um(1, 30))
    assert updater.im_fenster("", um(12, 0))
    # Kaputte Angabe: lieber nie als irgendwann.
    assert not updater.im_fenster("nachts", um(3, 0))


def test_env_datei_lesen_und_version_setzen(updater: ModuleType) -> None:
    env = Path(updater.stack_verzeichnis()) / ".env"
    env.write_text(
        "# Kommentar\nUPDATE_MODUS=automatisch\nWOSMEIGELD_VERSION=0.1.0\n"
        'UPDATE_REPO="konto/wosmeigeld"\nGEHEIM=abc=def\n',
        encoding="utf-8",
    )
    werte = updater.lies_env_datei(env)
    assert werte["UPDATE_REPO"] == "konto/wosmeigeld"
    assert werte["GEHEIM"] == "abc=def"
    assert updater.installierte_version() == "0.1.0"

    updater.setze_env_version("0.2.0")
    text = env.read_text(encoding="utf-8")
    assert "WOSMEIGELD_VERSION=0.2.0" in text
    assert "0.1.0" not in text
    assert "GEHEIM=abc=def" in text  # der Rest bleibt unangetastet


def test_version_wird_ergaenzt_wenn_sie_fehlt(updater: ModuleType) -> None:
    env = Path(updater.stack_verzeichnis()) / ".env"
    env.write_text("UPDATE_MODUS=melden", encoding="utf-8")
    updater.setze_env_version("0.3.0")
    assert env.read_text(encoding="utf-8") == "UPDATE_MODUS=melden\nWOSMEIGELD_VERSION=0.3.0\n"


def test_modus_und_image_namen(updater: ModuleType) -> None:
    assert updater.modus({}) == "melden"
    assert updater.modus({"UPDATE_MODUS": "Automatisch"}) == "automatisch"
    assert updater.modus({"UPDATE_MODUS": "quatsch"}) == "melden"
    cfg = {"UPDATE_REPO": "Konto/wosmeigeld"}
    assert updater.image(cfg, "api", "0.2.0") == "ghcr.io/konto/wosmeigeld-api:0.2.0"
    cfg["WOSMEIGELD_IMAGES"] = "registry.example.org/ich/wm"
    assert updater.image(cfg, "web", "1.0.0") == "registry.example.org/ich/wm-web:1.0.0"


def test_compose_ps_beide_formate(updater: ModuleType) -> None:
    alt = json.dumps([{"Service": "api", "State": "running"}])
    neu = '{"Service": "api", "State": "running"}\n{"Service": "web", "State": "running"}\n'
    assert [e["Service"] for e in updater._ps_eintraege(alt)] == ["api"]
    assert [e["Service"] for e in updater._ps_eintraege(neu)] == ["api", "web"]
    assert updater._ps_eintraege("") == []


def test_stack_dateien_tauschen_und_zurueck(
    updater: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    quelle = tmp_path / "release-stack"
    (quelle / "infra" / "caddy").mkdir(parents=True)
    (quelle / "docker-compose.yml").write_text("neu", encoding="utf-8")
    (quelle / "infra" / "caddy" / "Caddyfile").write_text("gleich", encoding="utf-8")
    (quelle / "infra" / "caddy" / "Caddyfile.extra").write_text("dazu", encoding="utf-8")
    monkeypatch.setattr(updater, "STACK_QUELLE", quelle)

    stack = Path(updater.stack_verzeichnis())
    (stack / "infra" / "caddy").mkdir(parents=True)
    (stack / "docker-compose.yml").write_text("alt", encoding="utf-8")
    (stack / "infra" / "caddy" / "Caddyfile").write_text("gleich", encoding="utf-8")
    (stack / "infra" / "local").mkdir(parents=True)
    (stack / "infra" / "local" / "eigen.yml").write_text("meins", encoding="utf-8")

    getauscht = updater.tausche_stack_dateien()
    assert sorted(getauscht) == ["docker-compose.yml", str(Path("infra/caddy/Caddyfile.extra"))]
    assert (stack / "docker-compose.yml").read_text(encoding="utf-8") == "neu"
    assert (stack / "infra" / "local" / "eigen.yml").read_text(encoding="utf-8") == "meins"

    updater.stelle_stack_dateien_wieder_her(getauscht)
    assert (stack / "docker-compose.yml").read_text(encoding="utf-8") == "alt"
    assert not (stack / "infra" / "caddy" / "Caddyfile.extra").exists()
    assert (stack / "infra" / "caddy" / "Caddyfile").read_text(encoding="utf-8") == "gleich"


def test_stand_speichern_haelt_verlauf_kurz(updater: ModuleType) -> None:
    stand = updater.lade_stand()
    for i in range(updater.VERLAUF_MAX + 5):
        updater.protokolliere(stand, {"nach": f"0.{i}.0"})
    updater.speichere_stand(stand)
    geladen = updater.lade_stand()
    assert len(geladen["verlauf"]) == updater.VERLAUF_MAX
    assert geladen["verlauf"][0]["nach"] == f"0.{updater.VERLAUF_MAX + 4}.0"


def test_ohne_repo_meldet_der_dienst_nicht_eingerichtet(updater: ModuleType) -> None:
    stand = updater.pruefe({"UPDATE_MODUS": "melden"}, starten_erlaubt=False)
    assert stand["zustand"] == "nicht_eingerichtet"
    assert updater.pruefe({"UPDATE_MODUS": "aus"}, starten_erlaubt=False)["zustand"] == "aus"


# --- Schemaabgleich: was bei --nur-erweitern anhaelt -------------------------


@pytest.fixture(scope="module")
def schema_sync() -> ModuleType:
    return _lade("wosmeigeld_schema_sync", _REPO / "scripts" / "schema_sync.py")


def _haelt_an(modul: ModuleType, sql: str) -> bool:
    return any(m.search(sql) for m in (*modul.GEFAEHRLICH, *modul.UMBAU))


@pytest.mark.parametrize(
    "sql",
    [
        'create table "public"."neu" ("id" uuid not null);',
        'alter table "public"."konten" add column "farbe" text;',
        'CREATE INDEX konten_farbe_idx ON public.konten USING btree (farbe);',
        'create policy "lesen" on "public"."neu" as permissive for select'
        " to authenticated using (true);",
        "drop policy \"alt\" on \"public\".\"konten\";",
        'create or replace function public.f() returns void language sql as $$ select 1 $$;',
    ],
)
def test_erweiterungen_laufen_durch(schema_sync: ModuleType, sql: str) -> None:
    assert not _haelt_an(schema_sync, sql)


@pytest.mark.parametrize(
    "sql",
    [
        'alter table "public"."konten" drop column "farbe";',
        'drop table "public"."alt";',
        'alter table "public"."konten" alter column "betrag" set data type numeric'
        ' using "betrag"::numeric;',
        'alter table "public"."konten" alter column "betrag" type bigint;',
        'alter table "public"."konten" rename column "a" to "b";',
        'drop sequence "public"."zaehler";',
        "truncate public.konten;",
    ],
)
def test_umbau_haelt_an(schema_sync: ModuleType, sql: str) -> None:
    assert _haelt_an(schema_sync, sql)
