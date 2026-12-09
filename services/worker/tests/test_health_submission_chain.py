"""Einreichung der Versicherungs-App und Belegtabelle der Leistungsabrechnung.

Synthetische Belege (Musterkasse, Testperson Beispiel). Ohne Datenbank: nur
Regelschicht, Merge mit einer KI-Antwort und die Uebernahmeregeln.
"""

from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import fitz

from worker.health_documents.processor import (
    _apply_receipt_vision,
    _auto_confirmable,
    _blocking_warnings,
    _deterministic_fields,
    _read_receipts_visually,
    _semantic_fingerprint,
    _validated_fields,
)

_BLATT = (
    "Einreichung: 10000042\n"
    "Eingangsdatum: 02.12.2025 17:01:51\n"
    "Vertrag: 09111222X00\n"
    "Sparte: Kranken\n"
    "Dokumente: 2\n"
)
_APOTHEKE = (
    "Muster-Apotheke am Markt\n"
    "Rezept vom 28.11.2025\n"
    "PZN 01234567 Mittel 12,50\n"
    "PZN 07654321 Salbe 19,68\n"
    "Summe EUR 32,18\n"
)
_PRAXIS = (
    "Praxis Dr. Beispiel\n"
    "Rechnung Nr. R-2025-77\n"
    "Rechnungsdatum: 25.11.2025\n"
    "Ambulante Behandlung\n"
    "Rechnungsbetrag 56,30 EUR\n"
)


def _marked(*pages: str) -> str:
    return "".join(f"\n--- Seite {number} ---\n{text}" for number, text in
                   enumerate(pages, start=1))


def _statement(*rows: str, payout: str, patient: str = "Testperson Beispiel") -> str:
    return _marked(
        "Musterkasse Krankenversicherung\n"
        "Leistungsabrechnung Nr. 26 11 00001\n"
        "0107/ 01 000 000 E 00 ABC 00000 09.12.2025Team der Kundenberatung\n"
        f"{patient}, geb. 01.01.2015\n"
        + "\n".join(rows)
        + f"\nAuszahlungsbetrag {payout}\n"
    )


def test_blatt_gewinnt_vor_rezept_und_rechnung_auf_den_fotos() -> None:
    fields = _deterministic_fields(_marked(_BLATT, _APOTHEKE, _PRAXIS))

    assert fields["document_type"] == "submission_receipt"
    assert fields["external_reference"] == "10000042"
    assert fields["submission_date"] == "2025-12-02"
    # Oben erbt die Einreichung nichts von den Belegen.
    assert fields["billed_minor"] is None
    assert fields["provider_name"] is None
    assert fields["invoice_number"] is None


def test_je_belegseite_eine_position_mit_stabiler_nummer() -> None:
    fields = _deterministic_fields(_marked(_BLATT, _APOTHEKE, _PRAXIS))
    first, second = fields["items"]

    assert (first["page_number"], first["source_index"]) == (2, 0)
    assert (second["page_number"], second["source_index"]) == (3, 1)
    assert first["receipt_kind"] == "pharmacy"
    assert first["billed_minor"] == 3218
    assert first["provider_name"] == "Muster-Apotheke am Markt"
    assert second["receipt_kind"] == "doctor"
    assert second["billed_minor"] == 5630
    assert second["invoice_date"] == "2025-11-25"
    assert second["invoice_number"] == "R-2025-77"


def test_ein_dokument_ueber_zwei_seiten_ist_ein_beleg() -> None:
    blatt = _BLATT.replace("Dokumente: 2", "Dokumente: 1")
    fields = _deterministic_fields(_marked(blatt, _PRAXIS, "Seite 2 der Rechnung\n"))

    assert len(fields["items"]) == 1
    assert fields["items"][0]["page_number"] == 2


def test_einreichung_wird_trotz_unsicherer_fotos_uebernommen() -> None:
    deterministic = _deterministic_fields(_marked(_BLATT, _APOTHEKE, _PRAXIS))
    fields, confidence, warnings = _validated_fields(deterministic, None)
    photo_warnings = [*warnings, "ocr_low_confidence:2", "field_unverified:items.1.billed_minor",
                      "vision_requires_review:3", "model_unavailable"]

    assert _blocking_warnings(deterministic, photo_warnings) == []
    assert confidence >= 0.85
    assert _auto_confirmable(fields, [], confidence) is True
    # Eine Warnung zum Blatt selbst sperrt weiter.
    assert _blocking_warnings(deterministic, ["field_unverified:submission_date"])


def test_ki_ordnet_belege_den_seiten_zu_und_fuellt_luecken() -> None:
    deterministic = _deterministic_fields(_marked(_BLATT, _APOTHEKE, _PRAXIS))
    model = {"document_type": "invoice", "items": [
        {"page_number": 2, "provider_name": "Muster-Apotheke", "billed_minor": None,
         "receipt_kind": "pharmacy"},
        {"page_number": 3, "provider_name": "Praxis Dr. Beispiel", "billed_minor": 5630,
         "invoice_date": "2025-11-25", "receipt_kind": "doctor", "person_name": "Kind Beispiel"},
    ]}
    fields, _confidence, _warnings = _validated_fields(deterministic, model)

    assert fields["document_type"] == "submission_receipt"
    first, second = fields["items"]
    assert first["provider_name"] == "Muster-Apotheke"
    # Was die KI offen laesst, bleibt aus der Regel.
    assert first["billed_minor"] == 3218
    assert second["person_name"] == "Kind Beispiel"
    assert [item["source_index"] for item in fields["items"]] == [0, 1]


def test_ki_belege_ohne_saubere_seiten_gelten_nicht() -> None:
    deterministic = _deterministic_fields(_marked(_BLATT, _APOTHEKE, _PRAXIS))
    model = {"items": [{"page_number": 9, "provider_name": "Erfunden", "billed_minor": 100}]}
    fields, _confidence, _warnings = _validated_fields(deterministic, model)

    assert [item["provider_name"] for item in fields["items"]] == [
        "Muster-Apotheke am Markt", "Praxis Dr. Beispiel"]


def test_fingerabdruck_der_einreichung_haengt_nicht_an_den_fotos() -> None:
    once = _deterministic_fields(_marked(_BLATT, _APOTHEKE, _PRAXIS))
    again = _deterministic_fields(_marked(_BLATT, _APOTHEKE.replace("32,18", "32,10"), _PRAXIS))

    assert _semantic_fingerprint(once) == _semantic_fingerprint(again)
    other = _deterministic_fields(_marked(_BLATT.replace("10000042", "10000043"), _APOTHEKE))
    assert _semantic_fingerprint(once) != _semantic_fingerprint(other)


def test_eine_belegzeile_mit_selbstbehalt_bleibt_flach() -> None:
    deterministic = _deterministic_fields(_statement(
        "01 Ambulante Behandlung TAR2+ 419,86 419,86 419,86 2026",
        "-- Selbstbehalt TAR2+ - 164,77 2026",
        "Summe der Rechnungsbetraege / Erstattung 419,86 255,09",
        payout="255,09",
    ))
    fields, confidence, warnings = _validated_fields(deterministic, None)

    assert fields["items"] == []
    assert fields["billed_minor"] == 41986
    assert fields["approved_minor"] == 25509
    assert fields["deductible_minor"] == 16477
    assert fields["receipt_kind"] == "doctor"
    assert fields["person_name"] == "Testperson Beispiel"
    assert warnings == []
    assert confidence >= 0.85


def test_nicht_abgerechneter_beleg_ist_nicht_gedeckt() -> None:
    deterministic = _deterministic_fields(_statement(
        "01 nicht abgerechnete Kosten, siehe Erlaeuterung 81,45", payout="0,00",
    ))
    fields, _confidence, warnings = _validated_fields(deterministic, None)

    assert fields["billed_minor"] == 8145
    assert fields["approved_minor"] == 0
    assert fields["noncovered_minor"] == 8145
    assert "statement_total_mismatch" not in warnings


def test_zwei_belege_werden_zwei_positionen_je_beleg_nr() -> None:
    deterministic = _deterministic_fields(_statement(
        "01 Arznei- und Verbandmittel TAR1+ 44,25 44,25 44,25 2026",
        "-- Selbstbehalt TAR1+ - 28,52 2026",
        "02 Ambulante Behandlung TAR2+ 100,00 80,00 80,00 2026",
        "02 nicht abgerechnete Kosten, siehe Erlaeuterung 20,00",
        "Summe der Rechnungsbetraege / Erstattung 164,25 95,73",
        payout="95,73",
    ))
    model = {"items": [{"billed_minor": 1, "approved_minor": 1, "page_number": 1}]}
    fields, confidence, warnings = _validated_fields(deterministic, model)
    first, second = fields["items"]

    assert (first["source_index"], first["billed_minor"], first["approved_minor"]) == (
        0, 4425, 1573)
    assert first["deductible_minor"] == 2852
    assert first["receipt_kind"] == "pharmacy"
    # Volle Rechnung des Belegs: Hauptzeile plus nicht abgerechneter Rest.
    assert (second["source_index"], second["billed_minor"], second["approved_minor"]) == (
        1, 12000, 8000)
    assert second["noncovered_minor"] == 2000
    assert fields["billed_minor"] == 16425
    # Die KI ersetzt keine Belegtabelle, die mit der Auszahlung aufgeht.
    assert not _blocking_warnings(deterministic, warnings)
    assert confidence >= 0.85


def test_belegtabelle_die_nicht_aufgeht_ist_ein_widerspruch() -> None:
    deterministic = _deterministic_fields(_statement(
        "01 Ambulante Behandlung TAR2+ 100,00 100,00 100,00 2026",
        "Summe der Rechnungsbetraege / Erstattung 100,00 100,00",
        payout="90,00",
    ))
    _fields, confidence, warnings = _validated_fields(deterministic, None)

    assert "statement_total_mismatch" in warnings
    assert confidence < 0.85


def _vision_context(capabilities: list[str]) -> Any:
    return SimpleNamespace(settings=SimpleNamespace(provider="anthropic"), scope=None,
                           target=SimpleNamespace(selected=SimpleNamespace(
                               kind="llm", capabilities=capabilities)))


def _receipt_pdf(*pages: str) -> bytes:
    with fitz.open() as document:
        for text in pages:
            document.new_page().insert_text((50, 60), text, fontsize=11)
        return bytes(document.tobytes())


async def test_jedes_belegfoto_wird_zusaetzlich_per_bild_gelesen() -> None:
    items = _deterministic_fields(_marked(_BLATT, _APOTHEKE, _PRAXIS))["items"]
    answers = [
        SimpleNamespace(value={"provider_name": "Muster-Apotheke", "invoice_date": "2025-11-28",
                               "invoice_number": None, "billed_minor": 3210,
                               "receipt_kind": "pharmacy", "person_name": None},
                        reason_code=None),
        SimpleNamespace(value=None, reason_code="model_unavailable"),
    ]
    with patch("worker.health_documents.processor.llm.answers.ask",
               AsyncMock(side_effect=answers)) as ask:
        read, notes, warnings = await _read_receipts_visually(
            _receipt_pdf("Blatt", "Bon", "Rechnung"), items, _vision_context(["image_input"]),
            AsyncMock(), AsyncMock(return_value=False))

    assert ask.await_count == 2
    # Die Bildlesung gilt, wo sie etwas gelesen hat ...
    assert read[0]["billed_minor"] == 3210
    assert read[0]["provider_name"] == "Muster-Apotheke"
    assert read[0]["invoice_date"] == "2025-11-28"
    # Nur was sich geaendert hat, steht im Vermerk (das Datum las schon die OCR).
    assert notes[0]["fields"] == ["billed_minor", "provider_name"]
    # ... und ohne Antwort bleibt die Texterkennung.
    assert read[1] == items[1]
    assert warnings == ["model_unavailable:3"]
    # Ein Fehlschlag auf einer Belegseite sperrt die Einreichung nicht.
    deterministic = _deterministic_fields(_marked(_BLATT, _APOTHEKE, _PRAXIS))
    assert _blocking_warnings(deterministic, warnings) == []


async def test_ohne_bildfaehiges_modell_wird_nichts_gesendet() -> None:
    items = _deterministic_fields(_marked(_BLATT, _APOTHEKE))["items"]
    with patch("worker.health_documents.processor.llm.answers.ask", AsyncMock()) as ask:
        read, notes, warnings = await _read_receipts_visually(
            _receipt_pdf("Blatt", "Bon"), items, _vision_context(["structured_outputs"]),
            AsyncMock(), AsyncMock(return_value=False))
        none_read, _notes, _warnings = await _read_receipts_visually(
            _receipt_pdf("Blatt", "Bon"), items, None, AsyncMock(), AsyncMock())
    ask.assert_not_awaited()
    assert read == items and none_read == items and notes == [] and warnings == []


def test_unbrauchbare_bildwerte_zaehlen_nicht() -> None:
    item = _deterministic_fields(_marked(_BLATT, _APOTHEKE))["items"][0]
    read = _apply_receipt_vision(item, {
        "billed_minor": -5, "invoice_date": "gestern", "receipt_kind": "kiosk",
        "provider_name": None, "invoice_number": "", "person_name": "Kind Beispiel"})

    assert read["billed_minor"] == item["billed_minor"]
    assert read["invoice_date"] == item["invoice_date"]
    assert read["receipt_kind"] == "pharmacy"
    assert read["person_name"] == "Kind Beispiel"


def test_ohne_texterkennung_sperrt_das_gelesene_blatt_nicht() -> None:
    # Ohne Tesseract (oder Bildmodell) bleibt die Seite beim Textlayer. Hat die
    # Regel Nummer und Eingang gefunden, ist das Blatt trotzdem gelesen.
    deterministic = _deterministic_fields(_marked(_BLATT, _APOTHEKE))
    warnings = ["ocr_unavailable:1", "vision_unavailable:1", "ocr_unavailable:2"]
    assert _blocking_warnings(deterministic, warnings) == []
    # Fehlt dagegen die Fundstelle der Nummer, bleibt das ein Grund zur Pruefung.
    assert _blocking_warnings(deterministic, ["field_unverified:external_reference"]) == [
        "field_unverified:external_reference"]
