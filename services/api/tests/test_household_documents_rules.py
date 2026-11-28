"""Haushalts-DMS ohne Datenbank: Stichwortregeln, Fundstellensuche,
Feldpruefung und die Seitenauswahl fuer das Modellbudget."""

import sys
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest

# services/worker liegt sonst erst auf dem Pfad, wenn eine andere Testdatei
# app.main importiert hat (app/services/worker_dispatch.py).
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))

from worker.ai import household_document_fields as model_fields  # noqa: E402
from worker.health_documents import reading  # noqa: E402
from worker.household_documents import evidence, rules  # noqa: E402
from worker.household_documents.processor import clean_fields  # noqa: E402


def _page(lines: list[str], number: int = 1) -> reading.PageReading:
    words = [
        reading.Word(
            word,
            (0.1 + 0.06 * index, 0.1 + 0.03 * row, 0.15 + 0.06 * index, 0.12 + 0.03 * row),
            None,
            (0, 0, row),
        )
        for row, line in enumerate(lines)
        for index, word in enumerate(line.split())
    ]
    return reading.PageReading(number, words, "pdf_text", [], 0, 595, 842)


# ---------------------------------------------------------------------------
# Dokumenttyp per Stichwort
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (
            "Vertragsbestätigung Strom\nVertragsnummer 4711\nMindestlaufzeit 24 Monate\n"
            "Kündigungsfrist 3 Monate",
            "contract",
        ),
        (
            "Preisanpassung zum 01.04.2026\nIhre Vertragsnummer 4711\nNeuer Preis 32,90 EUR\n"
            "Sie haben ein Sonderkündigungsrecht.",
            "price_change",
        ),
        (
            "Versicherungsschein Nr. 123\nVersicherungsnehmer: Anna Muster\n"
            "Versicherungsbeginn 01.01.2026\nDeckungssumme 10 Mio. EUR",
            "policy",
        ),
        (
            "Rechnung Nr. 18\nRechnungsdatum 12.05.2026\nRechnungsbetrag 120,00 EUR\n"
            "Zahlbar bis 26.05.2026",
            "invoice",
        ),
        (
            "Jahresabrechnung Strom 2025\nZählerstand alt 1200 kWh\nVerbrauch 2400 kWh\n"
            "Neuer Abschlag 89 EUR",
            "utility_bill",
        ),
        (
            "Entgeltabrechnung Mai 2026\nGesamtbrutto 4.200,00\nNettoverdienst 2.700,00",
            "payslip",
        ),
        (
            "Finanzamt Musterstadt\nBescheid für 2025 über Einkommensteuer\nSteuernummer 12/345",
            "tax",
        ),
        ("Kontoauszug Nr. 5/2026\nAlter Saldo 1.000,00\nNeuer Saldo 900,00", "statement"),
        ("Kassenbon\nBrot 3,20\nSumme 3,20\nRückgeld 1,80", "receipt"),
    ],
)
def test_regel_erkennt_eindeutige_typen(text: str, expected: str) -> None:
    guess = rules.classify(text)
    assert guess.doc_type == expected, guess.scores
    assert guess.confident


def test_jahresabrechnung_ist_keine_rechnung() -> None:
    """ "Rechnung" zaehlt nur am Wortanfang - in "Jahresabrechnung" nicht."""
    guess = rules.classify("Jahresabrechnung Gas\nVerbrauch in kWh")
    assert guess.scores["invoice"] == 0
    assert guess.doc_type == "utility_bill"


def test_unklarer_text_bleibt_offen() -> None:
    guess = rules.classify("Sehr geehrte Damen und Herren, anbei die Unterlagen.")
    assert guess.doc_type is None and not guess.confident
    weak = rules.classify("Ihr Vertrag mit uns\nKundennummer 4711")
    assert weak.doc_type == "contract" and not weak.confident


def test_dokumentdatum_beschriftet_ausgeschrieben_und_ohne_geburtsdatum() -> None:
    assert rules.guess_document_date("Anbieter\nDatum: 03.02.2026\nBetreff") == date(2026, 2, 3)
    assert rules.guess_document_date("Musterstadt, 12. März 2026\nIhr Vertrag") == date(2026, 3, 12)
    assert rules.guess_document_date("Anna Muster, geb. 01.01.1985\nLeipzig, 05.06.2026") == date(
        2026, 6, 5
    )
    assert rules.guess_document_date("Kein Datum hier", today=date(2026, 1, 1)) is None


# ---------------------------------------------------------------------------
# Fundstellen
# ---------------------------------------------------------------------------


def test_zitat_wird_ueber_zeilen_und_silbentrennung_gefunden() -> None:
    page = _page(["Die Kün-", "digungsfrist beträgt drei", "Monate zum Laufzeitende."])
    [location] = evidence.quote_locations("Kündigungsfrist beträgt drei Monate", [page])
    assert location["page_number"] == 1
    x0, y0, x1, y1 = location["box"]
    # Vom ersten bis zum dritten Zeilenblock.
    assert y0 == pytest.approx(0.1) and y1 == pytest.approx(0.18)
    assert x0 < x1


def test_zitat_setzt_nie_mitten_im_wort_an() -> None:
    page = _page(["Stand 2024 und 124 Tage"])
    assert evidence.quote_locations("24", [page]) == []
    assert evidence.quote_locations("124 Tage", [page])
    assert evidence.quote_locations("", [page]) == []


def test_wertsuche_wie_bei_den_gesundheitsbelegen() -> None:
    page = _page(["Preisgarantie bis 28.02.2027", "Abschlag 89,50 EUR"])
    assert evidence.value_locations("price_guarantee_until", "2027-02-28", [page])
    assert evidence.value_locations("amount_minor", 8950, [page])
    # Zahlen ohne Kontext werden nicht per Wert gesucht.
    assert evidence.value_locations("minimum_term_months", 28, [page]) == []


@pytest.mark.parametrize(
    ("key", "value", "quote", "expected"),
    [
        ("amount_minor", 8950, "Abschlag: 89,50 EUR", True),
        ("amount_minor", 8900, "Abschlag: 89,50 EUR", False),
        ("amount_minor", 124000, "Betrag 1.240,00 EUR", True),
        ("start_date", "2026-03-01", "ab dem 1. März 2026", True),
        ("start_date", "2026-03-01", "Beginn 01.03.26", True),
        ("start_date", "2026-04-01", "Beginn 01.03.2026", False),
        ("minimum_term_months", 24, "Mindestlaufzeit zwei Jahre", True),
        ("minimum_term_months", 24, "Mindestlaufzeit 24 Monate", True),
        ("minimum_term_months", 12, "Mindestlaufzeit 24 Monate", False),
        ("notice_period_days", 90, "drei Monate zum Ende der Laufzeit", True),
        ("notice_period_days", 28, "vier Wochen zum Monatsende", True),
        ("notice_period_days", 14, "drei Monate zum Ende der Laufzeit", False),
        ("interval", "quarterly", "vierteljährlich im Voraus", True),
        ("interval", "yearly", "vierteljährlich im Voraus", False),
        ("interval", "yearly", "Jahresbeitrag 120,00 EUR", True),
        ("provider", "Stadtwerke Muster", "Stadtwerke Muster GmbH", True),
        ("contract_number", "4711", None, None),
    ],
)
def test_wert_passt_zum_zitat(key: str, value: Any, quote: str | None, expected: bool) -> None:
    assert evidence.quote_supports_value(key, value, quote) is expected


def test_erfundenes_zitat_und_unpassender_wert_werden_markiert() -> None:
    page = _page(["Vertragsnummer SW-4711", "Abschlag 89,50 EUR"])
    entry, warnings = evidence.field_entry(
        "contract_number", "XY-9", "Vertragsnummer XY-9", [page], source="ai"
    )
    assert entry["locations"] == [] and entry["verified"] is False
    assert warnings == ["field_unverified:contract_number"]

    entry, warnings = evidence.field_entry(
        "amount_minor", 8900, "Abschlag 89,50 EUR", [page], source="ai"
    )
    assert entry["quote_found"] is True and entry["verified"] is True
    assert entry["quote_matches_value"] is False
    assert warnings == ["quote_mismatch:amount_minor"]
    # Format wie field_evidence der Gesundheitsbelege.
    assert set(entry) >= {
        "source",
        "locations",
        "rule_value",
        "model_value",
        "rule_locations",
        "conflict",
        "native_value",
    }
    assert set(entry["locations"][0]) == {"page_number", "box", "method", "confidence"}


def test_niedrige_ocr_sicherheit_wird_gemeldet() -> None:
    page = reading.PageReading(
        1, [reading.Word("89,50", (0.1, 0.1, 0.2, 0.12), 41.0, (1, 1, 1))], "ocr", [], 0, 1, 1
    )
    _entry, warnings = evidence.field_entry("amount_minor", 8950, None, [page], source="ai")
    assert warnings == ["field_low_confidence:amount_minor"]


def test_gespeicherte_woerter_ergeben_dieselbe_seite() -> None:
    page = _page(["Mindestlaufzeit 24 Monate", "Abschlag 89,50\x00 EUR"])
    payload = evidence.words_payload(page)
    assert payload[0][0] == "Mindestlaufzeit" and len(payload[0]) == 9
    assert "\x00" not in "".join(str(entry[0]) for entry in payload)
    restored = evidence.page_from_row(1, "pdf_text", 0, 595.0, 842.0, [*payload, ["kaputt"]])
    assert [word.text for word in restored.words] == [word[0] for word in payload]
    assert evidence.value_locations("amount_minor", 8950, [restored])


# ---------------------------------------------------------------------------
# Feldpruefung der Modellantwort
# ---------------------------------------------------------------------------


def test_feldpruefung_wandelt_und_verwirft_einzeln() -> None:
    values, quotes, warnings = clean_fields(
        {
            "provider": {"value": "  Stadtwerke   Muster ", "quote": "Stadtwerke Muster GmbH"},
            "amount_minor": {"value": 89.5, "quote": "89,50 EUR"},
            "interval": {"value": "monatlich", "quote": "monatlich"},
            "start_date": {"value": "01.03.2026", "quote": "ab 01.03.2026"},
            "minimum_term_months": "24",
            "notice_period_days": {"value": -3, "quote": "x"},
            "price_guarantee_until": {"value": "irgendwann", "quote": "bald"},
            "next_cancellation_date": {"value": "null", "quote": None},
            "contract_number": {"value": "unbekannt", "quote": "unbekannt"},
            "erfunden": {"value": "IBAN DE00", "quote": "IBAN"},
        }
    )
    assert values == {
        "provider": "Stadtwerke Muster",
        "contract_number": None,
        "amount_minor": 8950,
        "interval": "monthly",
        "start_date": "2026-03-01",
        "minimum_term_months": 24,
        "notice_period_days": None,
        "notice_period_text": None,
        "price_guarantee_until": None,
        "next_cancellation_date": None,
    }
    assert quotes["provider"] == "Stadtwerke Muster GmbH"
    assert quotes["minimum_term_months"] is None
    assert set(warnings) == {
        "amount_unit_assumed",
        "field_invalid:notice_period_days",
        "field_invalid:price_guarantee_until",
    }


# ---------------------------------------------------------------------------
# Modellbudget: vordere Seiten, nie still gekuerzt
# ---------------------------------------------------------------------------


async def test_passt_das_dokument_nicht_gehen_die_vorderen_seiten_und_es_wird_gesagt() -> None:
    pages = [_page([f"Seite {number} Text"], number) for number in range(1, 6)]
    sent: list[Any] = []

    def plan(messages: list[dict[str, Any]], **_kwargs: Any) -> Any:
        return SimpleNamespace(fits=messages[-1]["content"].count("--- Seite") <= 2)

    async def ask(_ready: Any, request: Any, **_kwargs: Any) -> Any:
        sent.append(request)
        return SimpleNamespace(value={"doc_type": "contract", "fields": {}}, reason_code=None)

    target = SimpleNamespace(model="test-model", window=object())
    settings = SimpleNamespace(reasoning="off")
    with (
        patch.object(model_fields.llm, "measurement_for", AsyncMock(return_value=object())),
        patch.object(model_fields.llm, "plan_budget", side_effect=plan),
        patch.object(model_fields.llm.answers, "ask", side_effect=ask),
    ):
        reply = await model_fields.ask_model(
            settings,  # type: ignore[arg-type]
            target,  # type: ignore[arg-type]
            object(),  # type: ignore[arg-type]
            pages,
            known_type=None,
        )

    assert reply.partial and (reply.pages_sent, reply.pages_total) == (2, 5)
    assert reply.doc_type == "contract"
    [request] = sent
    user = request.messages[-1]["content"]
    assert "--- Seite 2 ---" in user and "--- Seite 3 ---" not in user
    assert "die ersten 2 von 5 Seiten" in user
    assert "doc_type ist einer von" in request.messages[0]["content"]


async def test_modellgrund_wird_weitergereicht() -> None:
    async def ask(_ready: Any, _request: Any, **_kwargs: Any) -> Any:
        return SimpleNamespace(value=None, reason_code="model_budget_exhausted")

    with (
        patch.object(model_fields.llm, "measurement_for", AsyncMock(return_value=object())),
        patch.object(model_fields.llm, "plan_budget", return_value=SimpleNamespace(fits=True)),
        patch.object(model_fields.llm.answers, "ask", side_effect=ask),
    ):
        reply = await model_fields.ask_model(
            SimpleNamespace(reasoning="on"),  # type: ignore[arg-type]
            SimpleNamespace(model="m", window=object()),  # type: ignore[arg-type]
            object(),  # type: ignore[arg-type]
            [_page(["Vertrag"])],
            known_type="contract",
        )
    assert reply.reason == "model_budget_exhausted"
    assert reply.doc_type is None and reply.fields == {} and not reply.partial


def test_antwortschema_ist_streng_und_ohne_koordinaten() -> None:
    schema = model_fields.response_schema()
    assert schema["additionalProperties"] is False
    fields = schema["properties"]["fields"]
    assert fields["required"] == list(fields["properties"])
    for entry in fields["properties"].values():
        assert entry["required"] == ["value", "quote"]
        assert "box" not in entry["properties"]
    system, _user = model_fields.prompts(
        "x", known_type="policy", reasoning_enabled=True, pages_sent=1, pages_total=1
    )
    assert "Der Dokumenttyp steht fest: policy" in system
    assert "Keine Koordinaten" in system
    assert "nicht erneut" in system
