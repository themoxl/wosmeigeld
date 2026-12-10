"""Einreichung der Versicherungs-App und Belegtabelle der Leistungsabrechnung.

Synthetische Belege (Musterkasse, Testperson Beispiel). Ohne Datenbank: nur
Regelschicht, Merge mit einer KI-Antwort und die Uebernahmeregeln.
"""

from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import fitz
from app.services.receipt_grouping import receipt_groups

from worker.health_documents.processor import (
    _apply_receipt_vision,
    _auto_confirmable,
    _blocking_warnings,
    _deterministic_fields,
    _page_roles,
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


# --- Fotos einer Einreichung zu Belegen zusammenfassen -----------------------

_REZEPT = (
    "Rp.\n"
    "2 x Mittel 10 mg N1\n"
    "Fuer Herrn Testperson Beispiel\n"
    "Dr. med. Erika Beispiel, Aerztin fuer Allgemeinmedizin\n"
    "28.11.25\n"
)
_RECHNUNG_SEITE_1 = (
    "Praxis Dr. Beispiel\n"
    "Rechnung Nr. R-2025-77\n"
    "Rechnungsdatum: 25.11.2025\n"
    "Beratung 10,72\n"
    "Zwischensumme 40,00\n"
    "Seite 1 von 2\n"
)
_RECHNUNG_SEITE_2 = (
    "Praxis Dr. Beispiel\n"
    "Seite 2 von 2\n"
    "Untersuchung 16,30\n"
    "Rechnungsbetrag 56,30 EUR\n"
)


def _receipts(*pages: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    content = _marked(_BLATT, *pages)
    return receipt_groups(_deterministic_fields(content)["items"], _page_roles(content))


def test_rezept_und_apothekenquittung_sind_ein_beleg() -> None:
    receipts, notes = _receipts(_REZEPT, _APOTHEKE)

    assert len(receipts) == 1
    receipt = receipts[0]
    assert receipt["pages"] == [2, 3]
    # Die Werte kommen von der Quittung, die Positionsnummer vom ersten Foto.
    assert (receipt["page_number"], receipt["source_index"]) == (2, 0)
    assert receipt["billed_minor"] == 3218
    assert receipt["provider_name"] == "Muster-Apotheke am Markt"
    assert receipt["receipt_kind"] == "pharmacy"
    assert notes == [{"pages": [2, 3], "reasons": ["Rezept zur Quittung"]}]


def test_seiten_einer_rechnung_sind_ein_beleg_mit_dem_endbetrag() -> None:
    receipts, notes = _receipts(_RECHNUNG_SEITE_1, _RECHNUNG_SEITE_2)

    assert [receipt["pages"] for receipt in receipts] == [[2, 3]]
    # Die Zwischensumme der ersten Seite ist kleiner als der Rechnungsbetrag.
    assert receipts[0]["billed_minor"] == 5630
    assert receipts[0]["invoice_number"] == "R-2025-77"
    assert notes[0]["reasons"] == ["Folgeseite"]


def test_dieselbe_rechnung_zweimal_fotografiert_ist_ein_beleg() -> None:
    receipts, notes = _receipts(_PRAXIS, _PRAXIS)

    assert [receipt["pages"] for receipt in receipts] == [[2, 3]]
    assert receipts[0]["billed_minor"] == 5630
    assert notes[0]["reasons"] == ["gleiche Rechnungsnummer"]


def test_verschiedene_belege_einer_einreichung_bleiben_getrennt() -> None:
    receipts, notes = _receipts(_APOTHEKE, _PRAXIS)

    assert [receipt["pages"] for receipt in receipts] == [[2], [3]]
    assert [receipt["source_index"] for receipt in receipts] == [0, 1]
    assert notes == []


def _photo(page: int, **values: Any) -> dict[str, Any]:
    return {"person_name": None, "provider_name": None, "invoice_number": None,
            "invoice_date": None, "billed_minor": None, "approved_minor": None,
            "deductible_minor": None, "noncovered_minor": None, "page_number": page,
            "pages": [page], "source_index": page - 2, "receipt_kind": None, **values}


def test_verschieden_gelesener_betrag_derselben_quittung_gilt_vom_ersten_foto() -> None:
    # Rechnung und zweimal dasselbe Rezept mit Apothekenaufdruck: die
    # Texterkennung liest die Zahl auf jedem Foto etwas anders.
    receipts, _notes = receipt_groups([
        _photo(2, provider_name="Muster-Apotheke", invoice_number="2600001",
               invoice_date="2026-01-30", billed_minor=8740, receipt_kind="pharmacy"),
        _photo(3, provider_name="Muster Apotheke", invoice_number="40400027",
               invoice_date="2026-01-16", billed_minor=8840, receipt_kind="pharmacy"),
        _photo(4, provider_name="Muster-Apotheke Inhaber Beispiel",
               invoice_date="2026-01-16", billed_minor=8920, receipt_kind="pharmacy"),
    ], {})

    assert [receipt["pages"] for receipt in receipts] == [[2, 3, 4]]
    assert receipts[0]["billed_minor"] == 8740
    assert receipts[0]["invoice_number"] == "2600001"


def test_betrag_auf_mehreren_fotos_ist_die_summe_der_rechnung() -> None:
    receipts, _notes = receipt_groups([
        _photo(2, provider_name="Zahnarztpraxis Beispiel", invoice_number="4711-0815",
               receipt_kind="dentist", person_name="Kind Beispiel"),
        _photo(3, provider_name="Zahnarztpraxis Beispiel", invoice_number="4711-0815",
               billed_minor=50000, invoice_date="2026-04-17"),
        _photo(4, provider_name="Zahnarztpraxis Beispiel", billed_minor=48000,
               invoice_date="2026-04-15"),
        _photo(5, provider_name="Zahnarztpraxis Beispiel", billed_minor=50000),
        _photo(6, provider_name="Zahnarztpraxis Beispiel", invoice_number="4711-0815",
               billed_minor=2000),
    ], {})

    assert len(receipts) == 1
    receipt = receipts[0]
    assert receipt["pages"] == [2, 3, 4, 5, 6]
    assert receipt["billed_minor"] == 50000
    assert receipt["invoice_date"] == "2026-04-17"
    assert receipt["person_name"] == "Kind Beispiel"
    assert receipt["receipt_kind"] == "dentist"


def test_aktenzeichen_statt_aussteller_wird_ersetzt() -> None:
    receipts, _notes = receipt_groups([
        _photo(2, provider_name="Praxis Beispiel", invoice_number="1111/2222/0003",
               billed_minor=18000, receipt_kind="doctor"),
        _photo(3, provider_name="1111/2222/0003 01.02.26/abc/0",
               invoice_number="1111/2222/0003", billed_minor=27500, receipt_kind="doctor"),
    ], {})

    assert receipts[0]["billed_minor"] == 27500
    assert receipts[0]["provider_name"] == "Praxis Beispiel"


def test_arztblatt_ohne_betrag_vor_der_apotheke_ist_ihr_rezept() -> None:
    receipts, notes = receipt_groups([
        _photo(2, provider_name="Praxis Beispiel", billed_minor=8000,
               invoice_number="R-1001", receipt_kind="doctor"),
        _photo(3, provider_name="Dr. med. Erika Muster", receipt_kind="doctor"),
        _photo(4, provider_name="Apotheke am Markt", billed_minor=3150,
               receipt_kind="pharmacy"),
    ], {})

    assert [receipt["pages"] for receipt in receipts] == [[2], [3, 4]]
    assert notes == [{"pages": [3, 4], "reasons": ["Foto ohne Betrag"]}]


def test_gleicher_aussteller_mit_zwei_nummern_bleibt_zwei_belege() -> None:
    receipts, _notes = receipt_groups([
        _photo(2, provider_name="Praxis Beispiel", invoice_number="R-1001",
               billed_minor=8000, invoice_date="2026-01-10"),
        _photo(3, provider_name="Praxis Beispiel", invoice_number="R-1002",
               billed_minor=4500, invoice_date="2026-01-24"),
        # Gleicher Aussteller ohne Nummer, aber Monate spaeter: eigener Beleg.
        _photo(4, provider_name="Praxis Beispiel", billed_minor=3000,
               invoice_date="2026-06-02"),
    ], {})

    assert [receipt["pages"] for receipt in receipts] == [[2], [3], [4]]


def test_zwei_filialen_einer_kette_mit_eigenen_betraegen_bleiben_zwei_belege() -> None:
    receipts, _notes = receipt_groups([
        _photo(2, provider_name="Muster-Apotheke am Markt", billed_minor=3218,
               invoice_date="2026-11-28", receipt_kind="pharmacy"),
        _photo(3, provider_name="Muster-Apotheke Bahnhof", billed_minor=1840,
               invoice_date="2026-11-29", receipt_kind="pharmacy"),
    ], {})

    assert [receipt["pages"] for receipt in receipts] == [[2], [3]]


def test_rezeptrolle_aus_der_bildlesung_ordnet_das_rezept_der_quittung_zu() -> None:
    photos = [
        _photo(2, provider_name="Apotheke am Markt", billed_minor=15840,
               receipt_kind="pharmacy"),
        # Rezeptformular mit Apothekenaufdruck, Betrag anders gelesen.
        _photo(3, provider_name="Dr. med. Erika Muster", billed_minor=15880,
               receipt_kind="doctor"),
    ]

    assert len(receipt_groups(photos, {})[0]) == 2
    receipts, notes = receipt_groups(photos, {3: "prescription"})
    assert [receipt["pages"] for receipt in receipts] == [[2, 3]]
    assert receipts[0]["billed_minor"] == 15840
    assert notes[0]["reasons"] == ["Rezept zur Quittung"]


def test_rezept_neben_einer_arztrechnung_bleibt_ein_eigener_beleg() -> None:
    receipts, _notes = receipt_groups([
        _photo(2, provider_name="Praxis Beispiel", billed_minor=8000,
               invoice_number="R-1001", receipt_kind="doctor"),
        # Rezept mit Apothekenaufdruck: ein anderer Kauf als der Arztbesuch.
        _photo(3, provider_name="Apotheke am Markt", billed_minor=3150,
               receipt_kind="pharmacy"),
    ], {3: "prescription"})

    assert [receipt["pages"] for receipt in receipts] == [[2], [3]]


def test_ein_dokument_laut_blatt_behaelt_alle_seiten() -> None:
    blatt = _BLATT.replace("Dokumente: 2", "Dokumente: 1")
    content = _marked(blatt, _PRAXIS, "Anlage zur Rechnung\n")
    receipts, notes = receipt_groups(_deterministic_fields(content)["items"],
                                      _page_roles(content))

    assert [receipt["pages"] for receipt in receipts] == [[2, 3]]
    assert notes == []


def test_seitenrollen_aus_dem_text() -> None:
    roles = _page_roles(_marked(_BLATT, _REZEPT, _RECHNUNG_SEITE_1, _RECHNUNG_SEITE_2,
                                _APOTHEKE))

    # "Rezept vom ..." auf einer Quittung macht sie nicht zum Rezeptformular.
    assert roles == {2: "prescription", 4: "continuation"}


async def test_bildlesung_meldet_die_rolle_des_fotos() -> None:
    items = _deterministic_fields(_marked(_BLATT, _APOTHEKE, _REZEPT))["items"]
    empty = {"provider_name": None, "invoice_date": None, "invoice_number": None,
             "billed_minor": None, "receipt_kind": None, "person_name": None}
    answers = [
        SimpleNamespace(value={**empty, "page_role": "invoice"}, reason_code=None),
        SimpleNamespace(value={**empty, "page_role": "Rezeptblatt"}, reason_code=None),
    ]
    with patch("worker.health_documents.processor.llm.answers.ask",
               AsyncMock(side_effect=answers)):
        _read, notes, _warnings = await _read_receipts_visually(
            _receipt_pdf("Blatt", "Bon", "Rezept"), items, _vision_context(["image_input"]),
            AsyncMock(), AsyncMock(return_value=False))

    assert notes[0]["role"] == "invoice"
    # Eine Rolle ausserhalb der festen Liste zaehlt nicht.
    assert "role" not in notes[1]


def test_fingerabdruck_haengt_nicht_an_der_seitenliste() -> None:
    fields = _deterministic_fields(_statement(
        "01 Ambulante Behandlung TAR2+ 100,00 80,00 80,00 2026",
        "02 Arznei- und Verbandmittel TAR1+ 20,00 20,00 20,00 2026",
        "Summe der Rechnungsbetraege / Erstattung 120,00 100,00",
        payout="100,00",
    ))
    with_pages = {**fields, "items": [{**item, "pages": [1]} for item in fields["items"]]}

    assert _semantic_fingerprint(fields) == _semantic_fingerprint(with_pages)


# --- Belegtabelle: weitere Tarife unter derselben Beleg-Nr -------------------


def test_tariffolgezeilen_einer_beleg_nr_zaehlen_mit() -> None:
    deterministic = _deterministic_fields(_statement(
        "01 Zahnbehandlung TAR3+ 500,00 300,00 300,00 2026",
        "Zahnersatz (90%) TAR3+ 120,00 108,00 2026",
        "Zahnprophylaxe TAR3+ 80,00 80,00 2026",
        "Summe der Rechnungsbetraege / Erstattung 500,00 488,00",
        payout="488,00",
    ))
    fields, confidence, warnings = _validated_fields(deterministic, None)

    # Ein Beleg bleibt flach; die Erstattung ist die aller drei Tarife.
    assert fields["items"] == []
    assert fields["billed_minor"] == 50000
    assert fields["approved_minor"] == 48800
    assert fields["receipt_kind"] == "dentist"
    assert "statement_total_mismatch" not in warnings
    assert confidence >= 0.85


def test_tariffolgezeilen_gehoeren_zur_beleg_nr_darueber() -> None:
    deterministic = _deterministic_fields(_statement(
        "01 Zahnbehandlung TAR3+ 300,00 200,00 200,00 2026",
        "Zahnersatz (90%) TAR3+ 100,00 90,00 2026",
        "-- Selbstbehalt TAR3+ - 50,00 2026",
        "02 Arznei- und Verbandmittel TAR1+ 40,00 40,00 40,00 2026",
        "Summe der Rechnungsbetraege / Erstattung 340,00 280,00",
        payout="280,00",
    ))
    fields, _confidence, warnings = _validated_fields(deterministic, None)
    first, second = fields["items"]

    assert (first["billed_minor"], first["approved_minor"], first["deductible_minor"]) == (
        30000, 24000, 5000)
    assert (second["billed_minor"], second["approved_minor"]) == (4000, 4000)
    assert "statement_total_mismatch" not in warnings
