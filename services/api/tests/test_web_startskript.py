"""Startskript des Web-Images (apps/web/docker-entrypoint.sh).

Es schreibt beim Start runtime-config.js mit Supabase-Adresse und Anon-Key.
Liefert es leere Werte, bleibt die Weboberflaeche ohne Fehlermeldung weiss -
genau das ist mit einem fehlerhaften sed-Ausdruck schon einmal passiert.
Hier laeuft es mit dem sh und sed dieses Rechners; die CI prueft es
zusaetzlich im BusyBox des Release-Basis-Images (.github/workflows/ci.yml).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

_SKRIPT = Path(__file__).resolve().parents[3] / "apps" / "web" / "docker-entrypoint.sh"
_SH = shutil.which("sh")

pytestmark = pytest.mark.skipif(_SH is None, reason="kein sh auf diesem Rechner")


def _starte(tmp_path: Path, **werte: str) -> subprocess.CompletedProcess[str]:
    umgebung = {k: v for k, v in os.environ.items() if not k.startswith("WOSMEIGELD_")}
    umgebung.update(werte)
    umgebung["WOSMEIGELD_RUNTIME_CONFIG"] = str(tmp_path / "runtime-config.js")
    assert _SH is not None
    return subprocess.run(
        [_SH, str(_SKRIPT), _SH, "-c", "echo gestartet"],
        capture_output=True,
        encoding="utf-8",
        env=umgebung,
        timeout=30,
    )


def _konfiguration(tmp_path: Path) -> dict[str, str]:
    text = (tmp_path / "runtime-config.js").read_text(encoding="utf-8")
    rumpf = re.search(r"window\.__WOSMEIGELD_CONFIG__ = (\{.*\});", text, re.S)
    assert rumpf, text
    # Die Schluessel stehen ohne Anfuehrungszeichen; die Werte sind
    # JS-Zeichenketten mit denselben Maskierungen wie JSON.
    als_json = re.sub(r"^(\s*)(\w+):", r'\1"\2":', rumpf.group(1), flags=re.M)
    return json.loads(als_json)


def test_werte_kommen_unveraendert_an(tmp_path: Path) -> None:
    schluessel = 'schl"uessel\\mit/zeichen'
    lauf = _starte(
        tmp_path,
        WOSMEIGELD_SUPABASE_URL="http://beispiel.test:8000",
        WOSMEIGELD_SUPABASE_ANON_KEY=schluessel,
        WOSMEIGELD_API_BASE_URL="/",
    )
    assert lauf.returncode == 0, lauf.stderr
    assert "gestartet" in lauf.stdout  # danach startet der eigentliche Dienst
    assert _konfiguration(tmp_path) == {
        "supabaseUrl": "http://beispiel.test:8000",
        "supabaseAnonKey": schluessel,
        "apiBaseUrl": "/",
    }


def test_ohne_werte_bleiben_sie_leer(tmp_path: Path) -> None:
    lauf = _starte(tmp_path)
    assert lauf.returncode == 0, lauf.stderr
    assert _konfiguration(tmp_path) == {"supabaseUrl": "", "supabaseAnonKey": "", "apiBaseUrl": ""}
