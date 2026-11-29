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


def _status_datei() -> Path:
    return Path(os.environ.get("UPDATE_STATE_DIR", "/update-state")) / "status.json"


def _auswahl(quelle: Any, felder: tuple[str, ...]) -> dict[str, Any] | None:
    if not isinstance(quelle, dict):
        return None
    return {feld: quelle.get(feld) for feld in felder}


def update_status() -> dict[str, Any]:
    ergebnis: dict[str, Any] = {"version": app_version(), "dienst": False}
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
