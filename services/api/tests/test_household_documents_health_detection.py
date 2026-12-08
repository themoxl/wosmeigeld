"""Gesundheitserkennung im DMS ohne Datenbank, mit erfundenen Belegen.

Die Erkennung entscheidet, ob ein gelesenes DMS-Dokument ein Gesundheitsbeleg
ist und zu welcher versicherten Person er gehoert
(worker/household_documents/health_detection.py). Alle Texte hier sind
ausgedacht; Namen, Betraege und Nummern gehoeren zu niemandem.
"""

import re
import sys
from datetime import date
from pathlib import Path
from uuid import uuid4

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))

from worker.household_documents.health_bridge import should_detect  # noqa: E402
from worker.household_documents.health_detection import (  # noqa: E402
    PersonRef,
    detect_health_document,
)

ALIASES = ("musterkasse", "musterkasse kranken")
ERIKA = PersonRef(uuid4(), "Erika Beispiel", date(1980, 4, 12))
JONAS = PersonRef(uuid4(), "Jonas Beispiel", date(2015, 9, 3))

BENEFIT = """Musterkasse Krankenversicherung AG
Leistungsabrechnung
Datum 03.02.2026
Erika Beispiel, geb. 12.04.1980
01 Ambulante Behandlung TARIF1 120,00 120,00 96,00 2026
Summe der Rechnungsbetraege / Erstattung 120,00 96,00
Auszahlungsbetrag 96,00
Hinweis: Eine Beitragsrueckerstattung ist fuer dieses Jahr ausgeschlossen.
"""

CONTRACT_LETTER = """Musterkasse Krankenversicherung AG
Beitragsanpassung zum 01.01.2027
Sehr geehrte Frau Beispiel,
zum 01.01.2027 aendern sich Ihre Beitraege. Ihre Erstattung von
Arztkosten bleibt unveraendert.
"""

TAX_CERTIFICATE = """Musterkasse Krankenversicherung AG
Steuerbescheinigung 2025
Beitraege zur Basisabsicherung 2.400,00
"""

DOCTOR_INVOICE = """Praxis Dr. med. Muster
Rechnung Nr. 2026-0117
Patientin: Erika Beispiel
Diagnose: akute Bronchitis
Ziffer 1 Beratung 2,3fach 10,72
Ziffer 5 Symptombezogene Untersuchung 2,3fach 10,72
Gesamtbetrag 21,44
"""

PHARMACY = """Apotheke am Marktplatz
Quittung
PZN12345678 Arzneimittel 1 Packung 14,95
Zuzahlung 5,00
"""

POWER_BILL = """Stadtwerke Musterstadt
Stromrechnung 2025
Verbrauch 2.400 kWh
Rechnungsbetrag 812,40
"""

BODY_ONLY = """Musterkasse
Seite 2 von 2
Krankenversicherung, versicherte Person Erika Beispiel
Auszahlungsbetrag 45,00
"""


def detect(pages, **kwargs):
    kwargs.setdefault("persons", [ERIKA])
    kwargs.setdefault("payer_aliases", ALIASES)
    return detect_health_document(pages, **kwargs)


def test_benefit_statement_is_certain_despite_footnote():
    result = detect([BENEFIT])
    assert result.is_health and result.certain
    assert result.document_type == "benefit_statement"
    assert result.person_id == ERIKA.id


def test_benefit_statement_with_negative_word_in_header_keeps_amounts():
    # Ein Vertragswort im Kopf kippt eine Abrechnung mit Auszahlung nicht.
    header_note = BENEFIT.replace(
        "Leistungsabrechnung\n", "Leistungsabrechnung\nBeitragsrueckerstattung beachten\n"
    )
    result = detect([header_note])
    assert result.is_health and result.certain


@pytest.mark.parametrize("letter", [CONTRACT_LETTER, TAX_CERTIFICATE])
def test_contract_letters_are_not_health(letter):
    result = detect([letter])
    assert not result.is_health
    assert result.reason == "contract_letter"


def test_doctor_invoice_with_billing_codes():
    result = detect([DOCTOR_INVOICE])
    assert result.is_health and result.certain
    assert result.document_type == "invoice"


def test_pharmacy_receipt_is_prescription():
    result = detect([PHARMACY])
    assert result.is_health and result.certain
    assert result.document_type == "prescription"


def test_power_bill_is_not_health():
    result = detect([POWER_BILL])
    assert not result.is_health


def test_portal_filename_with_image_first_page():
    # App-Einreichung: erste Seite ein Bild ohne Text, danach der Beleg.
    pages = ["", "Rezept\nArzneimittel laut Verordnung\nPZN87654321"]
    result = detect(pages, filename="Einreichung aus MusterkasseApp vom 03.02.2026.pdf")
    assert result.is_health and result.certain
    assert result.document_type == "submission_receipt"
    assert result.reason == "portal_filename"


def test_header_comes_from_first_page_with_text():
    result = detect(["   ", BENEFIT])
    assert result.is_health and result.certain


def test_body_signals_only_suggest():
    result = detect([BODY_ONLY])
    assert result.is_health and not result.certain
    assert result.reason == "body_signals"


def test_confident_non_health_dms_type_overrules_body_signals():
    result = detect([BODY_ONLY], dms_type="statement", dms_type_confident=True)
    assert not result.is_health


def test_user_type_wins():
    result = detect([BENEFIT], user_doc_type="tax")
    assert not result.is_health
    assert result.reason == "user_doc_type"


def test_contract_word_in_filename_makes_title_uncertain():
    result = detect([BENEFIT], filename="Beitragsanpassung 2027.pdf")
    assert result.is_health and not result.certain
    assert result.reason == "name_conflict"


def test_single_person_is_assigned_even_with_other_name():
    other = BENEFIT.replace("Erika Beispiel, geb. 12.04.1980", "Mia Anders, geb. 01.01.2018")
    result = detect([other])
    assert result.certain and result.person_id == ERIKA.id
    assert "person:name_mismatch" in result.signals


def test_two_persons_birth_date_decides():
    result = detect([BENEFIT], persons=[ERIKA, JONAS])
    assert result.certain and result.person_id == ERIKA.id
    assert "person:birth_date" in result.signals


def test_two_persons_without_match_stay_open():
    unknown = BENEFIT.replace("Erika Beispiel, geb. 12.04.1980", "Mia Anders, geb. 01.01.2018")
    result = detect([unknown], persons=[ERIKA, JONAS])
    assert result.is_health and not result.certain
    assert result.reason == "person_ambiguous"
    assert set(result.candidate_person_ids) == {ERIKA.id, JONAS.id}


def test_no_insured_person_only_suggests():
    result = detect([BENEFIT], persons=[])
    assert result.is_health and not result.certain
    assert result.reason == "no_insured_person"


def test_page_limit():
    result = detect([BENEFIT], page_count=121, max_pages=120)
    assert result.is_health and not result.certain
    assert result.reason == "page_limit"


def test_signals_never_contain_document_text():
    for pages in ([BENEFIT], [DOCTOR_INVOICE], [PHARMACY], [BODY_ONLY], [CONTRACT_LETTER]):
        result = detect(pages)
        for signal in result.signals:
            assert re.fullmatch(r"[a-z_]+(?::[a-z_]+)?", signal), signal


@pytest.mark.parametrize(
    ("person", "detection", "expected"),
    [
        (None, None, True),
        (None, {"outcome": "not_health"}, True),
        (None, {"outcome": "suggested"}, True),
        (None, {"outcome": "dismissed"}, False),
        (None, {"outcome": "released"}, False),
        (uuid4(), None, False),
        (uuid4(), {"outcome": "uploaded"}, False),
    ],
)
def test_should_detect_respects_user_decisions(person, detection, expected):
    assert should_detect(person, detection) is expected
