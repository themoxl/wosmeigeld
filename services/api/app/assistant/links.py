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
  Gesundheitsbeleg     /erstattungen?document_id=<id>
  Police               /versicherungen?policy_id=<id>
  Schadenfall          /versicherungen?claim_id=<id>
  Buchung              /buchungen?transaction_id=<id>
  Haushaltsdokument    /dokumente?document_id=<id>
  Review-Inbox         /review
  Erstattungen         /erstattungen      (Uebersicht, wenn eine Liste zu lang ist)
  Versicherungen       /versicherungen    (Uebersicht, wenn eine Liste zu lang ist)
"""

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


def household_document(document_id: UUID | str, label: str | None) -> ToolLink:
    return ToolLink(
        label=_label(label, "Dokument"),
        path=_path("/dokumente", document_id=str(document_id)),
    )


def reimbursements_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Erstattungen"), path="/erstattungen")


def insurance_home(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Versicherungen"), path="/versicherungen")


def review_inbox(label: str | None = None) -> ToolLink:
    return ToolLink(label=_label(label, "Review-Inbox"), path="/review")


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
