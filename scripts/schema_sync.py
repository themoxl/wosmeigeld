"""Zieht eine bestehende Datenbank auf den Stand von 0001_schema.sql nach.

WARUM ES DAS BRAUCHT
--------------------
`supabase/migrations/0001_schema.sql` ist die eine Wahrheit ueber das Schema und
wird direkt bearbeitet (keine nummerierten Migrationen in der Entwicklungsphase).
Fuer eine LEERE Datenbank genuegt das. Eine bestehende Installation laesst sich
damit aber nicht nachziehen: die Datei LEGT AN, sie aendert nicht. `create table
contracts` auf eine Datenbank, in der es die Tabelle schon gibt, ist ein Fehler -
kein "ist ja schon da". Genau daran bleibt jede laufende Installation haengen:
sie faellt Tabelle um Tabelle zurueck, ohne dass es dabei auffaellt.

Ueberall `if not exists` zu ergaenzen loest es nur halb: neue TABELLEN kaemen
durch, neue SPALTEN in bestehenden Tabellen nicht - `create table if not exists`
ueberspringt die Tabelle als Ganzes. Der Drift waere dann unsichtbar statt
sichtbar, also schlimmer.

WIE ES STATTDESSEN GEHT
-----------------------
Vergleichen statt nochmal anlegen:

  1. Eine Wegwerf-Datenbank aus 0001_schema.sql aufbauen - das ist der Sollstand.
  2. Den Iststand der Zieldatenbank als Schema-Abzug holen und in eine zweite
     Wegwerf-Datenbank laden.
  3. Die beiden vergleichen (migra) - das Ergebnis ist genau die Differenz.
  4. Die Rechte vergleichen (grant/revoke, siehe DIE RECHTE).
  5. Beides anzeigen und auf Datenverlust pruefen.
  6. Erst mit --apply: sichern, anwenden, Stammdaten nachziehen, gegenpruefen.

Der Vergleich erwischt fehlende Tabellen, fehlende Spalten, geaenderte Indizes,
Bedingungen, Zugriffsregeln und Rechte gleichermassen. Die Schemadatei selbst muss
dafuer nichts koennen ausser eine leere Datenbank aufbauen - was sie ohnehin tut.

DIE RECHTE
----------
migra vergleicht keine Rechte. Eine Tabelle, die der Abgleich neu anlegt, bekaeme
sonst die Vorgaberechte der Zieldatenbank (bei Supabase: alles fuer anon und
authenticated) statt der Rechte, die die Schemadatei nach ihrem `create table`
per grant/revoke setzt - eine nur lesbare Historie waere dann beschreibbar.
`migra --with-privileges` taugt dafuer nicht: der Iststand wird als Abzug in eine
Wegwerf-Datenbank geladen, und deren Vorgaberechte haengen an jedes Objekt
Rechte an, die es auf dem Ziel nicht gibt (falsche Unterschiede, und echte
fehlende Rechte fielen nicht auf).

Deshalb ein eigener Abgleich. Der Sollstand liefert fuer jede Tabelle, Sicht,
Sequenz, Spalte und Funktion in public die Rechte - ohne die des Besitzers und
ohne Objekte von Erweiterungen. Eine Abfrage vergleicht sie mit dem Stand einer
Datenbank und erzeugt ausschliesslich grant/revoke:

  - entzogen wird nur, was der Sollstand NICHT vergibt, und nur Rollen, die im
    Sollstand vorkommen (plus PUBLIC). Andere Rollen bleiben unberuehrt;
  - vergeben wird nichts: der Abgleich erweitert nie Rechte. Ausnahme sind
    Spaltenrechte, die ein Entzug auf der Tabelle mitnimmt - die kommen
    wieder dazu. Der Sollstand entsteht im Supabase-Abbild und traegt dessen
    breite Vorgaberechte (alles fuer anon, authenticated und service_role);
    eine Installation, die sparsamer eingerichtet ist, soll das bleiben.
    Was die App braucht, vergibt die Schemadatei ohnehin ueber ihre eigenen
    Vorgaberechte (authenticated: lesen, schreiben, ausfuehren) - neue
    Tabellen und Funktionen bekommen es beim Anlegen.

Die Vorschau entsteht auf der Kopie des Iststands, nachdem dort der
Strukturunterschied eingespielt wurde (neue Tabellen bekommen dabei dieselben
Vorgaberechte wie auf dem Ziel - der Abzug bringt sie mit). Beim Anwenden
rechnet dieselbe Abfrage in DERSELBEN Transaktion nach dem Strukturunterschied
auf der Zieldatenbank selbst noch einmal und fuehrt das Ergebnis aus: massgeblich
ist der echte Stand, nicht die Kopie. Die Gegenpruefung fragt das Ziel direkt.
Auch bei --nur-erweitern laufen die Rechte mit - ein Entzug nimmt nur zurueck,
was die Schemadatei gar nicht vergibt.

DIE STAMMDATEN
--------------
Alle dreissig `insert into`-Anweisungen der Schemadatei sind wiederholbar: jede
hat entweder `on conflict` oder einen `not exists`-Filter. Sie laufen deshalb
nach dem Strukturabgleich einfach mit und fuellen neue Katalogtabellen
(Versicherungssparten, Kategorievorlagen, Foerderprogramme). Das wird beim Lauf
nachgeprueft, statt es zu glauben - siehe _pruefe_stammdaten_wiederholbar.

DATENERHALTENDE VORSTUFEN
-------------------------
Manche Aenderungen sieht ein Strukturvergleich falsch: eine umbenannte Spalte
erscheint als "drop column" + "add column" (der Wert ginge verloren), ein neues
"not null" scheitert an leeren Zellen, die die Schemadatei vorher fuellt. Solche
Bloecke stehen in 0001_schema.sql zwischen

    -- schema_sync: vorstufe <Grund>
    ...
    -- schema_sync: ende

Sie muessen wiederholbar sein. Der Abgleich spielt sie VOR dem Vergleich in die
Kopie des Iststands ein (der Unterschied zeigt also den Stand danach) und beim
Anwenden in DERSELBEN Transaktion vor dem Unterschied. Scheitert etwas, bleibt
die Datenbank unveraendert.

NUR ERWEITERN (fuer den Update-Dienst)
--------------------------------------
Mit --nur-erweitern laeuft nur, was keine Daten anfassen kann: neue Tabellen,
Spalten, Indizes, Funktionen, Zugriffsregeln, Rechte. Sobald der Unterschied (vor den
Vorstufen betrachtet) etwas loeschen, umbenennen oder einen Spaltentyp aendern
wuerde, endet der Lauf mit Exitcode 3 und aendert nichts - dann muss ein Mensch
entscheiden. Genau so ruft infra/update/ den Abgleich bei automatischen Updates
auf.

AUFRUF
------
    python scripts/schema_sync.py --target local
    python scripts/schema_sync.py --db-container <name> --apply
    python scripts/schema_sync.py --db-container <name> --apply --nur-erweitern \
        --backup-dir /pfad/zu/sicherungen --netz <docker-netz>

--target local meint die Datenbank von `supabase start`. --db-container nennt
einen beliebigen Postgres-Container auf demselben Docker-Host (z. B. den einer
selbst betriebenen Installation). --netz laesst die Wegwerf-Datenbanken in
einem eigenen Docker-Netz laufen statt auf Ports des Hosts - noetig, wenn der
Abgleich selbst in einem Container laeuft.

Ohne --apply wird nichts geaendert. Exitcodes: 0 = auf Stand bzw. angewendet,
1 = Fehler, 3 = braucht eine Entscheidung (nichts geaendert).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import NamedTuple

REPO = Path(__file__).resolve().parents[1]
SCHEMA = Path(
    os.environ.get("SCHEMA_SYNC_SCHEMA", REPO / "supabase" / "migrations" / "0001_schema.sql")
)
TOOL_VENV = REPO / "scripts" / ".venv-schema"
# Dasselbe Abbild wie die Datenbank einer selbst betriebenen Installation: ein
# anderer Postgres-Hauptstand haette andere Vorgabewerte und produzierte
# Unterschiede, die es in Wahrheit nicht gibt.
PG_IMAGE = os.environ.get("SCHEMA_SYNC_PG_IMAGE", "supabase/postgres:15.8.1.085")
REF_CONTAINER = "finanzplaner-schema-soll"
IST_CONTAINER = "finanzplaner-schema-ist"
_ARBEIT = Path(os.environ.get("TEMP", "/tmp")) / "finanzplaner-schema-sync"
# Datenbankcontainer von `supabase start` (Projekt-ID aus supabase/config.toml).
LOKALER_CONTAINER = "supabase_db_Finanzplaner"
REF_PORT = 55440
IST_PORT = 55441

# Anweisungen, die Daten vernichten koennen. Sie brechen den Lauf ab, statt
# stillschweigend mitzulaufen - ein Schemaabgleich soll ein Schema angleichen
# und nicht nebenbei eine Spalte leeren.
GEFAEHRLICH = (
    re.compile(r"\bdrop\s+column\b", re.I),
    re.compile(r"^\s*drop\s+table\b", re.I | re.M),
    re.compile(r"^\s*truncate\b", re.I | re.M),
    re.compile(r"\bdrop\s+schema\b", re.I),
)

# Zusaetzlich verboten bei --nur-erweitern: alles, was bestehende Daten
# umbaut oder alten Code aussperrt (ein Rueckweg auf die vorige Version muss
# mit dem neuen Schema weiterlaufen koennen).
UMBAU = (
    re.compile(r"\balter\s+column\s+\S+\s+(set\s+data\s+)?type\b", re.I),
    re.compile(r"\brename\b", re.I),
    re.compile(r"^\s*drop\s+(sequence|type)\b", re.I | re.M),
    re.compile(r"^\s*(delete\s+from|update)\s", re.I | re.M),
)

# Ein Funktionsrumpf in Dollar-Quotes ($$ ... $$, $function$ ... $function$).
_FUNKTIONSRUMPF = re.compile(r"\$(\w*)\$.*?\$\1\$", re.S)


def treffende_muster(sql: str, muster: tuple[re.Pattern[str], ...]) -> list[str]:
    """Die Muster, die im Unterschied ausserhalb von Funktionsruempfen greifen.

    Ein Rumpf laeuft erst beim Aufruf der Funktion, nicht beim Einspielen: ein
    `delete from` in einer neuen Aufraeum-Triggerfunktion loescht beim Abgleich
    nichts und darf --nur-erweitern nicht anhalten. Nur fuer den Unterschied
    von migra - der enthaelt keine DO-Bloecke. Vorstufen werden ungekuerzt
    geprueft, ihre DO-Bloecke laufen sofort.
    """
    sichtbar = _FUNKTIONSRUMPF.sub("$$", sql)
    return [m.pattern for m in muster if m.search(sichtbar)]


EXIT_ENTSCHEIDUNG = 3


def lauf(cmd: list[str], **kw: object) -> subprocess.CompletedProcess[str]:
    # encoding/errors ausdruecklich: unter Windows liest subprocess sonst mit
    # cp1252 und bricht an jedem Umlaut ab, den psql ausgibt.
    return subprocess.run(  # type: ignore[call-overload]
        cmd, capture_output=True, encoding="utf-8", errors="replace", **kw
    )


def docker(*args: str, check: bool = True) -> str:
    ergebnis = lauf(["docker", *args])
    if check and ergebnis.returncode != 0:
        raise SystemExit(f"docker {' '.join(args)} fehlgeschlagen:\n{ergebnis.stderr}")
    return ergebnis.stdout


class Ziel:
    """Die Zieldatenbank: ein Postgres-Container auf diesem Docker-Host."""

    def __init__(self, container: str, name: str) -> None:
        self.container = container
        self.name = name

    def abzug(self, nach: Path) -> None:
        ergebnis = lauf([
            "docker", "exec", self.container,
            "pg_dump", "-U", "postgres", "-d", "postgres",
            "--schema-only", "--schema=public",
        ])
        if ergebnis.returncode != 0:
            raise SystemExit(f"Abzug von {self.name} fehlgeschlagen:\n{ergebnis.stderr[-2000:]}")
        nach.write_text(ergebnis.stdout, encoding="utf-8")

    def anwenden(self, sql: str) -> str:
        ergebnis = subprocess.run(
            ["docker", "exec", "-i", self.container, "psql", "-U", "postgres",
             "-d", "postgres", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-q"],
            capture_output=True, encoding="utf-8", errors="replace", input=sql,
        )
        if ergebnis.returncode != 0:
            raise SystemExit(f"Anwenden fehlgeschlagen:\n{ergebnis.stderr[-2000:]}")
        return ergebnis.stdout

    def sichern(self, verzeichnis: Path) -> Path:
        """Vollstaendiger Abzug des Schemas public (Struktur und Daten).

        Eingespielt wird er bei Bedarf mit
        `pg_restore --clean --if-exists --single-transaction` (infra/update tut
        das beim Rueckweg automatisch).
        """
        stempel = time.strftime("%Y%m%d-%H%M%S")
        verzeichnis.mkdir(parents=True, exist_ok=True)
        ziel = verzeichnis / f"vor-schema-{stempel}.dump"
        drinnen = f"/tmp/vor-schema-{stempel}.dump"
        docker("exec", self.container, "pg_dump", "-U", "postgres", "-d", "postgres",
               "--schema=public", "-Fc", "-f", drinnen)
        docker("cp", f"{self.container}:{drinnen}", str(ziel))
        docker("exec", self.container, "rm", "-f", drinnen, check=False)
        return ziel


# ---------------------------------------------------------------------------
# Wegwerf-Datenbanken
# ---------------------------------------------------------------------------


_NETZ: str | None = None


def _verbindung(name: str, port: int) -> str:
    """Adresse einer Wegwerf-Datenbank fuer migra."""
    if _NETZ:
        return f"postgresql+psycopg2://postgres:postgres@{name}:5432/postgres"
    return f"postgresql+psycopg2://postgres:postgres@127.0.0.1:{port}/postgres"


def _einrichtung_fertig(name: str) -> bool:
    """Hat der Einstiegspunkt des Postgres-Abbilds die Ersteinrichtung beendet?

    Der offizielle Einstiegspunkt (auch im Supabase-Abbild) schreibt nach dem
    letzten Einrichtungsskript "PostgreSQL init process complete" ins Log und
    startet erst danach den endgueltigen Server.
    """
    protokoll = subprocess.run(
        ["docker", "logs", name], capture_output=True, encoding="utf-8", errors="replace"
    )
    return "init process complete" in (protokoll.stdout or "") + (protokoll.stderr or "")


def _starte_wegwerf(name: str, port: int) -> None:
    docker("rm", "-f", name, check=False)
    erreichbar = ["--network", _NETZ] if _NETZ else ["-p", f"{port}:5432"]
    docker(
        "run", "-d", "--name", name, "-e", "POSTGRES_PASSWORD=postgres",
        *erreichbar, PG_IMAGE,
    )
    # Bewusst eine echte Abfrage statt pg_isready: das Supabase-Abbild faehrt
    # den Server waehrend der Einrichtung zwischendurch herunter und wieder
    # hoch. pg_isready meldet dazwischen "bereit", und der naechste Befehl
    # findet dann keinen Socket mehr. Zwei erfolgreiche Abfragen hintereinander
    # reichten nicht immer - der Neustart kam gelegentlich erst danach. Deshalb:
    # der Server gilt erst als bereit, wenn seine Startzeit ueber mehrere
    # Abfragen hinweg gleich bleibt, er also nicht gerade neu gestartet wurde.
    #
    # Das allein reicht auf langsamen Geraeten nicht: die Einrichtungsskripte
    # laufen in einem vorlaeufigen Server, der auf einer Zwei-Kern-NAS gut eine
    # halbe Minute mit gleicher Startzeit laeuft, bevor er fuer den endgueltigen
    # Start herunterfaehrt. Deshalb zaehlt die Startzeit erst, wenn der
    # Einstiegspunkt des Abbilds das Ende der Einrichtung gemeldet hat.
    startzeit = ""
    gleich = 0
    for _ in range(300):
        if not _einrichtung_fertig(name):
            gleich = 0
            time.sleep(1.5)
            continue
        abfrage = _psql(name, "-t", "-A", "-c", "select pg_postmaster_start_time()")
        if abfrage.returncode == 0 and abfrage.stdout.strip():
            jetzt = abfrage.stdout.strip()
            gleich = gleich + 1 if jetzt == startzeit else 1
            startzeit = jetzt
            if gleich >= 4:
                break
        else:
            gleich = 0
        time.sleep(1.5)
    else:
        raise SystemExit(f"Wegwerf-Datenbank {name} wurde nicht bereit.")

    # Das Supabase-Abbild bringt Ereignis-Trigger mit (pg_graphql, PostgREST,
    # pg_cron), die bei JEDER Schemaaenderung mitlaufen. Beim Einspielen von
    # zehntausend Zeilen DDL brechen sie ab ("could not open relation with OID
    # ...", weil pg_graphql seinen eigenen Zaehler waehrenddessen neu aufbaut).
    # Fuer eine Wegwerf-Datenbank, die nur als Vergleichsstand dient, haben sie
    # keinen Zweck - der Vergleich sieht ohnehin nur das Schema 'public'.
    _psql(
        name, "-q", "-c",
        "do $$ declare t record; begin "
        "  for t in select evtname from pg_event_trigger loop "
        "    execute format('drop event trigger if exists %I', t.evtname); "
        "  end loop; end $$;",
    )


def _psql(container: str, *args: str, eingabe: str | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", "exec", "-i", container, "psql", "-U", "postgres", "-d", "postgres", *args],
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        input=eingabe,
    )


def _lade_datei(container: str, datei: Path, stop_bei_fehler: bool) -> None:
    # Zeilenenden vereinheitlichen, BEVOR die Datei in die Datenbank geht.
    # Postgres speichert Funktionsruempfe als Text, samt der Wagenrueckläufe aus
    # einer CRLF-Datei - und 0001_schema.sql ist CRLF. Der Vergleich meldete
    # daraufhin fuenf Funktionen als "unterschiedlich", die sich nur in
    # unsichtbaren Zeichen unterschieden, und wurde nie sauber.
    inhalt = datei.read_bytes().replace(b"\r\n", b"\n")
    normalisiert = _ARBEIT / f"laden-{container}.sql"
    normalisiert.parent.mkdir(parents=True, exist_ok=True)
    normalisiert.write_bytes(inhalt)
    docker("cp", str(normalisiert), f"{container}:/tmp/laden.sql")
    args = ["-q", "-f", "/tmp/laden.sql"]
    if stop_bei_fehler:
        args = ["-v", "ON_ERROR_STOP=1", *args]
    ergebnis = _psql(container, *args)
    if stop_bei_fehler and ergebnis.returncode != 0:
        raise SystemExit(f"Laden in {container} fehlgeschlagen:\n{ergebnis.stderr[-2000:]}")
    if not stop_bei_fehler:
        # Der Abzug des Iststands laeuft ohne ON_ERROR_STOP, weil er Dinge
        # enthaelt, die es in der Wegwerf-Datenbank schon gibt. Jeder ANDERE
        # Fehler heisst aber: die Kopie ist unvollstaendig, und der Vergleich
        # meldete Unterschiede, die es nicht gibt (so geschehen mit den
        # Trigramm-Indizes - der Abgleich wollte sie auf dem Ziel ein zweites
        # Mal anlegen und scheiterte). Deshalb laut statt still.
        fehler = [
            zeile
            for zeile in ergebnis.stderr.splitlines()
            if "ERROR:" in zeile and not any(m.search(zeile) for m in _ERWARTETE_LADEFEHLER)
        ]
        if fehler:
            raise SystemExit(
                f"Laden in {container} unvollstaendig - die Kopie taugt nicht zum Vergleich:\n  "
                + "\n  ".join(fehler[:20])
            )


# Fehler beim Laden eines Abzugs, die nichts ueber den Iststand aussagen.
_ERWARTETE_LADEFEHLER = (
    re.compile(r'schema "public" already exists'),
    # Neuere Supabase-Staende legen Vorgaberechte fuer ihre Verwaltungsrolle
    # an ("alter default privileges for role supabase_admin ..."). Die
    # Wegwerf-Datenbank darf das als "postgres" nicht nachstellen; fuer den
    # Vergleich der Tabellen, Spalten und Regeln spielen sie keine Rolle.
    re.compile(r'must be member of role "supabase_admin"'),
)


def _erweiterungen_fuer_abzug(container: str) -> None:
    """Die Erweiterungen, die der Abzug voraussetzt, im Schema public anlegen.

    Der Abzug bringt sie nicht mit, seine Indizes brauchen sie aber
    (public.gin_trgm_ops). Das Supabase-Abbild startet den Server waehrend der
    Einrichtung noch einmal neu; ein einzelner Versuch kann genau in diesen
    Neustart fallen und ging dann still verloren. Deshalb: wiederholen, bis
    die Erweiterung nachweislich in public liegt.
    """
    for _ in range(60):
        _psql(
            container, "-q", "-c",
            "create extension if not exists pg_trgm with schema public; "
            "create extension if not exists pgcrypto with schema public;",
        )
        lage = _psql(
            container, "-t", "-A", "-c",
            "select n.nspname from pg_extension e join pg_namespace n "
            "on n.oid = e.extnamespace where e.extname = 'pg_trgm'",
        )
        if lage.returncode == 0 and lage.stdout.strip() == "public":
            return
        time.sleep(1)
    raise SystemExit(f"pg_trgm liess sich in {container} nicht im Schema public anlegen.")


def _tabellenzahl(container: str) -> int:
    ergebnis = _psql(
        container, "-t", "-c",
        "select count(*) from information_schema.tables where table_schema='public'",
    )
    return int(ergebnis.stdout.strip() or 0)


# ---------------------------------------------------------------------------
# Rechte (siehe DIE RECHTE im Kopf)
# ---------------------------------------------------------------------------


# Die Objekte in public und ihre Rechte, eine Zeile je (Objekt, Rolle, Recht).
# Dieselbe Beschreibung dient dem Sollstand und jeder Vergleichsdatenbank;
# nur so sind die Namen auf beiden Seiten gleich geschrieben. Funktionen
# heissen nach regprocedure - mit search_path = pg_catalog voll qualifiziert.
_RECHTE_OBJEKTE = """
objekte as (
  select case when c.relkind = 'S' then 'sequence' else 'table' end as art,
         format('%I.%I', n.nspname, c.relname) as objekt, '' as spalte,
         c.relowner as besitzer,
         coalesce(c.relacl, acldefault(
           (case when c.relkind = 'S' then 's' else 'r' end)::"char", c.relowner)) as acl
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
     and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass
                       and d.objid = c.oid and d.deptype = 'e')
  union all
  select 'column', format('%I.%I', n.nspname, c.relname), quote_ident(a.attname),
         c.relowner, a.attacl
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
     and a.attnum > 0 and not a.attisdropped
     and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass
                       and d.objid = c.oid and d.deptype = 'e')
  union all
  select 'routine', p.oid::regprocedure::text, '', p.proowner,
         coalesce(p.proacl, acldefault('f'::"char", p.proowner))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass
                       and d.objid = p.oid and d.deptype = 'e')
),
eintraege as (
  select o.art, o.objekt, o.spalte,
         case when e.grantee = 0 then 'public' else e.grantee::regrole::text end as empfaenger,
         e.privilege_type as recht, e.is_grantable as weitergabe
    from objekte o cross join lateral aclexplode(o.acl) e
   where e.grantee <> o.besitzer
)"""

_SOLLRECHTE_ABFRAGE = (
    "set search_path = pg_catalog;\n"
    f"with {_RECHTE_OBJEKTE}\n"
    "select json_build_array('o', art, objekt)::text from objekte where art <> 'column'\n"
    "union all\n"
    "select json_build_array('e', art, objekt, spalte, empfaenger, recht, weitergabe)::text\n"
    "  from eintraege;\n"
)

# Mehr als grant/revoke erzeugt der Rechteabgleich nie; alles andere bricht ab.
RECHTE_ANWEISUNG = re.compile(r"^(grant|revoke) [^;]*;$")


class Sollrechte(NamedTuple):
    """Die Rechte des Sollstands.

    `objekte`: (Art, Objekt) jeder verwalteten Tabelle, Sequenz und Funktion -
    auch ohne ein einziges Recht, damit Ueberzaehliges dort auffaellt.
    `eintraege`: (Art, Objekt, Spalte, Rolle, Recht, mit Weitergabe); Spalte ist
    nur bei Art 'column' gesetzt, sonst ''. Ein NamedTuple statt einer
    dataclass: Tests laden dieses Skript per importlib, ohne es in
    sys.modules einzutragen - daran scheitert @dataclass.
    """

    objekte: tuple[tuple[str, str], ...]
    eintraege: tuple[tuple[str, str, str, str, str, bool], ...]


def lies_sollrechte(ausgabe: str) -> Sollrechte:
    """Die Ausgabe von _SOLLRECHTE_ABFRAGE (eine JSON-Zeile je Objekt/Recht)."""
    objekte: list[tuple[str, str]] = []
    eintraege: list[tuple[str, str, str, str, str, bool]] = []
    for zeile in ausgabe.splitlines():
        if not zeile.strip():
            continue
        werte = json.loads(zeile)
        if werte[0] == "o":
            objekte.append((werte[1], werte[2]))
        else:
            art, objekt, spalte, empfaenger, recht, weitergabe = werte[1:]
            eintraege.append((art, objekt, spalte, empfaenger, recht, bool(weitergabe)))
    return Sollrechte(tuple(sorted(set(objekte))), tuple(sorted(set(eintraege))))


def sollrechte(container: str) -> Sollrechte:
    ergebnis = _psql(container, "-v", "ON_ERROR_STOP=1", "-q", "-t", "-A",
                     eingabe=_SOLLRECHTE_ABFRAGE)
    if ergebnis.returncode != 0:
        raise SystemExit(f"Sollrechte nicht lesbar:\n{ergebnis.stderr[-2000:]}")
    soll = lies_sollrechte(ergebnis.stdout)
    if not soll.objekte:
        raise SystemExit("Der Sollstand meldet keine Objekte in public - kein Rechteabgleich.")
    return soll


def _literal(wert: str | bool) -> str:
    if isinstance(wert, bool):
        return "true" if wert else "false"
    return "'" + wert.replace("'", "''") + "'"


def _werte(zeilen: tuple[tuple[str | bool, ...], ...], spalten: str, leer: str) -> str:
    if not zeilen:
        return f"{spalten} as (select {leer} where false)"
    werte = ",\n  ".join("(" + ", ".join(_literal(w) for w in zeile) + ")" for zeile in zeilen)
    return f"{spalten} as (values\n  {werte})"


def rechte_abfrage(soll: Sollrechte) -> str:
    """Abfrage, die auf einer Datenbank die noetigen grant/revoke liefert.

    Spalten des Ergebnisses: nr, anweisung. Voraussetzung: search_path =
    pg_catalog (Namen der Funktionen). Die Reihenfolge zaehlt: erst entziehen,
    dann vergeben, jeweils Tabelle vor Spalte - ein Entzug auf der Tabelle
    nimmt die Spaltenrechte derselben Art mit (llm_calls: UPDATE auf der
    Tabelle weg, dann UPDATE auf drei Spalten). Deshalb werden die
    Spaltenrechte einer so entzogenen Art vollstaendig neu vergeben.

    Entzogen wird nur, was nicht im Sollstand steht, und nur bei Rollen, die
    im Sollstand vorkommen (plus PUBLIC). Vergeben werden nur die
    Spaltenrechte, die ein solcher Entzug auf der Tabelle mitnimmt - sonst
    nichts (siehe DIE RECHTE). Objekte, die es auf der Datenbank (noch) nicht
    gibt, bleiben aussen vor - die meldet der Strukturvergleich.
    """
    soll_werte = _werte(
        soll.eintraege,
        "soll(art, objekt, spalte, empfaenger, recht, weitergabe)",
        "''::text, ''::text, ''::text, ''::text, ''::text, false",
    )
    bekannt_werte = _werte(soll.objekte, "bekannt(art, objekt)", "''::text, ''::text")
    return f"""with {soll_werte},
{bekannt_werte},
verwaltet as (select empfaenger from soll union select 'public'),
{_RECHTE_OBJEKTE},
vorhanden as (
  select o.art, o.objekt, o.spalte from objekte o
    join bekannt b on b.objekt = o.objekt
     and b.art = case when o.art = 'column' then 'table' else o.art end
),
ist as (
  select e.* from eintraege e join vorhanden using (art, objekt, spalte)
   where e.empfaenger in (select empfaenger from verwaltet)
),
ziel as (select s.* from soll s join vorhanden using (art, objekt, spalte)),
weg as (
  select i.art, i.objekt, i.spalte, i.empfaenger, i.recht from ist i
   where not exists (select 1 from ziel z
                      where (z.art, z.objekt, z.spalte, z.empfaenger, z.recht)
                          = (i.art, i.objekt, i.spalte, i.empfaenger, i.recht))
),
weitergabe_weg as (
  select i.art, i.objekt, i.spalte, i.empfaenger, i.recht
    from ist i join ziel z using (art, objekt, spalte, empfaenger, recht)
   where i.weitergabe and not z.weitergabe
),
tabelle_weg as (
  select objekt, empfaenger, recht from weg where art = 'table'
  union
  select objekt, empfaenger, recht from weitergabe_weg where art = 'table'
),
-- Nur das: der Entzug auf der Tabelle nimmt diese Spaltenrechte mit - neu
-- vergeben. Sonst erweitert der Abgleich keine Rechte.
dazu as (
  select z.art, z.objekt, z.spalte, z.empfaenger, z.recht, z.weitergabe from ziel z
   where z.art = 'column' and exists (
            select 1 from tabelle_weg t
             where (t.objekt, t.empfaenger, t.recht) = (z.objekt, z.empfaenger, z.recht))
),
anweisungen(stufe, text) as (
  select 1, format('revoke %s on %s %s from %s',
                   string_agg(recht, ', ' order by recht), art, objekt, empfaenger)
    from weg where art <> 'column' group by art, objekt, empfaenger
  union all
  select 2, format('revoke grant option for %s on %s %s from %s',
                   string_agg(recht, ', ' order by recht), art, objekt, empfaenger)
    from weitergabe_weg where art <> 'column' group by art, objekt, empfaenger
  union all
  select 3, format('revoke %s (%s) on table %s from %s',
                   recht, string_agg(spalte, ', ' order by spalte), objekt, empfaenger)
    from weg where art = 'column' group by objekt, empfaenger, recht
  union all
  select 4, format('revoke grant option for %s (%s) on table %s from %s',
                   recht, string_agg(spalte, ', ' order by spalte), objekt, empfaenger)
    from weitergabe_weg where art = 'column' group by objekt, empfaenger, recht
  union all
  select 5, format('grant %s (%s) on table %s to %s%s',
                   recht, string_agg(spalte, ', ' order by spalte), objekt, empfaenger,
                   case when weitergabe then ' with grant option' else '' end)
    from dazu where art = 'column' group by objekt, empfaenger, recht, weitergabe
)
select row_number() over (order by stufe, text collate "C") as nr, text || ';' as anweisung
  from anweisungen"""


def _pruefe_rechte_anweisungen(anweisungen: list[str]) -> list[str]:
    fremd = [a for a in anweisungen if not RECHTE_ANWEISUNG.match(a)]
    if fremd:
        raise SystemExit(
            "Der Rechteabgleich lieferte etwas anderes als grant/revoke:\n  "
            + "\n  ".join(fremd[:10])
        )
    return anweisungen


def rechte_anweisungen(container: str, soll: Sollrechte) -> list[str]:
    """Die grant/revoke, die `container` auf die Sollrechte braechten (nur lesend)."""
    abfrage = (
        "set search_path = pg_catalog;\n"
        f"select anweisung from ({rechte_abfrage(soll)}) rechte order by nr;\n"
    )
    ergebnis = _psql(container, "-v", "ON_ERROR_STOP=1", "-q", "-t", "-A", eingabe=abfrage)
    if ergebnis.returncode != 0:
        raise SystemExit(f"Rechtevergleich auf {container} gescheitert:\n{ergebnis.stderr[-2000:]}")
    return _pruefe_rechte_anweisungen(
        [zeile for zeile in ergebnis.stdout.splitlines() if zeile.strip()]
    )


def rechte_block(soll: Sollrechte) -> str:
    """SQL fuer die Anwende-Transaktion, nach dem Strukturunterschied.

    Rechnet auf dem dann aktuellen Stand der Zieldatenbank, gibt die
    Anweisungen aus (fuer das Protokoll) und fuehrt sie aus (psql \\gexec).
    Laeuft in derselben Transaktion wie der Unterschied: scheitert eine
    Anweisung, bleibt alles beim Alten.
    """
    return (
        "set local search_path = pg_catalog;\n"
        "create temp table schema_sync_rechte on commit drop as\n"
        f"{rechte_abfrage(soll)};\n"
        "\\pset tuples_only on\n"
        "\\pset format unaligned\n"
        "select anweisung from schema_sync_rechte order by nr;\n"
        "select anweisung from schema_sync_rechte order by nr \\gexec\n"
    )


# ---------------------------------------------------------------------------
# Stammdaten
# ---------------------------------------------------------------------------


VORSTUFE_ANFANG = re.compile(r"^\s*--\s*schema_sync:\s*vorstufe\b\s*(.*)$", re.I)
VORSTUFE_ENDE = re.compile(r"^\s*--\s*schema_sync:\s*ende\b", re.I)


def vorstufen(text: str) -> list[tuple[str, str]]:
    """Die datenerhaltenden Vorstufen der Schemadatei als (Grund, SQL).

    Ein Anfang ohne Ende oder ein verschachtelter Anfang bricht ab - eine halb
    erkannte Vorstufe liefe sonst unvollstaendig oder gar nicht.
    """
    bloecke: list[tuple[str, str]] = []
    grund: str | None = None
    zeilen: list[str] = []
    for nummer, zeile in enumerate(text.split("\n"), start=1):
        zeile = zeile.rstrip("\r")
        anfang = VORSTUFE_ANFANG.match(zeile)
        if anfang:
            if grund is not None:
                raise SystemExit(f"Vorstufe in Zeile {nummer} beginnt, bevor die vorige endet.")
            grund = anfang.group(1).strip() or f"Zeile {nummer}"
            zeilen = []
            continue
        if VORSTUFE_ENDE.match(zeile):
            if grund is None:
                raise SystemExit(f"'schema_sync: ende' in Zeile {nummer} ohne Vorstufe.")
            bloecke.append((grund, "\n".join(zeilen).strip()))
            grund = None
            continue
        if grund is not None:
            zeilen.append(zeile)
    if grund is not None:
        raise SystemExit(f"Vorstufe '{grund}' hat kein 'schema_sync: ende'.")
    return bloecke


def top_level_inserts(text: str) -> list[str]:
    """Die `insert into`-Anweisungen der Schemadatei, ohne die in Funktionen.

    Innerhalb von `$$ ... $$` steht der Rumpf einer Funktion; die laeuft beim
    Aufruf und nicht beim Einspielen.
    """
    zeilen = text.split("\n")
    in_body = False
    anweisungen: list[str] = []
    i = 0
    while i < len(zeilen):
        marken = zeilen[i].count("$$")
        if not in_body and re.match(r"^insert into \w+", zeilen[i]):
            j = i
            while j < len(zeilen) and not zeilen[j].rstrip().endswith(";"):
                j += 1
            anweisungen.append("\n".join(zeilen[i : j + 1]))
            i = j + 1
            continue
        for _ in range(marken):
            in_body = not in_body
        i += 1
    return anweisungen


def _pruefe_stammdaten_wiederholbar(anweisungen: list[str]) -> None:
    """Jede Stammdatenanweisung muss wiederholbar sein.

    Sonst verdoppelte ein zweiter Lauf Kategorievorlagen oder Foerderprogramme.
    Geprueft wird hier und nicht im Kopf: die Schemadatei waechst, und die naechste
    Anweisung ohne Schutz soll den Abgleich stoppen statt Daten zu verdoppeln.
    """
    ungeschuetzt = [
        a.split("\n")[0].strip()
        for a in anweisungen
        if "on conflict" not in a.lower() and "not exists" not in a.lower()
    ]
    if ungeschuetzt:
        raise SystemExit(
            "Diese Stammdatenanweisungen sind nicht wiederholbar (weder 'on "
            "conflict' noch 'not exists'). Ein zweiter Lauf wuerde die Zeilen "
            "verdoppeln:\n  " + "\n  ".join(ungeschuetzt)
        )


def stammdaten_sql(anweisungen: list[str]) -> str:
    """Die Stammdatenanweisungen so, wie --apply sie in einem Lauf einspielt.

    Auf einer Datenbank im Stand der Schemadatei duerfen sie nichts aendern
    (Test: test_schema_sync_abgleich.py). Werte, die erst ein spaeteres UPDATE
    der Schemadatei setzt, gehoeren deshalb in die Stammdatenanweisung selbst -
    sonst setzt jeder Abgleich sie zurueck, und bestehende Installationen
    bekommen sie nie (UPDATEs laufen nicht erneut).
    """
    return ";\n".join(a.rstrip(";\n") for a in anweisungen) + ";"


# ---------------------------------------------------------------------------
# Ablauf
# ---------------------------------------------------------------------------


def _migra() -> str:
    for kandidat in (TOOL_VENV / "Scripts" / "migra.exe", TOOL_VENV / "bin" / "migra"):
        if kandidat.exists():
            return str(kandidat)
    gefunden = shutil.which("migra")
    if gefunden:
        return gefunden
    raise SystemExit(
        "Das Vergleichswerkzeug fehlt. Einmalig anlegen:\n"
        f"  python -m venv {TOOL_VENV}\n"
        f"  {TOOL_VENV / 'Scripts' / 'python.exe'} -m pip install "
        'migra psycopg2-binary "setuptools<81"'
    )


def _vergleiche(migra: str) -> str:
    ergebnis = lauf([
        migra, "--unsafe", "--schema", "public",
        _verbindung(IST_CONTAINER, IST_PORT),
        _verbindung(REF_CONTAINER, REF_PORT),
    ])
    # migra: 0 = kein Unterschied, 2 = Unterschied gefunden, sonst Fehler.
    if ergebnis.returncode not in (0, 2):
        raise SystemExit(f"Vergleich fehlgeschlagen:\n{ergebnis.stderr[-2000:]}")
    return ergebnis.stdout


def _lade_iststand(ziel: Ziel, ist_datei: Path) -> None:
    ziel.abzug(ist_datei)
    docker("rm", "-f", IST_CONTAINER, check=False)
    _starte_wegwerf(IST_CONTAINER, IST_PORT)
    # Der Abzug bringt die Erweiterungen nicht mit, seine Indizes brauchen
    # sie aber (gin_trgm_ops). Ohne diesen Schritt fehlten sie im Iststand
    # und der Vergleich meldete Unterschiede, die es nicht gibt.
    _erweiterungen_fuer_abzug(IST_CONTAINER)
    _vorgaberechte_leeren(IST_CONTAINER)
    _lade_datei(IST_CONTAINER, ist_datei, stop_bei_fehler=False)


# Vorgaberechte der ladenden Rolle im Schema public, je Objektart entzogen.
_VORGABERECHTE_LEEREN = """
do $$
declare
  r record;
begin
  for r in
    select d.defaclobjtype as art, e.grantee
      from pg_default_acl d cross join lateral aclexplode(d.defaclacl) e
     where d.defaclrole = current_user::regrole and d.defaclnamespace = 'public'::regnamespace
  loop
    execute format('alter default privileges in schema public revoke all on %s from %s',
      case r.art when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions'
                 when 'T' then 'types' when 'n' then 'schemas' end,
      case when r.grantee = 0 then 'public' else r.grantee::regrole::text end);
  end loop;
end
$$;
"""


def _vorgaberechte_leeren(container: str) -> None:
    """Die Wegwerf-Datenbank vor dem Laden des Abzugs ohne eigene Vorgaberechte.

    pg_dump schreibt die Rechte eines Objekts als Unterschied zu dessen
    eingebauter Vorgabe (nur der Besitzer). Haengt die Wegwerf-Datenbank beim
    `create table` ihre eigenen Vorgaberechte an (Supabase: alles fuer anon,
    authenticated, service_role), haette die Kopie mehr Rechte als das Ziel -
    der Rechteabgleich saehe falsche Unterschiede. Ohne sie entsteht jedes
    Objekt mit genau den Rechten aus dem Abzug; dessen eigene "alter default
    privileges" am Ende stellen danach die Vorgaben des Ziels her.
    """
    ergebnis = _psql(container, "-v", "ON_ERROR_STOP=1", "-q", eingabe=_VORGABERECHTE_LEEREN)
    if ergebnis.returncode != 0:
        raise SystemExit(
            f"Vorgaberechte in {container} liessen sich nicht leeren:\n{ergebnis.stderr[-2000:]}"
        )


def _bereite_netz_vor(netz: str) -> None:
    """Eigenes Docker-Netz fuer die Wegwerf-Datenbanken.

    Laeuft der Abgleich selbst in einem Container, erreicht er Ports des Hosts
    nicht ueber 127.0.0.1. Im gemeinsamen Netz spricht er die Wegwerf-
    Datenbanken ueber ihren Namen an; der eigene Container wird dafuer
    angeschlossen (ein Fehler "schon angeschlossen" ist harmlos).
    """
    docker("network", "create", netz, check=False)
    if Path("/.dockerenv").exists():
        selbst = os.environ.get("HOSTNAME", "")
        if selbst:
            docker("network", "connect", netz, selbst, check=False)


def _lokaler_container() -> str:
    """Name des Datenbankcontainers von `supabase start`.

    Je nach CLI-Stand uebernimmt er die Schreibweise der Projekt-ID oder
    schreibt sie klein - deshalb ohne Ruecksicht auf Gross-/Kleinschreibung.
    """
    namen = docker("ps", "--format", "{{.Names}}", check=False).split()
    for name in namen:
        if name.lower() == LOKALER_CONTAINER.lower():
            return name
    return LOKALER_CONTAINER


def main() -> int:
    global _NETZ
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ort = parser.add_mutually_exclusive_group()
    ort.add_argument("--target", choices=("local",), help="Datenbank von `supabase start`")
    ort.add_argument("--db-container", help="Name des Postgres-Containers der Zieldatenbank")
    parser.add_argument("--apply", action="store_true", help="Aenderungen wirklich schreiben")
    parser.add_argument(
        "--nur-erweitern", action="store_true",
        help="nur rein hinzufuegende Aenderungen zulassen, sonst Exitcode 3",
    )
    parser.add_argument(
        "--backup-dir", type=Path,
        help="vor dem Anwenden das Schema public (mit Daten) hierhin sichern",
    )
    parser.add_argument("--netz", help="Docker-Netz fuer die Wegwerf-Datenbanken")
    parser.add_argument(
        "--keep-containers", action="store_true", help="Wegwerf-Datenbanken stehen lassen"
    )
    args = parser.parse_args()

    if args.db_container:
        ziel = Ziel(args.db_container, args.db_container)
    else:
        ziel = Ziel(_lokaler_container(), "lokal")
    if args.netz:
        _NETZ = args.netz
        _bereite_netz_vor(args.netz)

    migra = _migra()

    schema_text = SCHEMA.read_text(encoding="utf-8")
    stammdaten = top_level_inserts(schema_text)
    _pruefe_stammdaten_wiederholbar(stammdaten)
    print(f"Stammdaten: {len(stammdaten)} Anweisungen, alle wiederholbar.")
    vorab = vorstufen(schema_text)
    for grund, sql in vorab:
        verboten = [m.pattern for m in GEFAEHRLICH if m.search(sql)]
        if verboten:
            raise SystemExit(
                f"Vorstufe '{grund}' enthaelt Anweisungen, die Daten vernichten koennen: "
                + ", ".join(verboten)
            )
    vorab_sql = "\n\n".join(sql for _, sql in vorab)
    if vorab:
        print(f"Vorstufen: {len(vorab)} ({'; '.join(grund for grund, _ in vorab)}).")

    arbeit = _ARBEIT
    arbeit.mkdir(parents=True, exist_ok=True)
    ist_datei = arbeit / "ist-schema.sql"
    delta_datei = arbeit / "delta.sql"

    try:
        print(f"Sollstand aus {SCHEMA.name} aufbauen ...")
        _starte_wegwerf(REF_CONTAINER, REF_PORT)
        _lade_datei(REF_CONTAINER, SCHEMA, stop_bei_fehler=True)
        soll_tabellen = _tabellenzahl(REF_CONTAINER)
        soll_rechte = sollrechte(REF_CONTAINER)

        print(f"Iststand von '{ziel.name}' holen ...")
        _lade_iststand(ziel, ist_datei)

        if args.nur_erweitern:
            # Der Unterschied OHNE Vorstufen zeigt, was sich wirklich aendert.
            # Braeuchte es eine Vorstufe (Umbenennung, Umbau), steht genau das
            # hier als drop/rename/type - und das soll ein Mensch sehen.
            roh = _vergleiche(migra)
            umbau = treffende_muster(roh, (*GEFAEHRLICH, *UMBAU))
            if umbau:
                delta_datei.write_text(roh, encoding="utf-8")
                print(
                    "\nENTSCHEIDUNG NOETIG: Das neue Schema aendert bestehende Daten "
                    "oder Strukturen:\n  " + "\n  ".join(umbau)
                    + f"\n\nUnterschied: {delta_datei}. Es wurde nichts geaendert."
                )
                return EXIT_ENTSCHEIDUNG

        if vorab_sql:
            # Der Vergleich soll den Stand NACH den Vorstufen sehen - genau den
            # bekommt die Zieldatenbank beim Anwenden in derselben Transaktion.
            vorstufe = _psql(
                IST_CONTAINER, "-v", "ON_ERROR_STOP=1", "--single-transaction", "-q",
                eingabe=vorab_sql,
            )
            if vorstufe.returncode != 0:
                raise SystemExit(
                    "Die Vorstufen laufen auf dem Iststand nicht durch:\n"
                    + vorstufe.stderr[-2000:]
                )
        ist_tabellen = _tabellenzahl(IST_CONTAINER)
        print(f"  Soll {soll_tabellen} Tabellen, Ist {ist_tabellen} Tabellen.")

        print("Vergleichen ...")
        delta = _vergleiche(migra)
        rechte = _rechte_vorschau(delta, soll_rechte)
        delta_datei.write_text(
            delta + (
                "\n-- Rechte (Vorschau; beim Anwenden auf dem Ziel neu berechnet)\n"
                + "\n".join(rechte) + "\n" if rechte else ""
            ),
            encoding="utf-8",
        )

        if not delta.strip() and not rechte:
            print("\nKein Unterschied in Struktur und Rechten - die Datenbank ist auf Stand.")
            if not args.apply:
                return 0
        else:
            if delta.strip():
                print(f"\nUnterschied: {len(delta.splitlines())} Zeilen ({delta_datei})")
            else:
                print(f"\nKein Strukturunterschied, aber Rechte weichen ab ({delta_datei})")
            _zeige_zusammenfassung(delta, rechte)

        gefunden = treffende_muster(delta, GEFAEHRLICH)
        if gefunden:
            print(
                "\nABBRUCH: Der Unterschied enthaelt Anweisungen, die Daten "
                "vernichten koennen:\n  " + "\n  ".join(gefunden) + "\n\n"
                f"Bitte {delta_datei} von Hand pruefen. Ein Schemaabgleich soll "
                "ein Schema angleichen, nicht nebenbei Daten loeschen."
            )
            return EXIT_ENTSCHEIDUNG

        if not args.apply:
            print("\nProbelauf - es wurde nichts geaendert. Mit --apply ausfuehren.")
            return 0

        if args.backup_dir and (delta.strip() or vorab_sql or rechte):
            print("\nSichern ...")
            print(f"  {ziel.sichern(args.backup_dir)}")

        if delta.strip() or vorab_sql or rechte:
            # Vorstufen, Unterschied und Rechte in EINER Transaktion: eine
            # umbenannte Spalte ohne den Rest des Schemas waere ein
            # Zwischenstand, mit dem weder der alte noch der neue Code laeuft -
            # und eine neue Tabelle haette kurz die Vorgaberechte des Ziels.
            print("Struktur und Rechte angleichen ...")
            ausgabe = ziel.anwenden(vorab_sql + "\n\n" + delta + "\n\n" + rechte_block(soll_rechte))
            ausgefuehrt = _pruefe_rechte_anweisungen(
                [z.strip() for z in ausgabe.splitlines() if RECHTE_ANWEISUNG.match(z.strip())]
            )
            print(f"  Rechte: {len(ausgefuehrt)} Anweisungen ausgefuehrt.")

        print(f"Stammdaten nachziehen ({len(stammdaten)} Anweisungen) ...")
        ziel.anwenden(stammdaten_sql(stammdaten))

        print("Gegenpruefen ...")
        _lade_iststand(ziel, ist_datei)
        nachher = _vergleiche(migra)
        rest = rechte_anweisungen(ziel.container, soll_rechte)
        if nachher.strip() or rest:
            print("\nWARNUNG: Es bleibt ein Unterschied:")
            if nachher.strip():
                print(nachher[:2000])
            if rest:
                print("Rechte:\n  " + "\n  ".join(rest[:40]))
            return 1
        print(f"\nFertig. {ziel.name} ist auf dem Stand von {SCHEMA.name} (Struktur und Rechte).")
        return 0
    finally:
        if not args.keep_containers:
            docker("rm", "-f", REF_CONTAINER, check=False)
            docker("rm", "-f", IST_CONTAINER, check=False)


def _rechte_vorschau(delta: str, soll: Sollrechte) -> list[str]:
    """Die grant/revoke fuer den Stand NACH dem Strukturunterschied.

    Dafuer wird der Unterschied in die Kopie des Iststands eingespielt (die
    Vorstufen liegen dort schon). Neue Objekte bekommen so die Vorgaberechte,
    die sie auch auf dem Ziel bekaemen. Laeuft der Unterschied auf der Kopie
    nicht durch, entfaellt nur die Vorschau: beim Anwenden rechnet der
    Rechteabgleich ohnehin auf dem Ziel selbst.
    """
    if delta.strip():
        kopie = _psql(
            IST_CONTAINER, "-v", "ON_ERROR_STOP=1", "--single-transaction", "-q", eingabe=delta
        )
        if kopie.returncode != 0:
            print(
                "\nHINWEIS: Der Unterschied laeuft auf der Kopie des Iststands nicht durch "
                "- keine Rechtevorschau:\n" + kopie.stderr[-1500:]
            )
            return []
    return rechte_anweisungen(IST_CONTAINER, soll)


def _zeige_zusammenfassung(delta: str, rechte: list[str]) -> None:
    neue_tabellen = sorted(set(re.findall(r'create table "public"\."(\w+)"', delta)))
    neue_spalten = re.findall(r'alter table "public"\."(\w+)" add column "(\w+)"', delta)
    arten: dict[str, int] = {}
    for zeile in delta.splitlines():
        treffer = re.match(r"^\s*(create|drop|alter|comment)\s+(\w+)", zeile, re.I)
        if treffer:
            schluessel = f"{treffer.group(1).lower()} {treffer.group(2).lower()}"
            arten[schluessel] = arten.get(schluessel, 0) + 1
    for anweisung in rechte:
        art = anweisung.split(" ", 1)[0]
        arten[art] = arten.get(art, 0) + 1
    print("  Anweisungen: " + ", ".join(f"{v}x {k}" for k, v in sorted(arten.items(), key=lambda x: -x[1])))
    if neue_tabellen:
        print(f"  Neue Tabellen ({len(neue_tabellen)}): " + ", ".join(neue_tabellen))
    if neue_spalten:
        print("  Neue Spalten: " + ", ".join(f"{t}.{s}" for t, s in neue_spalten))
    if rechte:
        # Wenige, aber sicherheitsrelevante Zeilen - deshalb einzeln.
        print(f"  Rechte ({len(rechte)}):")
        for anweisung in rechte[:_RECHTE_ZEIGEN]:
            print(f"    {anweisung}")
        if len(rechte) > _RECHTE_ZEIGEN:
            print(f"    ... und {len(rechte) - _RECHTE_ZEIGEN} weitere (siehe Unterschiedsdatei)")


_RECHTE_ZEIGEN = 40


if __name__ == "__main__":
    if not shutil.which("docker"):
        raise SystemExit("docker wurde nicht gefunden.")
    raise SystemExit(main())
