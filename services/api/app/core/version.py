"""Versionsnummer dieser Installation.

Es gibt genau eine Quelle: die Datei `VERSION` im Repo-Root. Die Release-
Images bekommen sie beim Bauen zusaetzlich als WOSMEIGELD_BUILD_VERSION
eingebrannt (siehe .github/workflows/release.yml); diese gewinnt, weil sie
sagt, was tatsaechlich im Image steckt - eine .env kann sie nicht verbiegen.
"""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

UNBEKANNT = "0.0.0-dev"


@lru_cache(maxsize=1)
def app_version() -> str:
    eingebrannt = os.environ.get("WOSMEIGELD_BUILD_VERSION", "").strip()
    if eingebrannt:
        return eingebrannt
    for verzeichnis in Path(__file__).resolve().parents:
        datei = verzeichnis / "VERSION"
        if datei.is_file():
            return datei.read_text(encoding="utf-8").strip() or UNBEKANNT
    return UNBEKANNT
