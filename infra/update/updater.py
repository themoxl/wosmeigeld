"""Update-Dienst fuer selbst betriebene wosmeigeld-Installationen.

Ablauf (Einzelheiten in infra/update/README.md):

  dienst      laeuft dauerhaft, fragt alle UPDATE_INTERVALL_STUNDEN bei GitHub
              nach dem neuesten Release von UPDATE_REPO und schreibt den Stand
              nach /update-state/status.json (die Einstellungen zeigen ihn an).
              Im Modus "automatisch" startet er im Zeitfenster UPDATE_FENSTER
              das Update.
  pruefen     einmal nachfragen, Stand schreiben, nichts aendern.
  jetzt       das neueste Release sofort einspielen (auch im Modus "melden").
  status      den gespeicherten Stand ausgeben.
  ausfuehren  das eigentliche Update. Laeuft NICHT im Dienst-Container,
              sondern in einem Einmal-Container des NEUEN Updater-Images -
              so bringt die neue Version ihr eigenes Schema und ihre eigene
              Logik mit, und der Dienst-Container darf am Ende ersetzt werden,
              ohne dass dabei der laufende Ablauf stirbt.

Ein Update geht so: Images holen (ohne Ausfall) -> Schema pruefen und nur rein
hinzufuegende Aenderungen anwenden, vorher sichern -> neue Version in die .env
-> Dienste neu starten -> Gesundheit und Versionsnummer pruefen. Scheitert ein
Schritt nach dem Umschalten, geht es auf die vorige Version und - falls das
Schema geaendert wurde - auf die Sicherung zurueck.

Nur Python-Standardbibliothek; docker und docker compose kommen aus dem Image.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

STATUS_DIR = Path(os.environ.get("UPDATE_STATE_DIR", "/update-state"))
STATUS_DATEI = STATUS_DIR / "status.json"
SICHERUNGEN = STATUS_DIR / "sicherungen"
SCHEMA_SYNC = Path("/app/schema_sync.py")
SCHEMA_DATEI = Path("/app/0001_schema.sql")
EIGENE_VERSION = (
    Path("/app/VERSION").read_text(encoding="utf-8").strip()
    if Path("/app/VERSION").exists()
    else "0.0.0"
)
LAUF_CONTAINER = "wosmeigeld-update-lauf"
SCHEMA_NETZ = "wosmeigeld-schema-sync"
EXIT_ENTSCHEIDUNG = 3
VERLAUF_MAX = 30
MODI = ("aus", "melden", "automatisch")


# ---------------------------------------------------------------------------
# Einstellungen
# ---------------------------------------------------------------------------


def stack_verzeichnis() -> Path:
    wert = os.environ.get("UPDATE_STACK_DIR", "").strip()
    if not wert:
        raise SystemExit(
            "UPDATE_STACK_DIR ist nicht gesetzt (absoluter Pfad des Ordners mit "
            "docker-compose.yml auf dem Host)."
        )
    return Path(wert)


def lies_env_datei(pfad: Path) -> dict[str, str]:
    werte: dict[str, str] = {}
    if not pfad.exists():
        return werte
    for zeile in pfad.read_text(encoding="utf-8").splitlines():
        zeile = zeile.strip()
        if not zeile or zeile.startswith("#") or "=" not in zeile:
            continue
        schluessel, wert = zeile.split("=", 1)
        wert = wert.strip()
        if len(wert) >= 2 and wert[0] == wert[-1] and wert[0] in "\"'":
            wert = wert[1:-1]
        werte[schluessel.strip()] = wert
    return werte


def einstellungen() -> dict[str, str]:
    """UPDATE_*-Werte: Umgebung des Containers vor der .env des Stacks.

    Der Dienst bekommt sie per Compose als Umgebung, der Einmal-Container fuer
    den eigentlichen Lauf liest sie aus der .env - beide sehen dasselbe.
    """
    env = lies_env_datei(stack_verzeichnis() / ".env")
    for schluessel, wert in os.environ.items():
        if schluessel.startswith("UPDATE_") and wert:
            env[schluessel] = wert
    return env


def modus(cfg: dict[str, str]) -> str:
    wert = cfg.get("UPDATE_MODUS", "melden").strip().lower()
    return wert if wert in MODI else "melden"


def image_praefix(cfg: dict[str, str]) -> str:
    """Gemeinsamer Anfang der Image-Namen, z. B. ghcr.io/<konto>/wosmeigeld.

    Derselbe Wert wie in docker-compose.release.yml (WOSMEIGELD_IMAGES), damit
    der Dienst genau die Images holt, die Compose danach startet.
    """
    praefix = cfg.get("WOSMEIGELD_IMAGES", "").strip()
    if praefix:
        return praefix.lower().rstrip("-")
    return f"ghcr.io/{cfg.get('UPDATE_REPO', '').strip().lower()}"


def image(cfg: dict[str, str], teil: str, version: str) -> str:
    return f"{image_praefix(cfg)}-{teil}:{version}"


TEILE = ("api", "worker", "web", "updater")


# ---------------------------------------------------------------------------
# Stand (status.json)
# ---------------------------------------------------------------------------


def jetzt_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def lade_stand() -> dict[str, Any]:
    try:
        geladen: dict[str, Any] = json.loads(STATUS_DATEI.read_text(encoding="utf-8"))
        return geladen
    except (FileNotFoundError, json.JSONDecodeError):
        return {"verlauf": [], "gesperrt": {}}


def speichere_stand(stand: dict[str, Any]) -> None:
    STATUS_DIR.mkdir(parents=True, exist_ok=True)
    stand["aktualisiert_am"] = jetzt_iso()
    tmp = STATUS_DATEI.with_suffix(".tmp")
    tmp.write_text(json.dumps(stand, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(tmp, 0o644)
    tmp.replace(STATUS_DATEI)


def protokolliere(stand: dict[str, Any], eintrag: dict[str, Any]) -> None:
    verlauf = stand.setdefault("verlauf", [])
    verlauf.insert(0, eintrag)
    del verlauf[VERLAUF_MAX:]


def log(text: str) -> None:
    print(f"[{dt.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] {text}", flush=True)


# ---------------------------------------------------------------------------
# Versionen und GitHub
# ---------------------------------------------------------------------------

_SEMVER = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")


def version_tupel(text: str) -> tuple[int, int, int] | None:
    treffer = _SEMVER.match(text.strip())
    if not treffer:
        return None
    return (int(treffer.group(1)), int(treffer.group(2)), int(treffer.group(3)))


def ist_neuer(kandidat: str, aktuell: str) -> bool:
    a, b = version_tupel(kandidat), version_tupel(aktuell)
    if a is None:
        return False
    return b is None or a > b


def neuestes_release(cfg: dict[str, str]) -> dict[str, Any]:
    """Das neueste veroeffentlichte Release (ohne Entwuerfe und Vorabversionen).

    Ein Push allein erzeugt kein Release - Updates kommen nur, wenn jemand
    bewusst eine Version veroeffentlicht.
    """
    repo = cfg.get("UPDATE_REPO", "").strip()
    anfrage = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/releases/latest",
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "wosmeigeld-updater",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    token = cfg.get("UPDATE_GITHUB_TOKEN", "").strip()
    if token:
        anfrage.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(anfrage, timeout=30) as antwort:
        daten = json.load(antwort)
    tag = str(daten.get("tag_name", ""))
    if version_tupel(tag) is None:
        raise ValueError(f"Release-Tag {tag!r} ist keine Version der Form vX.Y.Z")
    version = tag.lstrip("v")
    return {
        "version": version,
        "url": daten.get("html_url"),
        "veroeffentlicht_am": daten.get("published_at"),
        "notizen": (daten.get("body") or "")[:4000],
        "android_apk": android_apk(daten.get("assets"), repo, version),
    }


_APK_NAME = re.compile(r"^[A-Za-z0-9._-]+\.apk$")
_ASSET_DIGEST = re.compile(r"^sha256:([0-9a-f]{64})$")


def android_apk(assets: Any, repo: str, version: str) -> dict[str, Any] | None:
    """Die Android-App, die am Release haengt - oder None.

    Die App fragt ihren Server, ob es eine neue Version gibt; der Server kennt
    den Link von hier. Genommen wird nur eine Datei, die GitHub unter den
    Downloads genau dieses Repos ausliefert. Bei mehreren APKs gewinnt die mit
    der Versionsnummer im Namen (finanzplaner-0.3.0.apk); ist das nicht
    eindeutig, gibt es keinen Link statt eines geratenen.

    Die Pruefsumme meldet GitHub selbst ("digest"). Ob die Datei wirklich von
    hier stammt, entscheidet am Ende Android: eine Aktualisierung mit einem
    anderen Signaturschluessel als dem der installierten App lehnt es ab.
    """
    praefix = f"https://github.com/{repo}/releases/download/".lower()
    kandidaten: list[dict[str, Any]] = []
    for asset in assets if isinstance(assets, list) else []:
        if not isinstance(asset, dict) or asset.get("state", "uploaded") != "uploaded":
            continue
        name = str(asset.get("name") or "")
        url = str(asset.get("browser_download_url") or "")
        if _APK_NAME.match(name) and url.lower().startswith(praefix):
            kandidaten.append(asset)
    passend = [a for a in kandidaten if str(a["name"]).endswith(f"-{version}.apk")]
    wahl = passend or kandidaten
    if len(wahl) != 1:
        return None
    asset = wahl[0]
    groesse = asset.get("size")
    pruefsumme = _ASSET_DIGEST.match(str(asset.get("digest") or ""))
    return {
        "name": asset["name"],
        "url": asset["browser_download_url"],
        "groesse": groesse if isinstance(groesse, int) and groesse > 0 else None,
        "sha256": pruefsumme.group(1) if pruefsumme else None,
    }


# ---------------------------------------------------------------------------
# Docker
# ---------------------------------------------------------------------------


def lauf(cmd: list[str], *, env: dict[str, str] | None = None, eingabe: bytes | None = None,
         timeout: int | None = None) -> subprocess.CompletedProcess[str]:
    ergebnis = subprocess.run(
        cmd,
        capture_output=True,
        input=eingabe.decode("utf-8") if eingabe is not None else None,
        encoding="utf-8",
        errors="replace",
        env={**os.environ, **(env or {})},
        timeout=timeout,
    )
    return ergebnis


def muss(cmd: list[str], **kw: Any) -> str:
    ergebnis = lauf(cmd, **kw)
    if ergebnis.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd[:4])} ...: {(ergebnis.stderr or ergebnis.stdout)[-1500:]}")
    return ergebnis.stdout


def compose_lauf(version: str, *args: str, timeout: int = 900) -> str:
    """Ein docker-compose-Aufruf im Stack-Verzeichnis.

    WOSMEIGELD_VERSION wird ausdruecklich mitgegeben, statt sich auf die .env
    zu verlassen: so laeuft auch der Rueckweg sicher mit der alten Nummer.
    COMPOSE_FILE, COMPOSE_PROFILES und COMPOSE_PROJECT_NAME liest Compose wie
    gewohnt aus der .env des Stacks.
    """
    befehl = ["docker", "compose", "--project-directory", str(stack_verzeichnis()), *args]
    return muss(befehl, env={"WOSMEIGELD_VERSION": version}, timeout=timeout)


# Dateien, die zum Release gehoeren und im Stack-Verzeichnis liegen muessen.
# Sie kommen aus dem neuen Updater-Image (/app/stack) und werden vor dem
# Umschalten ausgetauscht; die vorigen wandern nach update-daten/stack-vorher/.
# Eigene Anpassungen gehoeren nach infra/local/ - dort wird nichts angefasst.
STACK_QUELLE = Path("/app/stack")
STACK_VORHER = STATUS_DIR / "stack-vorher"


def tausche_stack_dateien() -> list[str]:
    if not STACK_QUELLE.exists():
        return []
    stack = stack_verzeichnis()
    if STACK_VORHER.exists():
        for alt in sorted(STACK_VORHER.rglob("*"), reverse=True):
            alt.unlink() if alt.is_file() else alt.rmdir()
    getauscht = []
    for quelle in sorted(STACK_QUELLE.rglob("*")):
        if not quelle.is_file():
            continue
        relativ = quelle.relative_to(STACK_QUELLE)
        ziel = stack / relativ
        if ziel.exists():
            if ziel.read_bytes() == quelle.read_bytes():
                continue
            sicher = STACK_VORHER / relativ
            sicher.parent.mkdir(parents=True, exist_ok=True)
            sicher.write_bytes(ziel.read_bytes())
        ziel.parent.mkdir(parents=True, exist_ok=True)
        ziel.write_bytes(quelle.read_bytes())
        getauscht.append(str(relativ))
    return getauscht


def stelle_stack_dateien_wieder_her(getauscht: list[str]) -> None:
    stack = stack_verzeichnis()
    for relativ in getauscht:
        sicher = STACK_VORHER / relativ
        if sicher.exists():
            (stack / relativ).write_bytes(sicher.read_bytes())
        else:
            # Mit dem Update neu hinzugekommen - wieder weg damit.
            (stack / relativ).unlink(missing_ok=True)


def setze_env_version(version: str) -> None:
    """WOSMEIGELD_VERSION in der .env des Stacks setzen (oder ergaenzen).

    Damit laufen auch spaeter von Hand gestartete `docker compose`-Befehle mit
    der eingespielten Version.
    """
    pfad = stack_verzeichnis() / ".env"
    text = pfad.read_text(encoding="utf-8") if pfad.exists() else ""
    zeile = f"WOSMEIGELD_VERSION={version}"
    if re.search(r"^WOSMEIGELD_VERSION=.*$", text, re.M):
        text = re.sub(r"^WOSMEIGELD_VERSION=.*$", zeile, text, flags=re.M)
    else:
        text = text.rstrip("\n") + ("\n" if text else "") + zeile + "\n"
    tmp = pfad.with_name(".env.update-tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(pfad)


def _startzeit(text: str) -> dt.datetime:
    """Startzeit aus `docker inspect` (RFC 3339 mit Nanosekunden)."""
    text = re.sub(r"(\.\d{6})\d+", r"\1", text.strip()).replace("Z", "+00:00")
    return dt.datetime.fromisoformat(text)


def muss_nachziehen(eigener_start: str, ziel_start: str) -> bool:
    """Wurde der Container, dessen Netz ein anderer mitbenutzt, nach diesem
    gestartet? Dann haengt der Mitbenutzer noch am alten, toten Netz."""
    return _startzeit(ziel_start) > _startzeit(eigener_start)


def netz_mitbenutzer_nachziehen(version: str) -> list[str]:
    """Container, die das Netz eines anderen mitbenutzen, wieder anbinden.

    `network_mode: service:caddy` - etwa Tailscale aus infra/local - haengt am
    Netz, das der andere Container beim eigenen Start hatte. Startet Compose
    den anderen beim Update neu, steht der Mitbenutzer ohne Netz da, und
    Compose zieht ihn nicht von selbst nach: Die Installation laeuft, ist aber
    ueber Tailscale nicht mehr erreichbar. Hier werden solche Container neu
    gestartet (oder, wenn es den anderen so nicht mehr gibt, neu angelegt).

    Scheitert das, bleibt das Update trotzdem stehen - die Dienste selbst
    laufen ja; der Name kommt ins Protokoll.
    """
    erledigt: list[str] = []
    for kennung in compose_lauf(version, "ps", "-q").split():
        try:
            modus, eigener_start, name, dienstname = muss(
                ["docker", "inspect", "-f",
                 '{{.HostConfig.NetworkMode}}|{{.State.StartedAt}}|{{.Name}}'
                 '|{{index .Config.Labels "com.docker.compose.service"}}', kennung]
            ).strip().split("|")
            if not modus.startswith("container:"):
                continue
            ziel_kennung = modus.split(":", 1)[1]
            ziel = lauf(["docker", "inspect", "-f", "{{.State.StartedAt}}", ziel_kennung])
            if ziel.returncode != 0:
                compose_lauf(version, "up", "-d", "--no-deps", "--force-recreate", dienstname)
            elif muss_nachziehen(eigener_start, ziel.stdout):
                muss(["docker", "restart", kennung])
            else:
                continue
            erledigt.append(name.lstrip("/"))
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as fehler:
            log(f"Netz von {kennung[:12]} nicht nachgezogen: {fehler}")
    if erledigt:
        log("Wieder angebunden: " + ", ".join(erledigt))
    return erledigt


def installierte_version() -> str:
    return lies_env_datei(stack_verzeichnis() / ".env").get("WOSMEIGELD_VERSION", "") or EIGENE_VERSION


def warte_auf_gesundheit(version: str, frist: int) -> None:
    """Alle Dienste laufen, und wo es eine Gesundheitspruefung gibt, ist sie gruen."""
    ende = time.monotonic() + frist
    letzter_stand = ""
    while time.monotonic() < ende:
        ausgabe = compose_lauf(version, "ps", "--all", "--format", "json")
        eintraege = _ps_eintraege(ausgabe)
        if not eintraege:
            raise RuntimeError("Compose meldet keinen einzigen Dienst")
        offen = []
        for e in eintraege:
            name = str(e.get("Service", "?"))
            zustand = str(e.get("State", "")).lower()
            gesund = str(e.get("Health", "")).lower()
            if zustand in ("exited", "dead"):
                raise RuntimeError(f"Dienst {name} ist beendet ({e.get('Status')})")
            if zustand != "running" or gesund in ("starting", "unhealthy"):
                offen.append(f"{name}: {zustand}/{gesund or '-'}")
        if not offen:
            return
        letzter_stand = ", ".join(offen)
        time.sleep(5)
    raise RuntimeError(f"Dienste nach {frist}s nicht gesund: {letzter_stand}")


def _ps_eintraege(ausgabe: str) -> list[dict[str, Any]]:
    # Aeltere Compose-Staende liefern ein JSON-Array, neuere eine Zeile je Dienst.
    ausgabe = ausgabe.strip()
    if not ausgabe:
        return []
    if ausgabe.startswith("["):
        return list(json.loads(ausgabe))
    return [json.loads(z) for z in ausgabe.splitlines() if z.strip()]


def api_meldet_version(version: str) -> str:
    skript = (
        "import json,urllib.request;"
        "print(json.load(urllib.request.urlopen("
        "'http://localhost:8000/v1/system/version',timeout=10))['version'])"
    )
    return compose_lauf(version, "exec", "-T", "api", "python", "-c", skript).strip()


def stelle_sicherung_wieder_her(db_container: str, sicherung: Path) -> None:
    drinnen = f"/tmp/{sicherung.name}"
    muss(["docker", "cp", str(sicherung), f"{db_container}:{drinnen}"])
    muss(
        [
            "docker", "exec", db_container, "pg_restore", "-U", "postgres", "-d", "postgres",
            "--clean", "--if-exists", "--single-transaction", "--no-owner", drinnen,
        ],
        timeout=1800,
    )
    lauf(["docker", "exec", db_container, "rm", "-f", drinnen])


def raeume_sicherungen_auf(behalten: int) -> None:
    if not SICHERUNGEN.exists():
        return
    dateien = sorted(SICHERUNGEN.glob("vor-schema-*.dump"), reverse=True)
    for alt in dateien[behalten:]:
        alt.unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# Pruefen (Dienst)
# ---------------------------------------------------------------------------


def im_fenster(fenster: str, jetzt: dt.datetime | None = None) -> bool:
    """'03:00-05:00' (Ortszeit des Containers, TZ). Leer = jederzeit."""
    fenster = fenster.strip()
    if not fenster:
        return True
    treffer = re.match(r"^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$", fenster)
    if not treffer:
        return False
    jetzt = jetzt or dt.datetime.now()
    von = int(treffer.group(1)) * 60 + int(treffer.group(2))
    bis = int(treffer.group(3)) * 60 + int(treffer.group(4))
    minute = jetzt.hour * 60 + jetzt.minute
    if von <= bis:
        return von <= minute < bis
    return minute >= von or minute < bis  # ueber Mitternacht


def pruefe(cfg: dict[str, str], *, starten_erlaubt: bool) -> dict[str, Any]:
    stand = lade_stand()
    stand["modus"] = modus(cfg)
    stand["repo"] = cfg.get("UPDATE_REPO", "")
    stand["aktuell"] = installierte_version()
    stand["fenster"] = cfg.get("UPDATE_FENSTER", "03:00-05:00")

    if stand["modus"] == "aus":
        stand.update(zustand="aus", meldung="Updates sind ausgeschaltet (UPDATE_MODUS=aus).")
        speichere_stand(stand)
        return stand
    if not stand["repo"]:
        stand.update(
            zustand="nicht_eingerichtet",
            meldung="UPDATE_REPO ist nicht gesetzt - es ist unklar, wo nach Updates gesucht werden soll.",
        )
        speichere_stand(stand)
        return stand
    if _lauf_aktiv():
        stand["zustand"] = "laeuft"
        speichere_stand(stand)
        return stand

    try:
        release = neuestes_release(cfg)
    except (urllib.error.URLError, TimeoutError, ValueError, OSError) as fehler:
        stand.update(geprueft_am=jetzt_iso(), meldung=f"GitHub nicht erreichbar: {fehler}")
        if stand.get("zustand") not in ("wartet_auf_entscheidung", "fehlgeschlagen"):
            stand["zustand"] = "unbekannt"
        speichere_stand(stand)
        return stand

    stand["geprueft_am"] = jetzt_iso()
    stand["neueste"] = release
    neu = release["version"]
    if not ist_neuer(neu, stand["aktuell"]):
        stand.update(zustand="aktuell", meldung=f"Version {stand['aktuell']} ist aktuell.")
        speichere_stand(stand)
        return stand

    gesperrt = stand.get("gesperrt", {}).get(neu)
    if gesperrt:
        stand.update(zustand=gesperrt.get("zustand", "fehlgeschlagen"), meldung=gesperrt.get("meldung", ""))
        speichere_stand(stand)
        return stand

    stand.update(zustand="verfuegbar", meldung=f"Version {neu} ist verfuegbar.")
    speichere_stand(stand)

    if starten_erlaubt and stand["modus"] == "automatisch" and im_fenster(stand["fenster"]):
        starte_lauf(cfg, neu)
    return lade_stand()


def _lauf_aktiv() -> bool:
    ergebnis = lauf(["docker", "inspect", "-f", "{{.State.Running}}", LAUF_CONTAINER])
    return ergebnis.returncode == 0 and ergebnis.stdout.strip() == "true"


def starte_lauf(cfg: dict[str, str], version: str, *, mit_umbau: bool = False) -> None:
    """Startet das Update in einem Einmal-Container des neuen Updater-Images."""
    if _lauf_aktiv():
        log("Ein Update laeuft bereits.")
        return
    neues_image = image(cfg, "updater", version)
    log(f"Hole {neues_image} ...")
    gezogen = lauf(["docker", "pull", neues_image], timeout=1800)
    if gezogen.returncode != 0:
        # Das Release ist da, die Images baut GitHub aber erst danach - das
        # dauert einige Minuten. Kein Fehler, beim naechsten Mal wieder.
        stand = lade_stand()
        stand.update(
            zustand="verfuegbar",
            meldung=f"Version {version} ist veroeffentlicht, die Images sind noch nicht abrufbar.",
        )
        speichere_stand(stand)
        log(gezogen.stderr.strip()[-500:])
        return
    lauf(["docker", "rm", "-f", LAUF_CONTAINER])
    stack = str(stack_verzeichnis())
    befehl = [
        "docker", "run", "-d", "--name", LAUF_CONTAINER,
        "-v", "/var/run/docker.sock:/var/run/docker.sock",
        "-v", f"{stack}:{stack}",
        "-v", f"{stack}/update-daten:/update-state",
        "-w", stack,
        "-e", f"UPDATE_STACK_DIR={stack}",
        "-e", f"TZ={os.environ.get('TZ', 'Europe/Berlin')}",
        neues_image, "ausfuehren", "--nach", version,
    ]
    if mit_umbau:
        befehl.append("--mit-umbau")
    muss(befehl)
    log(f"Update auf {version} gestartet (Container {LAUF_CONTAINER}).")


# ---------------------------------------------------------------------------
# Ausfuehren (Einmal-Container der neuen Version)
# ---------------------------------------------------------------------------


def ausfuehren(nach: str, *, mit_umbau: bool) -> int:
    cfg = einstellungen()
    von = installierte_version()
    db_container = cfg.get("UPDATE_DB_CONTAINER", "").strip()
    frist = int(cfg.get("UPDATE_GESUNDHEIT_FRIST", "300") or 300)
    stand = lade_stand()
    eintrag: dict[str, Any] = {"von": von, "nach": nach, "beginn": jetzt_iso()}

    def schritt(text: str) -> None:
        log(text)
        stand["zustand"] = "laeuft"
        stand["lauf"] = {"von": von, "nach": nach, "schritt": text, "seit": eintrag["beginn"]}
        speichere_stand(stand)

    def sperren(zustand: str, meldung: str) -> int:
        stand.setdefault("gesperrt", {})[nach] = {"zustand": zustand, "meldung": meldung}
        stand.update(zustand=zustand, meldung=meldung)
        stand.pop("lauf", None)
        eintrag.update(ende=jetzt_iso(), ergebnis=zustand, meldung=meldung)
        protokolliere(stand, eintrag)
        speichere_stand(stand)
        log(meldung)
        return 1 if zustand == "fehlgeschlagen" else EXIT_ENTSCHEIDUNG

    # 1. Images holen - die alte Version laeuft dabei ungestoert weiter.
    try:
        for teil in TEILE:
            schritt(f"Hole {image(cfg, teil, nach)}")
            muss(["docker", "pull", image(cfg, teil, nach)], timeout=1800)
    except (RuntimeError, subprocess.TimeoutExpired) as fehler:
        return sperren("fehlgeschlagen", f"Images fuer {nach} nicht abrufbar: {fehler}")

    # 2. Schema: nur rein hinzufuegende Aenderungen laufen automatisch.
    sicherung: Path | None = None
    if not db_container:
        return sperren(
            "wartet_auf_entscheidung",
            "UPDATE_DB_CONTAINER ist nicht gesetzt - ohne Zugriff auf die Datenbank "
            "kann das Schema nicht nachgezogen werden. Bitte eintragen und "
            "`docker compose exec updater wosmeigeld-update jetzt` ausfuehren.",
        )
    schritt("Schema pruefen und nachziehen")
    vorher = set(SICHERUNGEN.glob("vor-schema-*.dump")) if SICHERUNGEN.exists() else set()
    befehl = [
        sys.executable, str(SCHEMA_SYNC), "--db-container", db_container, "--apply",
        "--backup-dir", str(SICHERUNGEN), "--netz", SCHEMA_NETZ,
    ]
    if not mit_umbau:
        befehl.append("--nur-erweitern")
    ergebnis = lauf(befehl, env={"SCHEMA_SYNC_SCHEMA": str(SCHEMA_DATEI)}, timeout=3600)
    print(ergebnis.stdout[-4000:], flush=True)
    if ergebnis.returncode == EXIT_ENTSCHEIDUNG:
        return sperren(
            "wartet_auf_entscheidung",
            f"Version {nach} wuerde bestehende Daten oder Strukturen umbauen. Nichts "
            "wurde geaendert. Nach Durchsicht der Release-Hinweise: "
            "`docker compose exec updater wosmeigeld-update jetzt --mit-umbau`.",
        )
    if ergebnis.returncode != 0:
        return sperren(
            "fehlgeschlagen",
            f"Schemaabgleich fuer {nach} gescheitert, nichts wurde umgestellt: "
            + (ergebnis.stderr or ergebnis.stdout).strip()[-800:],
        )
    neu = set(SICHERUNGEN.glob("vor-schema-*.dump")) - vorher
    if neu:
        sicherung = max(neu)
        eintrag["sicherung"] = sicherung.name

    # 3. Umschalten und pruefen. Der ganze Stack einschliesslich des
    # Update-Dienstes wird neu gestartet; dieser Einmal-Container gehoert
    # nicht dazu und ueberlebt das.
    getauscht: list[str] = []
    try:
        schritt(f"Starte Version {nach}")
        getauscht = tausche_stack_dateien()
        if getauscht:
            eintrag["stack_dateien"] = getauscht
        setze_env_version(nach)
        compose_lauf(nach, "up", "-d", "--no-build", "--remove-orphans")
        netz_mitbenutzer_nachziehen(nach)
        schritt("Pruefe, ob alles laeuft")
        warte_auf_gesundheit(nach, frist)
        gemeldet = api_meldet_version(nach)
        if gemeldet != nach:
            raise RuntimeError(f"API meldet Version {gemeldet!r} statt {nach!r}")
    except (RuntimeError, OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as fehler:
        log(f"Update gescheitert: {fehler} - Rueckweg auf {von}.")
        rueckweg = _rueckweg(von, db_container, sicherung, getauscht, frist)
        return sperren(
            "fehlgeschlagen",
            f"Update auf {nach} gescheitert ({str(fehler)[-400:]}). {rueckweg}",
        )

    # 4. Erfolg: Stand schreiben, alte Sicherungen aufraeumen.
    stand.pop("lauf", None)
    stand.get("gesperrt", {}).pop(nach, None)
    stand.update(aktuell=nach, zustand="aktuell", meldung=f"Version {nach} laeuft.")
    eintrag.update(ende=jetzt_iso(), ergebnis="erfolgreich")
    protokolliere(stand, eintrag)
    speichere_stand(stand)
    raeume_sicherungen_auf(int(cfg.get("UPDATE_SICHERUNGEN_BEHALTEN", "5") or 5))
    log(f"Version {nach} laeuft.")
    return 0


def _rueckweg(von: str, db_container: str, sicherung: Path | None, getauscht: list[str],
              frist: int) -> str:
    try:
        stelle_stack_dateien_wieder_her(getauscht)
        setze_env_version(von)
        if sicherung is not None:
            # Die Anwendung anhalten, damit niemand waehrend der
            # Wiederherstellung schreibt oder Sperren haelt.
            lauf(["docker", "compose", "--project-directory", str(stack_verzeichnis()),
                  "stop", "api", "worker", "periodiq"], env={"WOSMEIGELD_VERSION": von})
            stelle_sicherung_wieder_her(db_container, sicherung)
        compose_lauf(von, "up", "-d", "--no-build", "--remove-orphans")
        netz_mitbenutzer_nachziehen(von)
        warte_auf_gesundheit(von, frist)
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as fehler:
        return f"ACHTUNG: Auch der Rueckweg auf {von} ist gescheitert: {str(fehler)[-400:]}"
    if sicherung is not None:
        return f"Version {von} laeuft wieder, die Datenbank ist auf dem Stand vor dem Update."
    return f"Version {von} laeuft wieder."


# ---------------------------------------------------------------------------
# Einstieg
# ---------------------------------------------------------------------------


def dienst() -> int:
    log(f"Update-Dienst {EIGENE_VERSION} gestartet.")
    while True:
        cfg = einstellungen()
        try:
            stand = pruefe(cfg, starten_erlaubt=True)
            log(f"{stand.get('zustand')}: {stand.get('meldung', '')}")
        except Exception as fehler:  # noqa: BLE001 - der Dienst soll weiterlaufen
            log(f"Pruefung fehlgeschlagen: {fehler}")
        stunden = float(cfg.get("UPDATE_INTERVALL_STUNDEN", "6") or 6)
        # Im Automatikmodus oefter aufwachen, damit das Zeitfenster nicht
        # verpasst wird; GitHub wird trotzdem nur selten gefragt, weil ein
        # Fenster nur wenige Stunden lang ist.
        if modus(cfg) == "automatisch":
            stunden = min(stunden, 1.0)
        time.sleep(max(300.0, stunden * 3600))


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    unter = parser.add_subparsers(dest="befehl", required=True)
    unter.add_parser("dienst")
    unter.add_parser("pruefen")
    unter.add_parser("status")
    j = unter.add_parser("jetzt")
    j.add_argument("--mit-umbau", action="store_true",
                   help="auch Schemaaenderungen zulassen, die bestehende Strukturen umbauen")
    a = unter.add_parser("ausfuehren")
    a.add_argument("--nach", required=True)
    a.add_argument("--mit-umbau", action="store_true")
    args = parser.parse_args()

    if args.befehl == "dienst":
        return dienst()
    if args.befehl == "status":
        print(json.dumps(lade_stand(), ensure_ascii=False, indent=2))
        return 0
    if args.befehl == "ausfuehren":
        return ausfuehren(args.nach, mit_umbau=args.mit_umbau)

    cfg = einstellungen()
    if args.befehl == "pruefen":
        stand = pruefe(cfg, starten_erlaubt=False)
        print(f"{stand.get('zustand')}: {stand.get('meldung', '')}")
        return 0
    # jetzt
    stand = pruefe(cfg, starten_erlaubt=False)
    neueste = (stand.get("neueste") or {}).get("version")
    if not neueste or not ist_neuer(neueste, stand.get("aktuell", "")):
        print(stand.get("meldung", "Kein Update verfuegbar."))
        return 0
    stand.get("gesperrt", {}).pop(neueste, None)
    speichere_stand(stand)
    starte_lauf(cfg, neueste, mit_umbau=args.mit_umbau)
    print(f"Update auf {neueste} gestartet. Verfolgen: docker logs -f {LAUF_CONTAINER}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
