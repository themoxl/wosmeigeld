"""Schemaabgleich (scripts/schema_sync.py) gegen die lokale Datenbank.

Alles laeuft in einer Transaktion, die danach verworfen wird: die Datenbank
bleibt unveraendert.
"""

from __future__ import annotations

import importlib.util
import os
import re
from collections import Counter
from pathlib import Path
from types import ModuleType

import psycopg
from psycopg import sql

_DSN = os.environ.get(
    "TEST_DIRECT_DATABASE_URL",
    "postgresql://postgres:postgres@127.0.0.1:55322/postgres",
)


def _schema_sync() -> ModuleType:
    pfad = Path(__file__).resolve().parents[3] / "scripts" / "schema_sync.py"
    spec = importlib.util.spec_from_file_location("wosmeigeld_schema_sync_abgleich", pfad)
    assert spec and spec.loader
    modul = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(modul)
    return modul


# --- Rechte -----------------------------------------------------------------

_PROBE = "public.schema_sync_rechte_probe"
_PROBE_B = "public.schema_sync_rechte_probe_b"
_PROBE_F = "public.schema_sync_rechte_probe_f()"


def _rechte(verbindung: psycopg.Connection, schema_sync: ModuleType, soll: object) -> list[str]:
    abfrage = schema_sync.rechte_abfrage(soll)
    return [
        zeile[0]
        for zeile in verbindung.execute(
            f"select anweisung from ({abfrage}) rechte order by nr"
        ).fetchall()
    ]


def test_rechteabgleich_entzieht_nur_was_der_sollstand_nicht_vergibt() -> None:
    """Eine Tabelle mit den zu breiten Vorgaberechten einer neuen Tabelle.

    Der Abgleich entzieht anon/authenticated, was das Schema nicht vergibt,
    vergibt das Fehlende, laesst eine im Sollstand nicht vorkommende Rolle
    (service_role) unberuehrt und vergibt Spaltenrechte nach einem Entzug
    auf der Tabelle neu (ein solcher Entzug nimmt sie mit). Ein zweiter
    Durchlauf findet nichts mehr.
    """
    schema_sync = _schema_sync()
    soll = schema_sync.Sollrechte(
        objekte=(("routine", _PROBE_F), ("table", _PROBE), ("table", _PROBE_B)),
        eintraege=(
            ("column", _PROBE, "a", "authenticated", "UPDATE", False),
            ("routine", _PROBE_F, "", "authenticated", "EXECUTE", False),
            ("table", _PROBE, "", "authenticated", "INSERT", False),
            ("table", _PROBE, "", "authenticated", "SELECT", False),
            ("table", _PROBE_B, "", "anon", "SELECT", False),
        ),
    )
    with psycopg.connect(_DSN) as verbindung:
        try:
            # Fester Ausgangsstand, unabhaengig von den Vorgaberechten der DB.
            verbindung.execute(
                f"create table {_PROBE} (id int, a text, b text);"
                f"create table {_PROBE_B} (id int);"
                f"create function {_PROBE_F} returns int language sql as 'select 1';"
                f"revoke all on {_PROBE}, {_PROBE_B}"
                " from public, anon, authenticated, service_role;"
                f"grant all on {_PROBE}, {_PROBE_B} to anon, authenticated, service_role;"
                f"grant select on {_PROBE} to authenticated with grant option;"
                f"grant update (b) on {_PROBE} to authenticated;"
                f"revoke all on function {_PROBE_F} from public, anon, authenticated, service_role;"
                f"grant execute on function {_PROBE_F} to public, anon, authenticated;"
                "set local search_path = pg_catalog;"
            )
            vorher_service = verbindung.execute(
                "select relacl::text from pg_class where oid = %s::regclass", (_PROBE,)
            ).fetchone()
            anweisungen = _rechte(verbindung, schema_sync, soll)
            alles = "DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE"
            assert anweisungen == [
                f"revoke {alles} on table {_PROBE} from anon;",
                f"revoke {alles} on table {_PROBE_B} from authenticated;",
                f"revoke DELETE, INSERT, REFERENCES, TRIGGER, TRUNCATE, UPDATE on table "
                f"{_PROBE_B} from anon;",
                f"revoke DELETE, REFERENCES, TRIGGER, TRUNCATE, UPDATE on table {_PROBE} "
                "from authenticated;",
                f"revoke EXECUTE on routine {_PROBE_F} from anon;",
                f"revoke EXECUTE on routine {_PROBE_F} from public;",
                f"revoke grant option for SELECT on table {_PROBE} from authenticated;",
                f"revoke UPDATE (b) on table {_PROBE} from authenticated;",
                # Der Entzug von UPDATE auf der Tabelle nimmt Spaltenrechte mit.
                f"grant UPDATE (a) on table {_PROBE} to authenticated;",
            ]
            for anweisung in anweisungen:
                verbindung.execute(anweisung)

            def darf(rolle: str, objekt: str, recht: str) -> bool:
                return bool(
                    verbindung.execute(
                        "select has_table_privilege(%s, %s, %s)", (rolle, objekt, recht)
                    ).fetchone()[0]  # type: ignore[index]
                )

            assert darf("authenticated", _PROBE, "SELECT")
            assert darf("authenticated", _PROBE, "INSERT")
            assert not darf("authenticated", _PROBE, "SELECT WITH GRANT OPTION")
            assert not darf("authenticated", _PROBE, "UPDATE")
            assert not darf("authenticated", _PROBE, "DELETE")
            assert not darf("anon", _PROBE, "SELECT")
            assert darf("anon", _PROBE_B, "SELECT")
            assert not darf("anon", _PROBE_B, "INSERT")
            spalten = verbindung.execute(
                "select has_column_privilege('authenticated', %s, 'a', 'UPDATE'),"
                " has_column_privilege('authenticated', %s, 'b', 'UPDATE')",
                (_PROBE, _PROBE),
            ).fetchone()
            assert spalten == (True, False)
            ausfuehren = verbindung.execute(
                "select has_function_privilege('authenticated', %s, 'EXECUTE'),"
                " has_function_privilege('anon', %s, 'EXECUTE'),"
                " exists (select 1 from aclexplode((select proacl from pg_proc"
                "         where oid = %s::regprocedure)) e where e.grantee = 0)",
                (_PROBE_F, _PROBE_F, _PROBE_F),
            ).fetchone()
            assert ausfuehren == (True, False, False)
            # service_role kommt im Sollstand nicht vor: unberuehrt.
            nachher_service = verbindung.execute(
                "select relacl::text from pg_class where oid = %s::regclass", (_PROBE,)
            ).fetchone()
            assert vorher_service and nachher_service
            assert "service_role=arwdDxt/" in vorher_service[0]
            assert "service_role=arwdDxt/" in nachher_service[0]
            assert _rechte(verbindung, schema_sync, soll) == []
        finally:
            verbindung.rollback()


# --- Stammdaten ---------------------------------------------------------------


def _inhalt(verbindung: psycopg.Connection, tabelle: str) -> Counter[str]:
    # updated_at setzen manche Stammdaten bei jedem Lauf neu (now()); das ist
    # kein geaenderter Inhalt.
    abfrage = sql.SQL("select (to_jsonb(t) - 'updated_at')::text from {} t").format(
        sql.Identifier(tabelle)
    )
    return Counter(zeile[0] for zeile in verbindung.execute(abfrage).fetchall())


def _tabelle(anweisung: str) -> str:
    treffer = re.match(r"insert into (\w+)", anweisung)
    assert treffer, anweisung
    return treffer.group(1)


def _haushaltstabellen(verbindung: psycopg.Connection, tabellen: list[str]) -> set[str]:
    zeilen = verbindung.execute(
        "select table_name from information_schema.columns where table_schema = 'public' "
        "and column_name = 'household_id' and table_name = any(%s)",
        (tabellen,),
    ).fetchall()
    return {zeile[0] for zeile in zeilen}


def _abweichung(vorher: Counter[str], nachher: Counter[str], *, ergaenzen: bool) -> str:
    weg = list((vorher - nachher).elements())[:3]
    neu = [] if ergaenzen else list((nachher - vorher).elements())[:3]
    return "\n".join(
        [*(f"  - {zeile[:400]}" for zeile in weg), *(f"  + {zeile[:400]}" for zeile in neu)]
    )


def test_erneut_eingespielte_stammdaten_aendern_keine_zeile() -> None:
    """Der Abgleich spielt bei jedem Lauf alle `insert into` erneut ein.

    Auf einer Datenbank im Stand der Schemadatei darf das keine vorhandene
    Zeile aendern oder entfernen - verglichen wird der volle Inhalt jeder
    Tabelle, in die eine solche Anweisung schreibt. Globale Stammdaten (ohne
    household_id) duerfen auch keine neuen Zeilen bekommen. In
    Haushaltstabellen fuellen Nachtraege bewusst Luecken (z. B. der
    Betragsverlauf fuer Vertraege ohne Verlauf); neue Zeilen sind dort
    erlaubt. Setzte ein spaeteres UPDATE der Schemadatei einen Wert,
    den eine Stammdatenanweisung davor anders traegt, kaeme der alte Wert bei
    jedem Abgleich zurueck (so geschehen mit der Reihenfolge der v2-Gruppen
    Finanzen/Transfers). Alles in einer Transaktion, die verworfen wird; der
    gleichbleibende Lesestand haelt parallel laufende Tests heraus.
    """
    schema_sync = _schema_sync()
    stammdaten = schema_sync.top_level_inserts(schema_sync.SCHEMA.read_text(encoding="utf-8"))
    assert stammdaten, "keine Stammdatenanweisungen gefunden"
    tabellen = sorted({_tabelle(anweisung) for anweisung in stammdaten})
    with psycopg.connect(_DSN) as verbindung:
        verbindung.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
        try:
            haushalt = _haushaltstabellen(verbindung, tabellen)
            vorher = {tabelle: _inhalt(verbindung, tabelle) for tabelle in tabellen}
            verbindung.execute(schema_sync.stammdaten_sql(stammdaten))
            nachher = {tabelle: _inhalt(verbindung, tabelle) for tabelle in tabellen}
        finally:
            verbindung.rollback()
    abweichungen = {
        tabelle: text
        for tabelle in tabellen
        if (
            text := _abweichung(
                vorher[tabelle], nachher[tabelle], ergaenzen=tabelle in haushalt
            )
        )
    }
    assert not abweichungen, "Erneutes Einspielen aendert Zeilen:\n" + "\n".join(
        f"{tabelle}:\n{text}" for tabelle, text in abweichungen.items()
    )
