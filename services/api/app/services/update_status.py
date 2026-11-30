"""Stand des Update-Dienstes fuer die Einstellungen.

Der Update-Dienst (infra/update/) schreibt seinen Stand nach
`<UPDATE_STATE_DIR>/status.json`; die API bekommt das Verzeichnis nur lesend
eingehaengt (infra/update/docker-compose.release.yml). Ohne Update-Dienst -
Entwicklung, selbst gebaute Images - gibt es die Datei nicht, und die
Einstellungen zeigen nur die Versionsnummer.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from app.core.version import app_version

# Felder, die nach aussen gehen. Alles andere in status.json (Pfade von
# Sicherungen, ausgetauschte Stack-Dateien) bleibt auf dem Server.
_STAND_FELDER = ("zustand", "meldung", "modus", "fenster", "geprueft_am", "aktualisiert_am")
_LAUF_FELDER = ("von", "nach", "schritt", "seit")
_VERLAUF_FELDER = ("von", "nach", "beginn", "ende", "ergebnis", "meldung")
_RELEASE_FELDER = ("version", "url", "veroeffentlicht_am", "notizen")
_VERLAUF_MAX = 10


# Nur Downloads von GitHub-Releases; der Update-Dienst prueft das Repo schon,
# hier wird die Form noch einmal festgehalten, bevor ein Link nach aussen geht.
_APK_URL = re.compile(r"^https://github\.com/[\w.-]+/[\w.-]+/releases/download/[^\s?#]+\.apk$")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")


def _status_datei() -> Path:
    return Path(os.environ.get("UPDATE_STATE_DIR", "/update-state")) / "status.json"


def _auswahl(quelle: Any, felder: tuple[str, ...]) -> dict[str, Any] | None:
    if not isinstance(quelle, dict):
        return None
    return {feld: quelle.get(feld) for feld in felder}


def _android_app(neueste: Any) -> dict[str, Any] | None:
    """Die Android-App zur laufenden Server-Version, sonst None.

    Angeboten wird nur die App des Releases, das hier schon laeuft: steht ein
    neueres Release erst noch zum Einspielen an, wuerde dessen App Endpunkte
    erwarten, die dieser Server noch nicht hat. App und Server ziehen so
    gemeinsam nach - der Server nachts im Zeitfenster, die App danach.
    """
    if not isinstance(neueste, dict) or neueste.get("version") != app_version():
        return None
    apk = neueste.get("android_apk")
    if not isinstance(apk, dict):
        return None
    url = apk.get("url")
    if not isinstance(url, str) or not _APK_URL.match(url):
        return None
    groesse = apk.get("groesse")
    pruefsumme = apk.get("sha256")
    return {
        "version": neueste["version"],
        "url": url,
        "groesse": groesse
        if isinstance(groesse, int) and not isinstance(groesse, bool) and groesse > 0
        else None,
        "sha256": pruefsumme if isinstance(pruefsumme, str) and _SHA256.match(pruefsumme) else None,
    }


def update_status() -> dict[str, Any]:
    ergebnis: dict[str, Any] = {"version": app_version(), "dienst": False, "android_app": None}
    try:
        roh = json.loads(_status_datei().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ergebnis
    if not isinstance(roh, dict):
        return ergebnis

    ergebnis["dienst"] = True
    for feld in _STAND_FELDER:
        ergebnis[feld] = roh.get(feld)
    ergebnis["neueste"] = _auswahl(roh.get("neueste"), _RELEASE_FELDER)
    ergebnis["android_app"] = _android_app(roh.get("neueste"))
    ergebnis["lauf"] = _auswahl(roh.get("lauf"), _LAUF_FELDER)
    verlauf = roh.get("verlauf")
    ergebnis["verlauf"] = [
        eintrag
        for eintrag in (
            _auswahl(e, _VERLAUF_FELDER)
            for e in (verlauf if isinstance(verlauf, list) else [])[:_VERLAUF_MAX]
        )
        if eintrag is not None
    ]
    return ergebnis
