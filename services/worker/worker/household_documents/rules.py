"""Regelschicht des Haushalts-DMS: Dokumenttyp und Dokumentdatum ohne KI.

Der Typ wird ueber Stichwoerter geschaetzt. Jedes Stichwort zaehlt einmal,
egal wie oft es vorkommt - sonst gewaenne ein langes Bedingungswerk mit
hundertfachem "Vertrag" gegen das eine Wort "Preisanpassung" im Betreff.
Sicher ist die Regel erst mit klarem Abstand zum Zweitplatzierten; sonst
entscheidet bei eingeschalteter KI das Modell, ohne KI bleibt die Vermutung
der Regel (oder 'other').
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date

from worker.household_documents.evidence import dates_in

# (Stichwort als Wortanfang, Gewicht). Gewicht 4: das Wort benennt den Typ
# fuer sich allein. 1-2: typisch, aber auch anderswo zu lesen.
_KEYWORDS: dict[str, tuple[tuple[str, int], ...]] = {
    "price_change": (
        ("preisanpassung", 4),
        ("preiserhöhung", 4),
        ("preiserhoehung", 4),
        ("preisänderung", 4),
        ("preisaenderung", 4),
        ("beitragsanpassung", 4),
        ("beitragserhöhung", 4),
        ("beitragserhoehung", 4),
        ("neuer preis", 2),
        ("neue preise", 2),
        ("neuer beitrag", 2),
        ("sonderkündigungsrecht", 2),
        ("sonderkuendigungsrecht", 2),
    ),
    "contract": (
        ("vertragsbestätigung", 4),
        ("vertragsbestaetigung", 4),
        ("mietvertrag", 4),
        ("darlehensvertrag", 4),
        ("auftragsbestätigung", 3),
        ("auftragsbestaetigung", 3),
        ("mindestlaufzeit", 3),
        ("mindestvertragslaufzeit", 3),
        ("vertragslaufzeit", 2),
        ("kündigungsfrist", 2),
        ("kuendigungsfrist", 2),
        ("vertragsbeginn", 2),
        ("vertragsnummer", 1),
        ("kundennummer", 1),
        ("vertrag", 1),
    ),
    "policy": (
        ("versicherungsschein", 4),
        ("police", 3),
        ("versicherungsbeginn", 3),
        ("versicherungsnummer", 2),
        ("versicherungsnehmer", 2),
        ("deckungssumme", 2),
        ("versicherungsbedingungen", 2),
        ("versicherungssumme", 2),
        ("selbstbeteiligung", 1),
    ),
    "invoice": (
        ("rechnungsnummer", 3),
        ("rechnungsdatum", 3),
        ("rechnung", 2),
        ("zahlbar bis", 2),
        ("rechnungsbetrag", 2),
        ("leistungszeitraum", 1),
        ("ust-idnr", 1),
    ),
    "receipt": (
        ("kassenbon", 4),
        ("kassenbeleg", 4),
        ("quittung", 4),
        ("bon-nr", 3),
        ("rückgeld", 3),
        ("rueckgeld", 3),
        ("bar bezahlt", 2),
        ("kartenzahlung", 1),
    ),
    "statement": (
        ("kontoauszug", 4),
        ("depotauszug", 4),
        ("umsatzübersicht", 3),
        ("umsatzuebersicht", 3),
        ("alter saldo", 3),
        ("neuer saldo", 3),
        ("kontostand", 2),
    ),
    "tax": (
        ("steuerbescheid", 4),
        ("lohnsteuerbescheinigung", 4),
        ("jahressteuerbescheinigung", 4),
        ("einkommensteuer", 3),
        ("finanzamt", 3),
        ("grundsteuer", 3),
        ("steuernummer", 2),
        ("steuer-id", 2),
        ("steuerliche identifikationsnummer", 2),
    ),
    "payslip": (
        ("gehaltsabrechnung", 4),
        ("lohnabrechnung", 4),
        ("entgeltabrechnung", 4),
        ("verdienstabrechnung", 4),
        ("bezügemitteilung", 4),
        ("bezuegemitteilung", 4),
        ("gesamtbrutto", 3),
        ("bruttobezüge", 3),
        ("nettobezüge", 3),
        ("nettoverdienst", 3),
    ),
    "utility_bill": (
        ("verbrauchsabrechnung", 4),
        ("nebenkostenabrechnung", 4),
        ("betriebskostenabrechnung", 4),
        ("heizkostenabrechnung", 4),
        ("jahresabrechnung", 3),
        ("zählerstand", 3),
        ("zaehlerstand", 3),
        ("zählernummer", 3),
        ("zaehlernummer", 3),
        ("kwh", 2),
        ("abschlag", 2),
    ),
}
_PATTERNS: dict[str, tuple[tuple[re.Pattern[str], int], ...]] = {
    doc_type: tuple(
        (re.compile(r"(?<![\wäöüß])" + re.escape(keyword), re.IGNORECASE), weight)
        for keyword, weight in keywords
    )
    for doc_type, keywords in _KEYWORDS.items()
}
# Ab hier benennt die Regel den Typ ueberhaupt ...
_MIN_SCORE = 2
# ... und ab hier mit genug Abstand zum Zweitplatzierten sicher.
_SURE_SCORE = 4
_SURE_MARGIN = 2


@dataclass(frozen=True)
class TypeGuess:
    doc_type: str | None
    confident: bool
    scores: dict[str, int]


def classify(text: str) -> TypeGuess:
    scores = {
        doc_type: sum(weight for pattern, weight in patterns if pattern.search(text))
        for doc_type, patterns in _PATTERNS.items()
    }
    ranked = sorted(scores.items(), key=lambda item: item[1], reverse=True)
    (best, best_score), (_second, second_score) = ranked[0], ranked[1]
    if best_score < _MIN_SCORE:
        return TypeGuess(None, False, scores)
    confident = best_score >= _SURE_SCORE and best_score - second_score >= _SURE_MARGIN
    return TypeGuess(best, confident, scores)


_LABELLED_DATE = re.compile(
    r"(?<![\wäöüß])(?:datum|rechnungsdatum|ausstellungsdatum|erstellt am|stand)"
    r"\s*[:#]?\s*(\d{1,2}\.\d{1,2}\.\d{2,4})",
    re.IGNORECASE,
)
_BIRTH_CONTEXT = re.compile(r"geb(?:oren|urtsdatum)?\.?(?:\s*(?:am|:))?\s*$", re.IGNORECASE)
_DATE_TOKEN = re.compile(
    r"(?<!\d)\d{1,2}\.\d{1,2}\.(?:\d{4}|\d{2})(?!\d)"
    r"|(?<!\d)\d{1,2}\.?\s*[A-Za-zÄÖÜäöüß]{3,9}\.?\s+\d{4}(?!\d)"
)


def guess_document_date(first_page: str, today: date | None = None) -> date | None:
    """Datum des Schreibens: ein beschriftetes Datum, sonst das erste
    plausible Datum der ersten Seite, das kein Geburtsdatum ist."""
    limit = (today or date.today()).year + 1

    def plausible(value: date) -> bool:
        return 1950 <= value.year <= limit

    for match in _LABELLED_DATE.finditer(first_page):
        found = [value for value in dates_in(match.group(1)) if plausible(value)]
        if found:
            return found[0]
    for match in _DATE_TOKEN.finditer(first_page):
        if _BIRTH_CONTEXT.search(first_page[max(0, match.start() - 25) : match.start()]):
            continue
        found = [value for value in dates_in(match.group(0)) if plausible(value)]
        if found:
            return found[0]
    return None
