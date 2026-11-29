"""Prueft, dass im Repo nur steht, was zu wosmeigeld selbst gehoert.

wosmeigeld ist oeffentlich, und was hier eingecheckt ist, landet ueber den
Update-Dienst (infra/update/) unveraendert auf den Installationen. Deshalb
schlaegt diese Pruefung an bei:

* Verweisen auf Planungsdokumente ("siehe docs/...-PLAN.md", "Etappe 3",
  "Phase 10", "Architekturplan") - Plaene gehoeren nicht ins Repo, und ein
  Verweis auf eine Datei, die es hier nicht gibt, hilft niemandem.
* Namen fremder Projekte, die mit wosmeigeld nichts zu tun haben.
* fest eingetragenen persoenlichen Werten: Adressen aus einem echten Heimnetz,
  absolute Pfade eines Arbeitsrechners oder einer NAS. Solche Werte kommen
  ueber `.env`; Beispiele nutzen die neutralen Adressen unten.
* Dateien, die nicht zum Produkt gehoeren (Entwuerfe, Mockups).

Eigene, nicht oeffentliche Suchbegriffe (z. B. der eigene Hostname) lassen
sich zusaetzlich in `.repo-hygiene.local` eintragen - eine Zeile je Begriff,
Gross-/Kleinschreibung egal. Die Datei steht in .gitignore, damit die Liste
selbst nicht verraet, wonach gesucht wird.

Aufruf:  python scripts/repo_hygiene.py      (Exitcode 1 bei Treffern)
Laeuft ausserdem als Test: services/api/tests/test_repo_hygiene.py
"""

from __future__ import annotations

import ipaddress
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
LOKALE_BEGRIFFE = REPO / ".repo-hygiene.local"

# Diese Pruefung selbst nennt die Muster zwangslaeufig beim Namen.
AUSGENOMMEN = {
    "scripts/repo_hygiene.py",
    "services/api/tests/test_repo_hygiene.py",
}
# Erzeugte Sperrdateien enthalten Paketnamen und Pruefsummen, keine Texte.
AUSGENOMMENE_ENDUNGEN = (".lock", "pnpm-lock.yaml")

# Verzeichnisse, die nicht ins Repo gehoeren.
VERBOTENE_ORDNER = ("mockups/", "plans/", "docs/plans/")

MUSTER: list[tuple[str, re.Pattern[str]]] = [
    (
        "Verweis auf ein Planungsdokument",
        re.compile(r"[A-Za-z0-9_-]*PLAN[A-Z0-9_-]*\.md|\bArchitekturplan\b", re.I),
    ),
    (
        "Etappen-/Phasennummer aus einem Plan",
        re.compile(r"\b(Etappe|Phase)[ -]?\d+[a-z]?\b"),
    ),
    (
        "Verweis auf einen Plan",
        re.compile(r"\b(siehe|laut|vgl\.?|gemaess|gemäß)\s+(den\s+|dem\s+)?Plan\b", re.I),
    ),
    (
        "fremdes Projekt",
        re.compile(
            r"\bSIAs?\b|sia_public|\bAudit[- ]?Companion\b|\bthea-next\b|\bKairos\b|\bMoira\b",
            re.I,
        ),
    ),
    (
        "absoluter Pfad eines Arbeitsrechners oder einer NAS",
        re.compile(
            r"\b[A-Za-z]:[\\/]+(Coding|Users)[\\/]"
            r"|/Users/[a-z0-9_.-]+/"
            r"|/[Vv]olume\d+/"
            r"|\binfra/nas/",
        ),
    ),
]

_PLAN_IM_DATEINAMEN = re.compile(r"(phase|etappe)[_-]?\d", re.I)

_IPV4 = re.compile(r"(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.])")

# Neutrale Beispieladressen fuer Doku und Tests. Alles andere aus privaten
# Netzen sieht nach einem echten Heimnetz aus.
BEISPIELNETZE = [
    ipaddress.ip_network(n)
    for n in ("192.168.0.0/24", "10.0.0.0/24", "172.16.0.0/24", "10.0.2.0/24")
]


@dataclass(frozen=True)
class Treffer:
    datei: str
    zeile: int
    grund: str
    text: str

    def __str__(self) -> str:
        return f"{self.datei}:{self.zeile}: {self.grund}: {self.text.strip()[:140]}"


def _eingecheckte_dateien() -> list[str]:
    ergebnis = subprocess.run(
        ["git", "ls-files", "-z"],
        cwd=REPO,
        capture_output=True,
        check=True,
    )
    return [p for p in ergebnis.stdout.decode("utf-8").split("\0") if p]


def _lokale_begriffe() -> list[str]:
    if not LOKALE_BEGRIFFE.exists():
        return []
    begriffe = []
    for zeile in LOKALE_BEGRIFFE.read_text(encoding="utf-8").splitlines():
        zeile = zeile.strip()
        if zeile and not zeile.startswith("#"):
            begriffe.append(zeile.lower())
    return begriffe


def _private_adresse(text: str) -> str | None:
    for kandidat in _IPV4.findall(text):
        try:
            adresse = ipaddress.ip_address(kandidat)
        except ValueError:
            continue
        if not adresse.is_private or adresse.is_loopback or adresse.is_unspecified:
            continue
        if adresse.is_link_local or adresse in ipaddress.ip_network("100.64.0.0/10"):
            continue
        # Docker-Standardbruecke, in Compose-/Docker-Doku ueblich.
        if adresse in ipaddress.ip_network("172.17.0.0/16"):
            continue
        if any(adresse in netz for netz in BEISPIELNETZE):
            continue
        return kandidat
    return None


def pruefe_text(datei: str, text: str, lokale: list[str] | None = None) -> list[Treffer]:
    treffer: list[Treffer] = []
    lokale = lokale or []
    for nummer, zeile in enumerate(text.splitlines(), start=1):
        for grund, muster in MUSTER:
            if muster.search(zeile):
                treffer.append(Treffer(datei, nummer, grund, zeile))
        adresse = _private_adresse(zeile)
        if adresse:
            treffer.append(
                Treffer(
                    datei,
                    nummer,
                    f"Adresse aus einem echten Heimnetz ({adresse}) - "
                    "Beispiele aus 192.168.0.0/24 oder 10.0.0.0/24 nehmen",
                    zeile,
                )
            )
        klein = zeile.lower()
        for begriff in lokale:
            if begriff in klein:
                treffer.append(Treffer(datei, nummer, "Begriff aus .repo-hygiene.local", zeile))
    return treffer


def pruefe_repo() -> list[Treffer]:
    lokale = _lokale_begriffe()
    treffer: list[Treffer] = []
    for datei in _eingecheckte_dateien():
        if datei in AUSGENOMMEN or datei.endswith(AUSGENOMMENE_ENDUNGEN):
            continue
        if datei.startswith(VERBOTENE_ORDNER):
            treffer.append(Treffer(datei, 0, "Datei gehoert nicht ins Repo", datei))
            continue
        if _PLAN_IM_DATEINAMEN.search(datei):
            treffer.append(Treffer(datei, 0, "Etappen-/Phasennummer im Dateinamen", datei))
        for begriff in lokale:
            if begriff in datei.lower():
                treffer.append(Treffer(datei, 0, "Begriff aus .repo-hygiene.local im Pfad", datei))
        pfad = REPO / datei
        try:
            roh = pfad.read_bytes()
        except (FileNotFoundError, IsADirectoryError):
            continue
        if b"\0" in roh[:8192]:
            continue  # Binaerdatei
        treffer.extend(pruefe_text(datei, roh.decode("utf-8", errors="replace"), lokale))
    return treffer


def main() -> int:
    treffer = pruefe_repo()
    for t in treffer:
        print(t)
    if treffer:
        hinweis = f"\n{len(treffer)} Treffer - siehe Kopf von scripts/repo_hygiene.py."
        print(hinweis, file=sys.stderr)
        return 1
    print("Repo sauber.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
