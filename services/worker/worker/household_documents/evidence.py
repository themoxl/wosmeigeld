"""Fundstellen fuer Haushaltsdokumente.

Koordinaten eines Modells werden nie uebernommen. Eine Fundstelle entsteht
ausschliesslich, indem der zitierte Ausschnitt oder der Wert selbst in den
gelesenen Woertern der Seite gesucht wird - fuer Werte auf demselben Weg wie
bei den Gesundheitsbelegen (`reading.field_locations`).

Format je Feld wie `document_extractions.field_evidence`:

    {"source": ..., "locations": [{"page_number", "box": [x0, y0, x1, y1],
     "method", "confidence"}], "rule_value", "model_value", "rule_locations",
     "conflict", "native_value"}

ergaenzt um `quote` (Zitat des Modells), `quote_found` (Zitat steht so im
Text), `verified` (irgendeine Fundstelle gefunden) und `quote_matches_value`
(passt der Wert zum Zitat; None = nicht pruefbar).
Die Koordinaten sind Anteile der ungedrehten Seite; `_pages` traegt Drehung
und Masse je Seite.

Kein KI-Code: dieses Modul rechnet nur.
"""

from __future__ import annotations

import re
from datetime import date
from typing import Any

from worker.health_documents import reading

# Mehr Fundstellen je Feld hilft niemandem beim Pruefen - die erste zeigt,
# wo es steht; weitere sind meist Wiederholungen im Kleingedruckten.
MAX_LOCATIONS = 5

# Wertsuche wie bei den Gesundheitsbelegen nur fuer Felder, deren Wert fuer
# sich spezifisch genug ist. Eine "24" (Monate) steht sonst an jeder Ecke,
# "monthly" an keiner. Der Alias sorgt dafuer, dass reading.field_locations
# Datums- und Betragsschreibweisen erkennt (Suffix _date bzw. _minor).
_VALUE_SEARCH_KEYS = {
    "provider": "provider",
    "contract_number": "contract_number",
    "amount_minor": "amount_minor",
    "start_date": "start_date",
    "price_guarantee_until": "price_guarantee_until_date",
    "next_cancellation_date": "next_cancellation_date",
}

_MONTHS = {
    "januar": 1,
    "jan": 1,
    "februar": 2,
    "feb": 2,
    "maerz": 3,
    "märz": 3,
    "mrz": 3,
    "april": 4,
    "apr": 4,
    "mai": 5,
    "juni": 6,
    "jun": 6,
    "juli": 7,
    "jul": 7,
    "august": 8,
    "aug": 8,
    "september": 9,
    "sep": 9,
    "sept": 9,
    "oktober": 10,
    "okt": 10,
    "november": 11,
    "nov": 11,
    "dezember": 12,
    "dez": 12,
}
_NUMBER_WORDS = {
    "ein": 1,
    "einen": 1,
    "eine": 1,
    "einem": 1,
    "einer": 1,
    "eins": 1,
    "zwei": 2,
    "drei": 3,
    "vier": 4,
    "fuenf": 5,
    "fünf": 5,
    "sechs": 6,
    "sieben": 7,
    "acht": 8,
    "neun": 9,
    "zehn": 10,
    "elf": 11,
    "zwoelf": 12,
    "zwölf": 12,
    "achtzehn": 18,
    "vierundzwanzig": 24,
    "sechsunddreissig": 36,
    "sechsunddreißig": 36,
}
_MONEY = re.compile(r"\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?|\d+\.\d{2}(?!\d)")
_NUMERIC_DATE = re.compile(r"(?<!\d)(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})(?!\d)")
_ISO_DATE = re.compile(r"(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)")
_WORD_DATE = re.compile(r"(?<!\d)(\d{1,2})\.?\s*([A-Za-zÄÖÜäöüß]{3,9})\.?\s+(\d{4})(?!\d)")
_INTEGER = re.compile(r"(?<![\d,.])\d+(?![\d,.]\d)")
_INTERVAL_PATTERNS = {
    "monthly": re.compile(r"monat|mtl\.?", re.IGNORECASE),
    "quarterly": re.compile(r"quartal|viertelj", re.IGNORECASE),
    "half_yearly": re.compile(r"halbj|halbes jahr|halbjahr", re.IGNORECASE),
    "yearly": re.compile(
        r"(?<!viertel)(?<!halb)j(?:ä|ae)hrlich|pro jahr|im jahr|jahresbeitrag|p\.\s?a\.",
        re.IGNORECASE,
    ),
}


def normalized(value: str) -> str:
    """Vergleichsform wie reading._normalized: nur Wortzeichen, gefaltet."""
    return re.sub(r"[^\w]", "", value.casefold())


def _location(page: reading.PageReading, words: list[reading.Word]) -> dict[str, Any]:
    confidences = [word.confidence for word in words if word.confidence is not None]
    return {
        "page_number": page.number,
        "box": [
            min(word.box[0] for word in words),
            min(word.box[1] for word in words),
            max(word.box[2] for word in words),
            max(word.box[3] for word in words),
        ],
        "method": page.method,
        "confidence": min(confidences) if confidences else None,
    }


def quote_locations(quote: str | None, pages: list[reading.PageReading]) -> list[dict[str, Any]]:
    """Sucht ein Zitat wortgenau in den Woertern der Seiten.

    Verglichen wird die aneinandergehaengte Vergleichsform der Woerter, und
    ein Treffer muss an einer Wortgrenze beginnen und enden. Damit greift die
    Suche auch ueber Zeilenumbrueche und Silbentrennung ("Kün-" "digungsfrist")
    hinweg, ohne mitten in einem Wort anzusetzen. Mehrzeilige Treffer ergeben
    ein umschliessendes Rechteck.
    """
    if not quote:
        return []
    target = normalized(quote)
    if len(target) < 2:
        return []
    found: list[dict[str, Any]] = []
    for page in pages:
        tokens = [(word, normalized(word.text)) for word in page.words]
        tokens = [(word, token) for word, token in tokens if token]
        if not tokens:
            continue
        starts: dict[int, int] = {}
        ends: dict[int, int] = {}
        offset = 0
        for index, (_word, token) in enumerate(tokens):
            starts[offset] = index
            offset += len(token)
            ends[offset] = index
        joined = "".join(token for _word, token in tokens)
        position = joined.find(target)
        while position >= 0 and len(found) < MAX_LOCATIONS:
            end = position + len(target)
            if position in starts and end in ends:
                first, last = starts[position], ends[end]
                found.append(_location(page, [word for word, _ in tokens[first : last + 1]]))
            position = joined.find(target, position + 1)
        if len(found) >= MAX_LOCATIONS:
            break
    return found


def value_locations(key: str, value: Any, pages: list[reading.PageReading]) -> list[dict[str, Any]]:
    """Wertsuche wie bei den Gesundheitsbelegen, nur fuer spezifische Felder."""
    alias = _VALUE_SEARCH_KEYS.get(key)
    if alias is None or value is None:
        return []
    locations = reading.field_locations(value, alias, pages)
    unique: list[dict[str, Any]] = []
    for entry in locations:
        if entry not in unique:
            unique.append(entry)
        if len(unique) >= MAX_LOCATIONS:
            break
    return unique


def _amounts_minor(text: str) -> set[int]:
    amounts: set[int] = set()
    for match in _MONEY.finditer(text):
        raw = match.group(0)
        if "," in raw:
            raw = raw.replace(".", "").replace(",", ".")
        elif re.fullmatch(r"\d{1,3}(?:\.\d{3})+", raw):
            raw = raw.replace(".", "")
        try:
            amounts.add(round(float(raw) * 100))
        except ValueError:
            continue
    return amounts


def _year(raw: str) -> int:
    year = int(raw)
    return year + 2000 if year < 100 else year


def dates_in(text: str) -> set[date]:
    found: set[date] = set()
    for match in _NUMERIC_DATE.finditer(text):
        try:
            found.add(date(_year(match.group(3)), int(match.group(2)), int(match.group(1))))
        except ValueError:
            continue
    for match in _ISO_DATE.finditer(text):
        try:
            found.add(date(int(match.group(1)), int(match.group(2)), int(match.group(3))))
        except ValueError:
            continue
    for match in _WORD_DATE.finditer(text):
        month = _MONTHS.get(match.group(2).casefold())
        if month is None:
            continue
        try:
            found.add(date(int(match.group(3)), month, int(match.group(1))))
        except ValueError:
            continue
    return found


def _numbers(text: str) -> set[int]:
    numbers = {int(match.group(0)) for match in _INTEGER.finditer(text)}
    for word in re.findall(r"[A-Za-zÄÖÜäöüß]+", text):
        if word.casefold() in _NUMBER_WORDS:
            numbers.add(_NUMBER_WORDS[word.casefold()])
    return numbers


def quote_supports_value(key: str, value: Any, quote: str | None) -> bool | None:
    """Passt der Wert zum Zitat? Deterministisch, ohne Modell.

    None heisst: hier nicht pruefbar (kein Zitat). Bei Fristen werden die
    ueblichen Umrechnungen akzeptiert (Wochen x 7, Monate 28..31 Tage), denn
    der Feldvertrag verlangt Tage, das Dokument nennt meist Monate.
    """
    if value is None or not quote:
        return None
    if key == "amount_minor":
        return int(value) in _amounts_minor(quote)
    if key in {"start_date", "price_guarantee_until", "next_cancellation_date"}:
        return date.fromisoformat(str(value)) in dates_in(quote)
    if key == "minimum_term_months":
        numbers = _numbers(quote)
        months = int(value)
        in_years = "jahr" in quote.casefold() and months % 12 == 0 and months // 12 in numbers
        return months in numbers or in_years
    if key == "notice_period_days":
        days = int(value)
        lowered = quote.casefold()
        for number in _numbers(quote):
            if days == number:
                return True
            if "woche" in lowered and days == number * 7:
                return True
            if "monat" in lowered and number * 28 <= days <= number * 31:
                return True
        return False
    if key == "interval":
        pattern = _INTERVAL_PATTERNS.get(str(value))
        return bool(pattern and pattern.search(quote))
    return normalized(str(value)) in normalized(quote)


def page_summaries(pages: list[reading.PageReading]) -> list[dict[str, Any]]:
    return [page.summary() for page in pages]


def field_entry(
    key: str,
    value: Any,
    quote: str | None,
    pages: list[reading.PageReading],
    *,
    source: str,
) -> tuple[dict[str, Any], list[str]]:
    """Fundstelle eines Feldes und die Warnungen dazu.

    Zuerst das Zitat (es zeigt die Stelle, an der der Wert gelesen wurde),
    sonst der Wert selbst. Ohne beides bleibt das Feld unbelegt - der Wert
    bleibt stehen, traegt aber field_unverified.
    """
    warnings: list[str] = []
    quote_hits = quote_locations(quote, pages)
    locations = quote_hits or value_locations(key, value, pages)
    supports = quote_supports_value(key, value, quote)
    if not locations:
        warnings.append(f"field_unverified:{key}")
    elif supports is False:
        warnings.append(f"quote_mismatch:{key}")
    if any(
        entry["confidence"] is not None and entry["confidence"] < reading.MIN_CONFIDENCE
        for entry in locations
    ):
        warnings.append(f"field_low_confidence:{key}")
    entry: dict[str, Any] = {
        "source": source,
        "locations": locations,
        "quote": quote,
        "quote_found": bool(quote_hits),
        "verified": bool(locations),
        "quote_matches_value": supports,
        "model_value": value if source == "ai" else None,
        "rule_value": None,
        "rule_locations": [],
        "conflict": False,
        "native_value": None,
    }
    return entry, warnings


def build_field_evidence(
    values: dict[str, Any],
    quotes: dict[str, str | None],
    pages: list[reading.PageReading],
    *,
    source: str,
) -> tuple[dict[str, Any], list[str]]:
    evidence: dict[str, Any] = {"_pages": page_summaries(pages)}
    warnings: list[str] = []
    for key, value in values.items():
        if value is None:
            continue
        entry, entry_warnings = field_entry(key, value, quotes.get(key), pages, source=source)
        evidence[key] = entry
        warnings.extend(entry_warnings)
    return evidence, warnings


# ---------------------------------------------------------------- Speicherform


def _clean(value: str) -> str:
    # Postgres-Text kennt kein NUL; manche PDF-Textebenen liefern es trotzdem.
    return value.replace("\x00", "")


def page_text(page: reading.PageReading) -> str:
    return _clean(page.text)


def words_payload(page: reading.PageReading) -> list[list[Any]]:
    """Woerter einer Seite in der Speicherform von household_document_pages.words:
    [text, x0, y0, x1, y1, konfidenz|null, block, absatz, zeile]."""
    return [
        [
            _clean(word.text),
            *(round(coordinate, 5) for coordinate in word.box),
            word.confidence,
            *word.line,
        ]
        for word in page.words
    ]


def page_from_row(
    number: int,
    method: str,
    rotation: int,
    width: float | None,
    height: float | None,
    words: list[list[Any]],
) -> reading.PageReading:
    """Gegenstueck zu words_payload: eine gespeicherte Seite als PageReading,
    damit die API nach einer Korrektur ohne erneutes Lesen suchen kann."""
    parsed: list[reading.Word] = []
    for entry in words:
        try:
            text, x0, y0, x1, y1, confidence, block, paragraph, line = entry
            parsed.append(
                reading.Word(
                    str(text),
                    (float(x0), float(y0), float(x1), float(y1)),
                    float(confidence) if confidence is not None else None,
                    (int(block), int(paragraph), int(line)),
                )
            )
        except (TypeError, ValueError):
            continue
    return reading.PageReading(
        number, parsed, method, [], rotation, float(width or 0), float(height or 0)
    )
