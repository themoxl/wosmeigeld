"""Erkennung von Gesundheitsbelegen im Haushalts-DMS - ohne KI.

Das DMS ist die einzige Ablage. Eine Arztrechnung, ein Rezept, eine
Einreichung oder eine Leistungsabrechnung gehoert aber zu einer versicherten
Person und in die Erstattungen. Diese reine Funktion entscheidet aus dem schon
gelesenen Text, ob ein Dokument so ein Beleg ist und zu wem er gehoert.

Grundsaetze:
- Sicher ist nur ein eindeutiger Titel im Kopf der ersten Textseite (oder der
  Dateiname des Versicherungsportals, z. B. "Leistungsabrechnung ..." oder
  "Einreichung aus <Versicherer>App"). Nur sichere Treffer werden spaeter ohne
  Rueckfrage zugeordnet; Hinweise aus dem Fliesstext ergeben einen Vorschlag.
- Vertragspost des Versicherers (Beitragsanpassung, Steuer- und
  Arbeitgeberbescheinigung, Versicherungsschein, AVB ...) ist kein
  Gesundheitsbeleg; sie bleibt allgemeines Haushaltsdokument.
- Die erste Seite einer App-Einreichung ist oft ein Bild ohne Text. Der Kopf
  ist deshalb der Anfang der ersten Seite MIT Text.
- Das Ergebnis enthaelt nur Signal-IDs, nie Text oder Namen aus dem Dokument.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import date
from uuid import UUID

from app.services.reimbursement_service import _person_name_match

from worker.health_documents import vocabulary

# Steigt, wenn sich die Regeln aendern. Dokumente mit Ergebnis not_health oder
# suggested aus einer aelteren Fassung darf der Worker erneut pruefen;
# Nutzerentscheidungen (released, dismissed) nie.
DETECTION_VERSION = 1

# So viele nichtleere Zeilen der ersten Textseite gelten als Kopf.
_HEADER_LINES = 30
# Eine Seite mit weniger Zeichen gilt als leer (Bildseite, Trennblatt).
_MIN_PAGE_CHARS = 40
# Vom Nutzer gesetzte Typen, die einen Gesundheitsbeleg ausschliessen.
_NOT_HEALTH_USER_TYPES = frozenset(
    {"contract", "policy", "price_change", "tax", "payslip", "statement", "utility_bill"}
)
# Sichere Typvermutungen der DMS-Regelschicht, die einen nur unsicheren
# Gesundheitshinweis ueberstimmen.
_NOT_HEALTH_DMS_TYPES = frozenset(
    {"contract", "policy", "price_change", "tax", "payslip", "statement", "utility_bill"}
)
# Prioritaet bei mehreren Titeln, wie in der PKV-Auslese.
_TYPE_ORDER = (
    "benefit_statement",
    "request_for_documents",
    "submission_receipt",
    "prescription",
    "invoice",
)

_WORD = r"(?<![\wäöüß])"
_AE = r"(?:ä|ae|a)"
_OE = r"(?:ö|oe|o)"
_UE = r"(?:ü|ue|u)"


def _rx(pattern: str) -> re.Pattern[str]:
    return re.compile(_WORD + pattern, re.IGNORECASE)


_BENEFIT_TITLE = _rx("(?:" + "|".join(
    re.escape(term) for term in vocabulary.BENEFIT_TERMS if term != "erstattungsbetrag"
) + "|erstattungsabrechnung)")
_SUBMISSION_TITLE = re.compile(
    _WORD + r"einreichung(?:\s*(?:nr\.?|nummer))?\s*[:#]?\s*\d{4,}"
    + "|" + _WORD + r"einreichung\s+aus\b",
    re.IGNORECASE,
)
_RECEIPT_CONFIRMATION = _rx(rf"eingangsbest{_AE}tigung")
_REQUEST_TITLE = _rx(r"(?:nachforderung|weitere unterlagen|fehlende unterlagen)")
_REQUEST_CONTEXT = _rx(r"(?:erstattung|leistungsantrag|leistungsabrechnung)")
_PHARMACY = _rx("apotheke")
# PZN steht oft ohne Leerzeichen vor der Nummer ("PZN18082889"); LANR/BSNR
# sind Arzt- und Betriebsstaettennummern auf Rezeptformularen.
_PRESCRIPTION_SIGNAL = _rx(
    r"(?:pzn|privatrezept|rezept|rp\.|arzneimittel|zuzahlung|verordn|heilmittel|"
    r"lanr\b|bsnr\b|arztformular)"
)
# Kopf eines Rezeptformulars, auch nach rauer Texterkennung.
_PRESCRIPTION_FORM = re.compile(
    rf"name,?\s*des versicherten|vorname des versicherten|bitte leerr{_AE}ume durchstreichen|"
    rf"{_WORD}kostentr{_AE}gerkennung",
    re.IGNORECASE,
)
_INVOICE_WORD = _rx(r"(?:privatrechnung|arztrechnung|rechnung|liquidation|honorar)")
# GOAE/GOZ: Gebuehrenordnung, Ziffern, Steigerungsfaktor - als Wort oder als
# typischer Faktor (1,0 1,15 1,3 1,8 2,3 2,5 3,5) in der Positionszeile.
_BILLING_CODE = re.compile(
    _WORD + rf"(?:go{_AE}\b|goz\b|geb{_UE}hrenordnung|geb{_UE}hrenziffer|steigerungs|"
    r"ziffer\b|faktor\b)"
    r"|(?<!\d)\d[,.]\d{1,2}\s*(?:fach|x)\b"
    r"|(?<![\d,.])(?:1[,.]0|1[,.]15|1[,.]3|1[,.]8|2[,.]3|2[,.]5|3[,.]5)0?(?![\d,.])",
    re.IGNORECASE,
)
_CLINICAL = re.compile(
    _WORD + rf"(?:diagnose|patient|behandlung|behandelt|praxis|{_AE}rzt|arzt|zahnarzt|klinik|"
    rf"krankenhaus|physiotherap|heilpraktiker|icd\b|dr\.\s*med|facharzt|labor|untersuchung|mvz\b)"
    # Fachrichtung im Wortinneren: "Jugendarztpraxis", "Kinderaerztin"
    rf"|{_AE}rzt(?:in|e|praxis)|arzt(?:praxis|in\b)",
    re.IGNORECASE,
)
_INSURANCE_CONTEXT = _rx(
    rf"(?:krankenversicherung|versicherte person|erstattungsf{_AE}hig|beihilfe|sparte:?\s*kranken)"
)
# Vertragspost des Versicherers. Gilt im Kopf der ersten Textseite und im
# Dateinamen.
_CONTRACT_LETTER = re.compile(
    _WORD + "(?:" + "|".join((
        "beitragsanpassung",
        rf"beitrags{_AE}nderung",
        rf"beitragserh{_OE}hung",
        r"zu ihrem beitrag",
        rf"neue[nr]? beitr{_AE}ge?",
        rf"beitragsr{_UE}ckerstattung",
        "beitragsrechnung",
        "beitragsquittung",
        "beitragsbescheinigung",
        "steuerbescheinigung",
        rf"steuerliche ber{_UE}cksichtigung",
        "arbeitgeberbescheinigung",
        "arbeitgeberzuschuss",
        "elstam",
        "versicherungsschein",
        "nachtrag zum",
        "tarifwechsel",
        rf"k{_UE}ndigung",
        # Zahlungserinnerung/Mahnung bewusst nicht: auch Labore und Praxen
        # mahnen, und eine Beitragsmahnung nennt den Beitrag ohnehin.
        rf"beitragsr{_UE}ckstand",
        "versicherungsbedingungen",
        r"avb\b",
        rf"{_UE}bertragungswert",
        "angebot",
    )) + ")",
    re.IGNORECASE,
)
_NAME_BENEFIT = _rx("leistungsabrechnung")
_NAME_SUBMISSION = _rx(r"einreichung")
_LABELLED_PERSON = re.compile(
    r"(?im)^\s*(?:patient(?:in)?|versicherte person|name des patienten)\s*:\s*(.{3,80})$"
)
_DATE_TOKEN = re.compile(r"(?<!\d)(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d)")


@dataclass(frozen=True)
class PersonRef:
    """Aktive versicherte Person, wie der Worker sie aus der Datenbank liest."""

    id: UUID
    display_name: str
    birth_date: date | None = None


@dataclass(frozen=True)
class HealthDetection:
    """Ergebnis der Erkennung.

    certain: sicherer Titel ODER Dateiname des Versicherungsportals, eindeutige
    Person und Seitenlimit eingehalten. Nur dann ordnet der Worker ohne
    Rueckfrage zu - und auch dann nur, wenn der Hochladende die Person
    verwalten darf (das prueft der Aufrufer).
    """

    is_health: bool
    certain: bool
    document_type: str | None
    person_id: UUID | None
    candidate_person_ids: tuple[UUID, ...]
    reason: str
    signals: tuple[str, ...] = field(default_factory=tuple)


def _not_health(reason: str, signals: list[str]) -> HealthDetection:
    return HealthDetection(False, False, None, None, (), reason, tuple(signals))


def _normalized_alias_text(value: str) -> str:
    return " " + re.sub(r"[^\wäöüß]+", " ", value.casefold()) + " "


def _alias_hit(normalized: str, aliases: Sequence[str]) -> bool:
    for alias in aliases:
        cleaned = re.sub(r"[^\wäöüß]+", " ", (alias or "").casefold()).strip()
        if len(cleaned) >= 3 and f" {cleaned} " in normalized:
            return True
    return False


def _first_text_page(pages: Sequence[str]) -> str:
    for page in pages:
        if len((page or "").strip()) >= _MIN_PAGE_CHARS:
            return page
    return ""


def _header(page: str) -> str:
    lines = [line.strip() for line in page.splitlines() if line.strip()]
    return "\n".join(lines[:_HEADER_LINES])


def _title_types(header: str, full: str, alias_hit: bool) -> list[str]:
    """Belegtypen mit eindeutigem Titel im Kopf (sicher)."""
    found: list[str] = []
    if _BENEFIT_TITLE.search(header):
        found.append("benefit_statement")
    if _REQUEST_TITLE.search(header) and (alias_hit or _REQUEST_CONTEXT.search(full)):
        found.append("request_for_documents")
    if _SUBMISSION_TITLE.search(header) or (
        _RECEIPT_CONFIRMATION.search(header) and (alias_hit or _rx("beleg").search(full))
    ):
        found.append("submission_receipt")
    prescription_body = _PRESCRIPTION_SIGNAL.search(full) or _CLINICAL.search(full)
    if (_PHARMACY.search(header) and _PRESCRIPTION_SIGNAL.search(full)) or (
        _PRESCRIPTION_FORM.search(header) and prescription_body
    ):
        found.append("prescription")
    if _INVOICE_WORD.search(header) and _BILLING_CODE.search(full) and _CLINICAL.search(full):
        found.append("invoice")
    return found


def _body_types(full: str, alias_hit: bool) -> list[str]:
    """Belegtypen nur aus dem Fliesstext (unsicher: hoechstens ein Vorschlag)."""
    found: list[str] = []
    payout = vocabulary.PAYOUT_LINE.search(full) or vocabulary.SUM_LINE.search(full)
    insurer = alias_hit or _INSURANCE_CONTEXT.search(full) or vocabulary.BELEG_LINE.search(full)
    if payout and insurer:
        found.append("benefit_statement")
    if _PHARMACY.search(full) and _PRESCRIPTION_SIGNAL.search(full):
        found.append("prescription")
    if _INVOICE_WORD.search(full) and _BILLING_CODE.search(full) and _CLINICAL.search(full):
        found.append("invoice")
    return found


def _ordered(types: list[str]) -> str | None:
    return next((kind for kind in _TYPE_ORDER if kind in types), None)


def _names_in(text: str) -> list[str]:
    names = [match.group(1).strip() for match in vocabulary.PATIENT_LINE.finditer(text)]
    names += [match.group(1).strip() for match in _LABELLED_PERSON.finditer(text)]
    return [name for name in names if name]


def _dates_in(text: str) -> set[date]:
    found: set[date] = set()
    for day, month, year in _DATE_TOKEN.findall(text):
        try:
            found.add(date(int(year), int(month), int(day)))
        except ValueError:
            continue
    return found


def _assign_person(
    text: str, persons: Sequence[PersonRef], signals: list[str]
) -> tuple[UUID | None, tuple[UUID, ...], str | None]:
    """(Person, Kandidaten, Grund fuer Unsicherheit)."""
    if not persons:
        return None, (), "no_insured_person"
    names = _names_in(text)
    if len(persons) == 1:
        # Nur eine versicherte Person: es gibt kein anderes Ziel. Ein anderer
        # Name im Beleg (Kind, Partner ohne eigenen Eintrag) wird nur vermerkt;
        # die PKV-Auslese meldet die Abweichung ohnehin zur Pruefung.
        person = persons[0]
        signals.append("person:single")
        if names and all(_person_name_match(name, person.display_name) is False for name in names):
            signals.append("person:name_mismatch")
        return person.id, (person.id,), None
    dates = _dates_in(text)
    by_birth = [person for person in persons if person.birth_date and person.birth_date in dates]
    if len(by_birth) == 1:
        signals.append("person:birth_date")
        return by_birth[0].id, (by_birth[0].id,), None
    by_name = [
        person for person in persons
        if any(_person_name_match(name, person.display_name) is True for name in names)
    ]
    if len(by_name) == 1 and not by_birth:
        signals.append("person:name")
        return by_name[0].id, (by_name[0].id,), None
    candidates = tuple(person.id for person in (by_birth or by_name or list(persons)))
    return None, candidates, "person_ambiguous"


def detect_health_document(
    pages: Sequence[str],
    *,
    filename: str = "",
    title: str = "",
    persons: Sequence[PersonRef] = (),
    payer_aliases: Sequence[str] = (),
    page_count: int | None = None,
    max_pages: int = 120,
    user_doc_type: str | None = None,
    dms_type: str | None = None,
    dms_type_confident: bool = False,
    designated: bool = False,
) -> HealthDetection:
    """Ist das Dokument ein Gesundheitsbeleg, und fuer wen?

    pages: Seitentexte in Seitenreihenfolge (leere Bildseiten duerfen dabei sein).
    user_doc_type: nur ein vom NUTZER gesetzter Typ (doc_type_source='user').
    dms_type/dms_type_confident: Vermutung der DMS-Regelschicht (rules.classify).
    designated: ein Nutzer hat das Dokument in eine Quellakte fuer Erstattungen
        gelegt. Dann ist es ein Gesundheitsbeleg, auch ohne Titel oder Signal -
        ausser Vertragspost des Versicherers und einem vom Nutzer gesetzten
        Typ, der das ausschliesst. Unsicher bleibt nur die Person.
    """
    signals: list[str] = []
    if user_doc_type in _NOT_HEALTH_USER_TYPES:
        return _not_health("user_doc_type", ["user:" + user_doc_type])
    if designated:
        signals.append("designated")

    full = "\n".join(page or "" for page in pages)
    header = _header(_first_text_page(pages))
    name = re.sub(r"[_]+", " ", f"{filename} {title}")
    alias_hit = _alias_hit(_normalized_alias_text(full + " " + name), payer_aliases)
    if alias_hit:
        signals.append("payer_alias")

    header_negative = bool(_CONTRACT_LETTER.search(header))
    name_negative = bool(_CONTRACT_LETTER.search(name))
    if header_negative:
        signals.append("neg:header")
    if name_negative:
        signals.append("neg:name")

    name_types: list[str] = []
    if _NAME_BENEFIT.search(name):
        name_types.append("benefit_statement")
    if _NAME_SUBMISSION.search(name) and (alias_hit or re.search(r"(?i)\baus\b|app", name)):
        name_types.append("submission_receipt")
    title_types = _title_types(header, full, alias_hit)
    signals += ["name:" + kind for kind in name_types]
    signals += ["title:" + kind for kind in title_types]

    certain = True
    reason = "title"
    if title_types:
        document_type = _ordered(title_types)
        has_amounts = bool(vocabulary.PAYOUT_LINE.search(full) or vocabulary.SUM_LINE.search(full))
        if header_negative and not (document_type == "benefit_statement" and has_amounts):
            certain, reason = False, "header_conflict"
        if name_negative and not name_types:
            certain, reason = False, "name_conflict"
    elif name_types:
        document_type = _ordered(name_types)
        reason = "portal_filename"
        if name_negative:
            certain, reason = False, "name_conflict"
    elif header_negative or name_negative:
        return _not_health("contract_letter", signals)
    else:
        body_types = _body_types(full, alias_hit)
        signals += ["body:" + kind for kind in body_types]
        if not body_types and not designated:
            return _not_health("no_signal", signals)
        if not designated and dms_type_confident and dms_type in _NOT_HEALTH_DMS_TYPES:
            return _not_health("dms_type", signals + ["dms:" + dms_type])
        document_type = _ordered(body_types)
        certain, reason = False, "body_signals"
    if designated and not certain:
        # Die Quellakte ist die Zuordnung des Nutzers.
        certain, reason = True, "designated"

    person_id, candidates, person_problem = _assign_person(full, persons, signals)
    if person_problem:
        certain, reason = False, person_problem
    if page_count is not None and page_count > max_pages:
        certain, reason = False, "page_limit"
    return HealthDetection(
        True, certain, document_type, person_id, candidates, reason, tuple(signals)
    )
