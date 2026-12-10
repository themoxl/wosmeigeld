"""Pruefung der Zahlungsfelder: IBAN, BIC, Betrag, Datum, Vergleichstexte.

Von der API (Eingaben von Hand) und vom Worker (Auslese der KI) gemeinsam
genutzt - eine IBAN ist an beiden Stellen nach derselben Regel gueltig.
"""

from __future__ import annotations

import re
import unicodedata
from datetime import date, datetime
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any, Final

# Laenge der IBAN je Land (SEPA-Raum und die haeufigsten Nachbarn). Fuer
# unbekannte Laender gilt nur die allgemeine Spanne 15-34.
_IBAN_LENGTHS: Final[dict[str, int]] = {
    "AD": 24, "AT": 20, "BE": 16, "BG": 22, "CH": 21, "CY": 28, "CZ": 24, "DE": 22,
    "DK": 18, "EE": 20, "ES": 24, "FI": 18, "FR": 27, "GB": 22, "GI": 23, "GR": 27,
    "HR": 21, "HU": 28, "IE": 22, "IS": 26, "IT": 27, "LI": 21, "LT": 20, "LU": 20,
    "LV": 21, "MC": 27, "MT": 31, "NL": 18, "NO": 15, "PL": 28, "PT": 25, "RO": 24,
    "SE": 24, "SI": 19, "SK": 24, "SM": 27, "VA": 22,
}
_IBAN_SHAPE: Final = re.compile(r"^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$")
_BIC_SHAPE: Final = re.compile(r"^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$")


def normalize_iban(raw: str | None) -> str | None:
    """'DE89 3704 0044 0532 0130 00' -> 'DE89370400440532013000'; None, wenn
    Form, Laenge oder Pruefziffer nicht stimmen."""
    if raw is None:
        return None
    iban = re.sub(r"[\s.\-]", "", str(raw)).upper()
    if iban.startswith("IBAN"):
        iban = iban[4:].lstrip(":")
    if not _IBAN_SHAPE.match(iban):
        return None
    expected = _IBAN_LENGTHS.get(iban[:2])
    if expected is not None and len(iban) != expected:
        return None
    rearranged = iban[4:] + iban[:4]
    digits = "".join(str(int(ch, 36)) for ch in rearranged)
    if int(digits) % 97 != 1:
        return None
    return iban


def normalize_bic(raw: str | None) -> str | None:
    if raw is None:
        return None
    bic = re.sub(r"\s", "", str(raw)).upper()
    if bic.startswith("BIC"):
        bic = bic[3:].lstrip(":")
    return bic if _BIC_SHAPE.match(bic) else None


def format_iban(iban: str | None) -> str | None:
    """Vierergruppen fuer die Anzeige."""
    if not iban:
        return None
    return " ".join(iban[i : i + 4] for i in range(0, len(iban), 4))


def coerce_amount_minor(value: Any) -> tuple[int, bool]:
    """Betrag in Cent und ob die Einheit angenommen wurde (Euro statt Cent).

    Ganze Zahlen gelten als Cent (so ist das Feld beschrieben); Kommazahlen
    und Texte wie "1.234,56 EUR" als Euro."""
    if isinstance(value, bool):
        raise ValueError("bool")
    if isinstance(value, int):
        return value, False
    if isinstance(value, float):
        if value.is_integer():
            return int(value), False
        return int((Decimal(str(value)) * 100).quantize(Decimal(1), ROUND_HALF_UP)), True
    compact = re.sub(r"[^0-9,.\-]", "", str(value))
    if "," in compact:
        compact = compact.replace(".", "").replace(",", ".")
    try:
        euros = Decimal(compact)
    except InvalidOperation as exc:
        raise ValueError("amount") from exc
    return int((euros * 100).quantize(Decimal(1), ROUND_HALF_UP)), True


def parse_date(value: Any) -> date:
    raw = str(value).strip()
    for pattern in ("%Y-%m-%d", "%d.%m.%Y", "%d.%m.%y"):
        try:
            return datetime.strptime(raw, pattern).date()
        except ValueError:
            continue
    raise ValueError("date")


def comparable(text: str | None) -> str:
    """Kleinbuchstaben ohne Akzente, Satzzeichen und Leerraum - zum Suchen
    einer Rechnungsnummer im Verwendungszweck ('RE-2026/0815' ~ 're20260815')."""
    if not text:
        return ""
    folded = unicodedata.normalize("NFKD", text)
    folded = "".join(ch for ch in folded if not unicodedata.combining(ch))
    return re.sub(r"[^0-9a-z]", "", folded.lower())


def name_words(text: str | None) -> set[str]:
    """Woerter ab vier Buchstaben, ohne Rechtsformen - zum Wiedererkennen
    eines Empfaengers in der Buchung."""
    if not text:
        return set()
    folded = unicodedata.normalize("NFKD", text)
    folded = "".join(ch for ch in folded if not unicodedata.combining(ch)).lower()
    words = set(re.findall(r"[a-z]{4,}", folded))
    return words - _NAME_NOISE


_NAME_NOISE: Final = frozenset(
    {
        "gmbh", "mbh", "kgaa", "gbr", "ohg", "e.v.", "und", "der", "die", "das", "fuer",
        "praxis", "rechnung", "zahlung", "deutschland", "germany", "service", "services",
        "online", "dienste", "group", "gruppe", "holding", "kasse",
    }
)
