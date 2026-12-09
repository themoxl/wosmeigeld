"""Gemeinsame Begriffe und Muster fuer Gesundheitsbelege.

Eine Quelle fuer zwei Fragen: Die PKV-Auslese (processor._deterministic_fields)
bestimmt daraus den Belegtyp, die DMS-Erkennung
(household_documents.health_detection) entscheidet damit, ob ein Dokument
ueberhaupt ein Gesundheitsbeleg ist. Begriffe sind klein geschrieben; die
Auslese sucht sie als Teilzeichenkette, die Erkennung nur am Wortanfang.
"""

from __future__ import annotations

import re

# Belegtypen der PKV-Auslese, in der Reihenfolge, in der _deterministic_fields
# sie prueft.
BENEFIT_TERMS = (
    "leistungsabrechnung",
    "erstattungsbetrag",
    "beihilfebescheid",
    "beihilfefestsetzung",
    "festsetzungsbescheid",
)
PRESCRIPTION_TERMS = ("rezept", "verordnung")
REQUEST_TERMS = ("nachforderung", "weitere unterlagen")
# Die Belegfotos aus der Versicherungs-App tragen genau diesen Kopf.
SUBMISSION_TERMS = ("einreichung", "eingangsdatum")
INVOICE_TERMS = ("rechnung", "honorar")

# Die Belegtabelle einer Leistungsabrechnung hat ein festes Format:
#   "01 Ambulante Vorsorgeuntersuchung TAR2+ 200,00 200,00 200,00 2025"
#    Nr Leistungsart              Tarif  Re.-Betrag  erstattungsf.  Erstattung  Jahr
# Nicht erstattete Positionen tragen nur den Rechnungsbetrag:
#   "01 nicht abgerechnete Kosten, siehe Erlaeuterung 50,00"
# Das ist verlaesslich genug fuer Regeln - anders als eine freie Rechnung.
MONEY = r"(?:\d{1,3}(?:\.\d{3})*|\d+),\d{2}"
BELEG_LINE = re.compile(
    rf"^(\d{{2}})\s+.+?\s+({MONEY})(?:\s+({MONEY}))?(?:\s+({MONEY}))?(?:\s+(\d{{4}}))?\s*$",
    re.MULTILINE,
)
PATIENT_LINE = re.compile(
    r"^([A-ZÄÖÜ][\wÄÖÜäöüß.\-]+(?: [A-ZÄÖÜ][\wÄÖÜäöüß.\-]+)+),\s*geb\.\s*\d{1,2}\.\d{1,2}\.\d{4}",
    re.MULTILINE,
)
# Die dritte Spalte der Belegzeile ist die Erstattung *nach Tarif*, also vor
# Abzug des Selbstbehalts. Danach folgt ggf. eine "-- Selbstbehalt"-Zeile und
# erst die Summenzeile nennt, was wirklich fliesst:
#   "Summe der Rechnungsbetraege / Erstattung 400,00 250,00"
# Wer die Belegzeile als Erstattung nimmt, meldet Geld als erstattet, das der
# Selbstbehalt aufgezehrt hat. Das Zeichen zwischen "betr" und "ge" wird
# tolerant behandelt, weil Umlaute je nach PDF-Schrift verloren gehen.
SUM_LINE = re.compile(
    rf"Summe der Rechnungsbetr.{{0,3}}ge\s*/\s*Erstattung\s+({MONEY})\s+({MONEY})"
)
PAYOUT_LINE = re.compile(rf"Auszahlungsbetrag\s+({MONEY})", re.IGNORECASE)

# Eine nicht erstattete Position traegt nur den Rechnungsbetrag und diesen Text.
# Sie steht unter derselben Beleg-Nr wie ihre Hauptzeile oder allein, wenn der
# ganze Beleg nicht abgerechnet wurde (oft: schon einmal eingereicht).
NOT_BILLED = re.compile(r"nicht\s+abgerechnet", re.IGNORECASE)
# Der Selbstbehalt folgt der Belegzeile, deren Erstattung er mindert:
#   "-- Selbstbehalt TAR1+ - 28,52 2026"
DEDUCTIBLE_LINE = re.compile(
    rf"^--[ \t]*Selbstbehalt\b[^\n]*?-[ \t]*({MONEY})", re.IGNORECASE | re.MULTILINE
)

# Kopf des Einreichungsblatts der Versicherungs-App, immer auf Seite 1:
#   "Einreichung: 10000042"
#   "Eingangsdatum: 03.11.2026 14:12"
#   "Dokumente: 2"
# Verankert und nur fuer die PKV-Auslese. Die DMS-Erkennung hat eigene
# Titelmuster; ein Apothekenbeleg mit "Rezept" darauf darf diesen Kopf nicht
# ueberstimmen.
SUBMISSION_HEADER = re.compile(
    r"^[ \t]*Einreichung[ \t]*:?[ \t]*(\d{4,})\b", re.IGNORECASE | re.MULTILINE
)
SUBMISSION_RECEIVED = re.compile(
    r"\bEingangsdatum[ \t]*:?[ \t]*(\d{1,2}\.\d{1,2}\.\d{4})", re.IGNORECASE
)
SUBMISSION_DOCUMENTS = re.compile(
    r"^[ \t]*Dokumente[ \t]*:?[ \t]*(\d{1,3})\b", re.IGNORECASE | re.MULTILINE
)

# Grobe Belegart statt Leistungsart: welche Art Beleg es ist, nie welche
# Leistung. Reihenfolge zaehlt ("Zahnaerztliche ..." ist Zahnarzt, nicht Arzt).
RECEIPT_KIND_TERMS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("pharmacy", ("arznei", "verbandmittel", "apotheke", "pzn")),
    ("dentist", ("zahn", "kieferorthop")),
    ("hospital", ("stationär", "stationaer", "krankenhaus", "klinikum")),
    ("therapy", ("heilmittel", "physiotherap", "krankengymnast", "ergotherap", "logopäd",
                 "logopaed")),
    ("aid", ("hilfsmittel",)),
    ("vision", ("sehhilfe", "brille", "kontaktlinse")),
    ("doctor", ("ambulant", "ärztlich", "aerztlich", "arzt", "vorsorge", "labor", "impfung",
                "heilpraktiker", "praxis")),
)
RECEIPT_KINDS = tuple(kind for kind, _terms in RECEIPT_KIND_TERMS) + ("other",)


def receipt_kind(text: str) -> str | None:
    """Belegart aus Leistungsart oder Belegtext - oder None, wenn nichts passt."""
    lowered = text.lower()
    return next(
        (kind for kind, terms in RECEIPT_KIND_TERMS if any(term in lowered for term in terms)),
        None,
    )
