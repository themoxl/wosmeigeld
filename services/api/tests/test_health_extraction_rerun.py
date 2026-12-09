"""Neu auswerten nimmt keine Bestaetigung zurueck.

Echter Worker-Lauf gegen die Testdatenbank, ohne KI (es gelten die
Textregeln). Synthetische PDFs, keine echten Belege.
"""

from __future__ import annotations

import asyncio
import sys
import uuid
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))

from worker.health_documents import processor  # noqa: E402

from app.core.db import get_session_factory
from tests.test_household_documents import (  # noqa: F401 - storage_root ist autouse
    Headers,
    _household,
    _pdf,
    _sql,
    client,
    storage_root,
)

INVOICE = [
    "Praxis Beispiel",
    "Rechnung",
    "Rechnungsnummer: R-2026-77",
    "Rechnungsdatum: 10.10.2026",
    "Patient: Testperson Beispiel",
    "Gesamtbetrag: 120,00 EUR",
]


# Dieselbe Rechnung als andere Datei, etwa ein zweites Mal aus dem Portal
# geladen: gleiche Werte, eine Zeile mehr.
INVOICE_COPY = [*INVOICE, "Vielen Dank fuer Ihren Besuch"]


def _person(headers: Headers) -> str:
    person = client.post(
        "/v1/reimbursements/people", json={"display_name": "Testperson"}, headers=headers
    )
    assert person.status_code == 201, person.text
    return str(person.json()["id"])


def _upload(
    headers: Headers, person_id: str | None = None, lines: list[str] | None = None
) -> str:
    with patch("app.api.v1.routes.reimbursements.drain_queue_actor.send"):
        response = client.post(
            "/v1/reimbursements/documents",
            data={"person_id": person_id or _person(headers)},
            files={"file": ("Rechnung.pdf", _pdf(lines or INVOICE), "application/pdf")},
            headers=headers,
        )
    assert response.status_code == 201, response.text
    return str(response.json()["document"]["id"])


def _extract(headers: Headers, preferred: str | None = None) -> None:
    async def run() -> None:
        async with get_session_factory()() as session:
            await processor.process_queued_documents(
                session, uuid.UUID(headers["X-Household-Id"]),
                uuid.UUID(preferred) if preferred else None,
                AsyncMock(), AsyncMock(return_value=False),
            )
            await session.commit()

    asyncio.run(run())


def _reprocess_all(headers: Headers, expected: int = 1) -> str:
    """Alle neu auswerten; gibt den Beleg zurueck, mit dem der Lauf beginnt."""
    # Die Aufgaben der Uploads sind hier nie zu Ende gelaufen (der Test ruft
    # die Auslese direkt auf); im Betrieb sind sie laengst fertig.
    _sql(
        "update ai_tasks set status = 'completed', completed_at = now() "
        "where household_id = %s and status in ('queued', 'running')",
        headers["X-Household-Id"],
    )
    with patch("app.api.v1.routes.reimbursements.drain_queue_actor.send"):
        response = client.post("/v1/reimbursements/documents/reprocess-all", headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["queued"] == expected
    rows = _sql(
        "select input->>'document_id' from ai_tasks where id = %s", response.json()["task_id"]
    )
    return str(rows[0][0])


def _confirm(headers: Headers, document_id: str, data: dict[str, Any]) -> dict[str, Any]:
    response = client.post(
        f"/v1/reimbursements/documents/{document_id}/confirm-extraction",
        json={"structured_data": data, "create_case": False},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    return dict(response.json()["extraction"])


def _original_with_copy(headers: Headers) -> tuple[str, str, dict[str, Any]]:
    """Ein bestaetigter Beleg und dieselbe Rechnung noch einmal als Duplikat."""
    person_id = _person(headers)
    original = _upload(headers, person_id)
    _extract(headers)
    first = _confirm(headers, original, _extraction(headers, original)["structured_data"])
    copy = _upload(headers, person_id, INVOICE_COPY)
    _extract(headers)
    assert _document(headers, copy)["processing_status"] == "duplicate"
    return original, copy, first


def _document(headers: Headers, document_id: str) -> dict[str, Any]:
    response = client.get(f"/v1/reimbursements/documents/{document_id}", headers=headers)
    assert response.status_code == 200, response.text
    return dict(response.json())


def _extraction(headers: Headers, document_id: str) -> dict[str, Any]:
    response = client.get(
        f"/v1/reimbursements/documents/{document_id}/extraction", headers=headers
    )
    assert response.status_code == 200, response.text
    return dict(response.json())


def test_neu_auswerten_laesst_bestaetigte_werte_bestaetigt() -> None:
    owner = _household()
    document_id = _upload(owner)
    _extract(owner)
    assert _document(owner, document_id)["processing_status"] == "needs_review"

    reading = _extraction(owner, document_id)["structured_data"]
    corrected = {**reading, "provider_name": "Praxis Korrigiert"}
    confirmed = client.post(
        f"/v1/reimbursements/documents/{document_id}/confirm-extraction",
        json={"structured_data": corrected, "create_case": False},
        headers=owner,
    )
    assert confirmed.status_code == 200, confirmed.text
    first = confirmed.json()["extraction"]

    _reprocess_all(owner)
    _extract(owner)
    assert _document(owner, document_id)["processing_status"] == "confirmed"
    again = _extraction(owner, document_id)
    assert again["id"] != first["id"]
    assert again["confirmed_data"]["provider_name"] == "Praxis Korrigiert"
    assert again["confirmed_at"] == first["confirmed_at"]
    assert again["confirmed_by"] == first["confirmed_by"]
    # Die neue Lesung liegt daneben zum Vergleich.
    assert again["structured_data"]["provider_name"] == "Praxis Beispiel"
    assert "previous_confirmation_preserved" in again["validation_warnings"]


def test_frueher_zurueckgesetzte_bestaetigung_kommt_wieder() -> None:
    """So stand es nach einem Neu auswerten mit 0.8.0: nur noch die Werte als
    previous_confirmed_data, der Beleg zurueck in der Pruefung."""
    owner = _household()
    document_id = _upload(owner)
    _extract(owner)
    reading = _extraction(owner, document_id)["structured_data"]
    confirmed = client.post(
        f"/v1/reimbursements/documents/{document_id}/confirm-extraction",
        json={"structured_data": reading, "create_case": False},
        headers=owner,
    )
    assert confirmed.status_code == 200, confirmed.text
    first = confirmed.json()["extraction"]
    _sql(
        "insert into document_extractions (household_id, insured_person_id, document_id, "
        "extractor_version, schema_version, status, structured_data, "
        "previous_confirmed_data, validation_warnings) "
        "select household_id, insured_person_id, document_id, extractor_version, "
        "schema_version, 'needs_review', structured_data, confirmed_data, "
        "'[\"previous_confirmation_preserved\"]'::jsonb "
        "from document_extractions where id = %s",
        first["id"],
    )
    _sql(
        "update reimbursement_documents set processing_status = 'needs_review' where id = %s",
        document_id,
    )

    _reprocess_all(owner)
    _extract(owner)
    assert _document(owner, document_id)["processing_status"] == "confirmed"
    again = _extraction(owner, document_id)
    assert again["confirmed_data"] == first["confirmed_data"]
    assert again["confirmed_at"] == first["confirmed_at"]


def test_ohne_bestaetigung_bleibt_die_pruefung() -> None:
    owner = _household()
    document_id = _upload(owner)
    _extract(owner)
    _sql(
        "update document_extractions set previous_confirmed_data = 'null'::jsonb "
        "where document_id = %s",
        document_id,
    )
    _sql(
        "update reimbursement_documents set processing_status = 'needs_review' where id = %s",
        document_id,
    )
    _reprocess_all(owner)
    _extract(owner)
    assert _document(owner, document_id)["processing_status"] == "needs_review"
    again = _extraction(owner, document_id)
    assert again["confirmed_at"] is None
    assert "previous_confirmation_preserved" not in again["validation_warnings"]


def test_alle_neu_auswerten_laesst_das_original_neben_seiner_kopie_bestaetigt() -> None:
    owner = _household()
    original, copy, first = _original_with_copy(owner)

    start = _reprocess_all(owner, expected=2)
    # Der Lauf beginnt mit dem aeltesten Beleg, nicht mit irgendeinem.
    assert start == original
    _extract(owner, preferred=start)

    assert _document(owner, original)["processing_status"] == "confirmed"
    assert _extraction(owner, original)["confirmed_at"] == first["confirmed_at"]
    assert _document(owner, copy)["processing_status"] == "duplicate"


def test_das_original_bleibt_auch_wenn_die_kopie_zuerst_gelesen_wird() -> None:
    owner = _household()
    original, copy, first = _original_with_copy(owner)

    _reprocess_all(owner, expected=2)
    _extract(owner, preferred=copy)

    assert _document(owner, original)["processing_status"] == "confirmed"
    assert _extraction(owner, original)["confirmed_at"] == first["confirmed_at"]
    assert _document(owner, copy)["processing_status"] == "duplicate"


def test_vertauschtes_paar_aus_0_8_0_kommt_wieder_in_ordnung() -> None:
    """Nach "Alle neu auswerten" mit 0.8.0 stand das bestaetigte Original als
    Duplikat seiner Kopie da, die Kopie in der Pruefung."""
    owner = _household()
    original, copy, first = _original_with_copy(owner)
    _sql(
        "insert into document_extractions (household_id, insured_person_id, document_id, "
        "extractor_version, schema_version, status, structured_data, "
        "previous_confirmed_data, validation_warnings) "
        "select household_id, insured_person_id, document_id, extractor_version, "
        "schema_version, 'needs_review', structured_data, confirmed_data, "
        "'[\"previous_confirmation_preserved\", \"semantic_duplicate\"]'::jsonb "
        "from document_extractions where id = %s",
        first["id"],
    )
    _sql(
        "update reimbursement_documents set processing_status = 'duplicate' where id = %s",
        original,
    )
    _sql(
        "update reimbursement_documents set processing_status = 'needs_review' where id = %s",
        copy,
    )

    _extract(owner, preferred=_reprocess_all(owner, expected=2))

    assert _document(owner, original)["processing_status"] == "confirmed"
    again = _extraction(owner, original)
    assert again["confirmed_data"] == first["confirmed_data"]
    assert again["confirmed_at"] == first["confirmed_at"]
    assert _document(owner, copy)["processing_status"] == "duplicate"


def test_eine_bestaetigte_kopie_weicht_dem_aelteren_bestaetigten_original() -> None:
    owner = _household()
    original, copy, first = _original_with_copy(owner)
    _confirm(owner, copy, _extraction(owner, copy)["structured_data"])
    assert _document(owner, copy)["processing_status"] == "confirmed"

    _extract(owner, preferred=_reprocess_all(owner, expected=2))

    assert _document(owner, original)["processing_status"] == "confirmed"
    assert _extraction(owner, original)["confirmed_at"] == first["confirmed_at"]
    assert _document(owner, copy)["processing_status"] == "duplicate"
    assert _extraction(owner, copy)["confirmed_at"] is None


def test_einzeln_neu_ausgewertet_bleibt_auch_die_bestaetigte_kopie() -> None:
    """Solange das Original nicht selbst bestaetigt dasteht, nimmt eine neue
    Lesung keinem Beleg die Bestaetigung weg."""
    owner = _household()
    person_id = _person(owner)
    original = _upload(owner, person_id)
    _extract(owner)
    assert _document(owner, original)["processing_status"] == "needs_review"
    copy = _upload(owner, person_id, INVOICE_COPY)
    _extract(owner)
    kept = _confirm(owner, copy, _extraction(owner, copy)["structured_data"])

    _extract(owner, preferred=_reprocess_all(owner, expected=2))

    assert _document(owner, copy)["processing_status"] == "confirmed"
    assert _extraction(owner, copy)["confirmed_at"] == kept["confirmed_at"]


def test_berichtigte_bestaetigung_erkennt_dieselbe_rechnung_weiter_als_duplikat() -> None:
    owner = _household()
    person_id = _person(owner)
    original = _upload(owner, person_id)
    _extract(owner)
    reading = _extraction(owner, original)["structured_data"]
    _confirm(owner, original, {**reading, "provider_name": "Praxis Korrigiert"})
    _extract(owner, preferred=_reprocess_all(owner))
    assert _document(owner, original)["processing_status"] == "confirmed"

    # Dieselbe Rechnung kommt noch einmal: sie liest sich wie das Original vor
    # der Berichtigung und ist deshalb sein Duplikat.
    copy = _upload(owner, person_id, INVOICE_COPY)
    _extract(owner)
    assert _document(owner, copy)["processing_status"] == "duplicate"
