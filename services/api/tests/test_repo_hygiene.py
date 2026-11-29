"""Schranke: im oeffentlichen Repo steht nur, was zu wosmeigeld gehoert.

Die eigentliche Pruefung steht in scripts/repo_hygiene.py (dort auch, was
warum verboten ist). Dieser Test laesst sie bei jedem pytest-Lauf mitlaufen,
damit ein Plan-Verweis, ein fremder Projektname oder eine echte Heimnetz-
Adresse nicht erst beim Veroeffentlichen auffaellt.
"""

from __future__ import annotations

import importlib.util
import shutil
import sys
from pathlib import Path

import pytest

_SKRIPT = Path(__file__).resolve().parents[3] / "scripts" / "repo_hygiene.py"


def _lade():
    spec = importlib.util.spec_from_file_location("repo_hygiene", _SKRIPT)
    assert spec and spec.loader
    modul = importlib.util.module_from_spec(spec)
    # dataclasses schlagen beim Aufloesen der Annotationen im Modul nach.
    sys.modules[spec.name] = modul
    spec.loader.exec_module(modul)
    return modul


@pytest.mark.skipif(shutil.which("git") is None, reason="git nicht verfuegbar")
def test_repo_enthaelt_nur_wosmeigeld() -> None:
    treffer = _lade().pruefe_repo()
    assert not treffer, "\n" + "\n".join(str(t) for t in treffer[:60])


def test_muster_greifen() -> None:
    hygiene = _lade()

    def gruende(text: str) -> list[str]:
        return [t.grund for t in hygiene.pruefe_text("x", text)]

    assert gruende("# siehe docs/VERTRAEGE-PLAN.md, Abschnitt 3")
    assert gruende("// Etappe 3: Offline-Kern")
    assert gruende("Phase 10 laut Plan")
    assert gruende("uebernommen aus SIA")
    assert gruende(r"C:\Coding\irgendwas")
    assert gruende("http://192.168.178.40:1234/v1")
    assert not gruende("http://192.168.0.20:1234/v1")
    assert not gruende("http://127.0.0.1:55321")
    assert not gruende("Schritt 2 von 3")
    lokal = hygiene.pruefe_text("x", "mein-hostname.local", ["mein-hostname"])
    assert lokal
