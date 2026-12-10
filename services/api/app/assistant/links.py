"""Verweise von Thea in die Web-App.

Thea fuehrt nicht mit Zeiger und Vorausfuellen durch die Oberflaeche, sondern
gibt direkte Links auf den Vertrag, den Fall, die Police oder das Dokument.
Die Pfade entstehen ausschliesslich hier, aus Kennungen, die ein Werkzeug
unter RLS gelesen hat - nie aus Modelltext. Die Web-App wertet die
Query-Parameter aus und oeffnet das Objekt direkt.

Vereinbarte Routen (apps/web muss sie bedienen):

  Vertrag              /fixkosten?contract_id=<id>
  Einnahme-Vertrag     /fixkosten?richtung=einnahmen&contract_id=<id>
  Erstattungsfall      /erstattungen?case_id=<id>
  Akte in Erstattungen /erstattungen?collection_id=<id>
  Gesundheitsbeleg     /erstattungen?document_id=<id>
  Police               /versicherungen?policy_id=<id>
  Schadenfall          /versicherungen?claim_id=<id>
  Buchung              /buchungen?transaction_id=<id>
  Haushaltsdokument    /dokumente?document_id=<id>
  Review-Inbox         /review
  Erstattungen         /erstattungen      (Uebersicht, wenn eine Liste zu lang ist)
  Versicherungen       /versicherungen    (Uebersicht, wenn eine Liste zu lang ist)

Seiten fuer Fragen zur Bedienung (Gruppe hilfe, tools/guide.py):

  Offene Zahlungen     /zahlungen
  Offene Zahlung       /zahlungen?payment_id=<id>
  Importe              /importe
  Dokumente            /dokumente
  Vertraege            /fixkosten
  Regeln               /regeln
  Einstellungen        /einstellungen?tab=<haushalt|mitglieder|anzeige|ki|paperless|
                         sicherung|system>
  Thea                 /assistent
"""

from datetime import date
from typing import Final
from urllib.parse import urlencode
from uuid import UUID

from app.assistant.tools.base import ToolLink, mask_text

_LABEL_MAX = 80


def _label(label: str | None, fallback: str) -> str:
    text = mask_text((label or "").strip()) or fallback
    return text if len(text) <= _LABEL_MAX else text[: _LABEL_MAX - 1] + "…"


def _path(base: str, **params: str) -> str:
    return f"{base}?{urlencode(params)}" if params else base


def contract(contract_id: UUID | str, label: str | None, *, income: bool = False) -> ToolLink:
    params = {"richtung": "einnahmen"} if income else {}
    params["contract_id"] = str(contract_id)
    return ToolLink(label=_label(label, "Vertrag"), path=_path("/fixkosten", **params))


def reimbursement_case(case_id: UUID | str, label: str | None) -> ToolLink:
    return ToolLink(
        label=_label(label, "Erstattungsfall"),
        path=_path("/erstattungen", case_id=str(case_id)),
    )


def reimbursement_collection(collection_id: UUID | str, label: str | None) -> ToolLink:
    """Akte als Filter in Erstattungen (ID aus einer RLS-Leseabfrage)."""
    return ToolLink(
        label=_label(label, "Akte"),
        path=_path("/erstattungen", collection_id=str(collection_id)),
    )


def health_document(document_id: UUID | str, label: str | None) -> ToolLink:
    return ToolLink(
        label=_label(label, "Beleg"),
        path=_path("/erstattungen", document_id=str(document_id)),
    )


def insurance_policy(policy_id: UUID | str, label: str | None) -> ToolLink:
    return ToolLink(
        label=_label(label, "Police"),
        path=_path("/versicherungen", policy_id=str(policy_id)),
    )


def insurance_claim(claim_id: UUID | str, label: str | None) -> ToolLink:
    return ToolLink(
        label=_label(label, "Schadenfall"),
        path=_path("/versicherungen", claim_id=str(claim_id)),
    )


def transaction(transaction_id: UUID | str, label: str | None) -> ToolLink:
    return ToolLink(
        label=_label(label, "Buchung"),
        path=_path("/buchungen", transaction_id=str(transaction_id)),
    )


def household_document(
    document_id: UUID | str, label: str | None, *, page: int | None = None
) -> ToolLink:
    params = {"document_id": str(document_id)}
    if page is not None and 1 <= page <= 500:
        params["page"] = str(page)
    return ToolLink(
        label=_label(label, "Dokument"),
        path=_path("/dokumente", **params),
    )


def document_collection(collection_id: UUID | str, label: str | None) -> ToolLink:
    return ToolLink(
        label=_label(label, "Akte"),
        path=_path("/dokumente", collection_id=str(collection_id)),
    )


def reimbursements_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Erstattungen"), path="/erstattungen")


def insurance_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Versicherungen"), path="/versicherungen")


def review_inbox(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Review-Inbox"), path="/review")


def imports_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Importe"), path="/importe")


def documents_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Dokumente"), path="/dokumente")


def contracts_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Verträge"), path="/fixkosten")


def rules_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Regeln"), path="/regeln")


def assistant_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Thea"), path="/assistent")


# Reiter der Einstellungsseite (apps/web: SettingsPage, ?tab=).
SETTINGS_TABS: Final = {
    "haushalt": "Einstellungen › Haushalt",
    "mitglieder": "Einstellungen › Mitglieder",
    "anzeige": "Einstellungen › Anzeige",
    "bank": "Einstellungen › Bankverbindungen",
    "paperless": "Einstellungen › Paperless",
    "ki": "Einstellungen › KI",
    "homeassistant": "Einstellungen › Home Assistant",
    "sicherung": "Einstellungen › Sicherung",
    "system": "Einstellungen › System",
}


def open_payments_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Offene Zahlungen"), path="/zahlungen")


def open_payment(payment_id: UUID | str, label: str | None) -> ToolLink:
    return ToolLink(
        label=_label(label, "Zahlung"), path=_path("/zahlungen", payment_id=str(payment_id))
    )


def notes_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Notizen"), path="/notizen")


def settings(tab: str) -> ToolLink:
    if tab not in SETTINGS_TABS:
        raise ValueError(f"unbekannter Reiter der Einstellungen: {tab}")
    return ToolLink(label=SETTINGS_TABS[tab], path=_path("/einstellungen", tab=tab))


def project(
    project_id: UUID, label: str | None, *, scenario_id: UUID | None = None,
    tab: str | None = None,
) -> ToolLink:
    params: dict[str, str] = {}
    if tab:
        params["tab"] = tab
    if scenario_id:
        params["scenario_id"] = str(scenario_id)
    return ToolLink(
        label=_label(label, "Vorhaben"), path=_path(f"/vorhaben/{project_id}", **params)
    )


def projects_home() -> ToolLink:
    return ToolLink(label="Vorhaben", path="/vorhaben")


def funding_program(
    program_id: UUID, label: str | None, *, version_id: UUID | None = None
) -> ToolLink:
    params = {"program_id": str(program_id)}
    if version_id is not None:
        params["version_id"] = str(version_id)
    return ToolLink(
        label=_label(label, "Förderprogramm"),
        path=_path("/foerderungen", **params),
    )


def funding_check(project_id: UUID, scenario_id: UUID) -> ToolLink:
    return ToolLink(
        label="Fördercheck",
        path=_path(
            "/foerderungen", tab="pruefung", project_id=str(project_id),
            scenario_id=str(scenario_id),
        ),
    )


def funding_home() -> ToolLink:
    return ToolLink(label="Förderkatalog", path="/foerderungen")


def dish(dish_id: UUID | str, label: str | None) -> ToolLink:
    return ToolLink(
        label=_label(label, "Gericht"), path=_path("/lebensmittel", dish_id=str(dish_id))
    )


def grocery_catalog() -> ToolLink:
    return ToolLink(label="Gerichte", path=_path("/lebensmittel", tab="gerichte"))


def grocery_week(week_start: date | None = None) -> ToolLink:
    params = {"tab": "essensplan"}
    if week_start is not None:
        params["week_start"] = week_start.isoformat()
    return ToolLink(
        label=f"Essensplan ab {week_start:%d.%m.%Y}" if week_start else "Essensplan",
        path=_path("/lebensmittel", **params),
    )


def dedupe(links: list[ToolLink] | tuple[ToolLink, ...]) -> tuple[ToolLink, ...]:
    """Gleiche Pfade nur einmal, Reihenfolge des ersten Auftretens."""
    seen: set[str] = set()
    out: list[ToolLink] = []
    for link in links:
        if link.path in seen:
            continue
        seen.add(link.path)
        out.append(link)
    return tuple(out)
