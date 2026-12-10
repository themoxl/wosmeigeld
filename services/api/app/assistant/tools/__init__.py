"""Die Fachwerkzeuge des KI-Felds (nur lesend - E5).

domain_tools() liefert die Werkzeuge in fester Reihenfolge: zuerst die freie
Auswertung (describe_fields, query_analytics), dann die Fachsichten, zuletzt
suggest_action (Vorschlagskarten, tools/proposals.py - schreibt ebenfalls
nichts). Seiten- und Wiederoeffnungswerkzeuge (result_page, reopen_result)
gehoeren der Schleife, nicht hierher.

Werkzeuggruppen (docs/THEA.md 4.8): tool_groups() teilt dieselben Werkzeuge
in Themen auf - zentral hier, ueber die Modul-Listen; finance.TOOLS ist nach
Nutzerfragen in finanzen und vertraege geteilt. Passen Systemauftrag und alle
Definitionen nicht mit Reserve ins Fenster (kleine lokale Modelle), bietet
der Lauf nur open_tools an und laedt eine Gruppe erst, wenn das Modell sie
oeffnet (app/assistant/runner.py). Jedes Werkzeug aus domain_tools() steht
in genau einer Gruppe (tests/test_thea_tool_groups.py).

Keine Websuche: Das Werkzeugset von Thea enthaelt kein Werkzeug, das ins Netz
geht, und app/assistant importiert weder searxng_service noch einen anderen
Web-Zugriff (docs/THEA.md, Leitplanke 5 - keine Websuche im selben Lauf wie
private Daten). tests/test_thea_web_lock.py haelt das fest.

start_context() sammelt die Fakten fuer den ersten Prompt; den Feldkatalog
dazu liefert field_catalog_text().
"""

from dataclasses import dataclass
from datetime import date
from typing import Any
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.tools import (
    analytics,
    deadlines,
    documents,
    finance,
    grocery,
    guide,
    inbox,
    insurance,
    open_payments,
    projects,
    proposals,
    reimbursements,
)
from app.assistant.tools.analytics import field_catalog_text
from app.assistant.tools.base import ToolSpec

__all__ = ["ToolGroup", "domain_tools", "field_catalog_text", "start_context", "tool_groups"]

# Aus finance.TOOLS: was nach Vertraegen, Zielen und der Zukunft fragt. Der
# Rest (Konten, Monat, Kosten, Budget, Kategorien, Buchung, Empfehlungen)
# bleibt in finanzen.
_CONTRACT_TOOLS = frozenset(
    {"contracts", "contract", "contract_summary", "goals", "net_worth", "forecast", "reserves"}
)


@dataclass(frozen=True)
class ToolGroup:
    """Ein Thema fuer den kompakten Modus.

    name           Wert fuer open_tools({"group": ...})
    summary        eine Zeile im Systemauftrag
    specs          die Werkzeuge der Gruppe
    field_catalog  beim Oeffnen kommt der Feldkatalog von query_analytics als
                   Ergebnis mit (im kompakten Modus steht er nicht im
                   Systemauftrag)"""

    name: str
    summary: str
    specs: tuple[ToolSpec, ...]
    field_catalog: bool = False


def tool_groups() -> list[ToolGroup]:
    return [
        ToolGroup(
            "auswertung",
            "freie Auswertungen über Buchungen (query_analytics, Feldkatalog)",
            analytics.TOOLS,
            field_catalog=True,
        ),
        ToolGroup(
            "finanzen",
            "Konten, Monatsübersicht, Cashflow, Fix-/variable Kosten, Budget, Kategorien, "
            "Einzelbuchung, Empfehlungen",
            tuple(spec for spec in finance.TOOLS if spec.name not in _CONTRACT_TOOLS),
        ),
        ToolGroup(
            "vertraege",
            "Verträge mit Kündigungsfristen, Ziele, Rücklagen, Vorschau, Vermögen",
            tuple(spec for spec in finance.TOOLS if spec.name in _CONTRACT_TOOLS),
        ),
        ToolGroup(
            "erstattungen",
            "Erstattungsfälle, Belege in Akten, Kette Rechnung/Bescheid/Bank abgeglichen",
            reimbursements.TOOLS,
        ),
        ToolGroup("versicherungen", "Policen und Schadenfälle", insurance.TOOLS),
        ToolGroup(
            "vorhaben",
            "Vorhaben, Kostenplan, Finanzierungsstand und gespeicherter Förderkatalog/-check",
            projects.TOOLS,
        ),
        ToolGroup(
            "lebensmittel",
            "Gerichte, Zutaten, Kosten, Menü-Budgetrechnung und gespeicherter Essensplan",
            grocery.TOOLS,
        ),
        ToolGroup(
            "fristen",
            "Fristen (auch angenommene), offene Prüfungen (Review-Inbox) und offene "
            "Zahlungen - was noch zu bezahlen ist",
            (*deadlines.TOOLS, *inbox.TOOLS, *open_payments.TOOLS),
        ),
        ToolGroup(
            "dokumente",
            "Haushaltsdokumente und Akten suchen, Seiten lesen, Vertragsprüfung "
            "Dokument/Vertrag/Bank",
            documents.TOOLS,
        ),
        ToolGroup(
            "hilfe",
            "Bedienung der App: wo man etwas hochlädt oder einstellt, Formate, Abläufe; Stand "
            "der Importe und der Dokumentverarbeitung",
            guide.TOOLS,
        ),
        ToolGroup("vorschlaege", "Änderungsvorschläge als Karte (suggest_action)", proposals.TOOLS),
    ]


def domain_tools() -> list[ToolSpec]:
    return [
        *analytics.TOOLS,
        *finance.TOOLS,
        *reimbursements.TOOLS,
        *insurance.TOOLS,
        *projects.TOOLS,
        *grocery.TOOLS,
        *deadlines.TOOLS,
        *inbox.TOOLS,
        *open_payments.TOOLS,
        *documents.TOOLS,
        *guide.TOOLS,
        *proposals.TOOLS,
    ]


async def start_context(session: AsyncSession, household_id: UUID, today: date) -> dict[str, Any]:
    """Startkontext, nur lesend (in read_only_session aufzurufen): heutiges
    Datum, Zeitraum und Anzahl der Buchungen, Konten mit aktuellem Saldo in
    Euro."""
    return await finance.start_context_facts(session, household_id, today)
