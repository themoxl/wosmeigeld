"""Eingang/Ablage ohne Datenbank oder Modellserver: atomare Auswahl, Vorschlaege
aus belegten Daten und kleine Seitenbilder. Die API/DB-Tests stehen zusaetzlich
in test_household_documents.py.
"""

import io
import sys
from collections.abc import Coroutine
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, TypeVar, cast
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from PIL import Image
from pydantic import ValidationError

from app.schemas.household_document import (
    DOCUMENT_REVIEW_BATCH_LIMIT,
    HouseholdDocument,
    HouseholdDocumentReviewRequest,
)
from app.services import household_document_filing_service as filing
from app.services import household_document_queries as queries
from app.services import household_document_service as service

NOW = datetime(2026, 11, 29, 10, tzinfo=UTC)
T = TypeVar("T")


def _run_now(coro: Coroutine[Any, Any, T]) -> T:
    """Alle Awaitables dieser Unit-Tests sind sofort aufgeloeste Mocks.

    Eine echte I/O-Wartezeit waere hier ein Fehler: dafuer existieren die
    getrennten Integrationstests. Kein Eventloop/Socket-Setup notwendig.
    """
    try:
        coro.send(None)
    except StopIteration as done:
        return cast(T, done.value)
    finally:
        coro.close()
    raise AssertionError("Unit-Test hat auf echte asynchrone I/O gewartet")


def _row(document_id: UUID, **overrides: Any) -> Any:
    return SimpleNamespace(
        **{
            "id": document_id,
            "status": "ready",
            "filed_at": None,
            "updated_at": NOW,
            "title": "Scan",
            "tags": [],
            **overrides,
        }
    )


def _rows(values: list[Any]) -> Any:
    return SimpleNamespace(all=lambda: values)


def _doc(**overrides: Any) -> HouseholdDocument:
    return HouseholdDocument(
        **{
            "id": uuid4(),
            "title": "Scan",
            "doc_type": "contract",
            "doc_type_source": "rule",
            "original_filename": "Scan.pdf",
            "mime_type": "application/pdf",
            "size_bytes": 5000,
            "sha256": "a" * 64,
            "page_count": 1,
            "status": "ready",
            "error": None,
            "document_date": date(2026, 11, 20),
            "notes": None,
            "tags": [],
            "supersedes_id": None,
            "uploaded_by": None,
            "processed_at": NOW,
            "created_at": NOW,
            "updated_at": NOW,
            "filed_at": None,
            "link_count": 0,
            **overrides,
        }
    )


def _extraction(
    status: str, *, provider: str = "Stadtwerke", verified: bool = True, number: str | None = None
) -> Any:
    fields = {"provider": provider, "contract_number": number}
    evidence = {key: {"verified": verified, "quote_matches_value": verified} for key in fields}
    return SimpleNamespace(
        _mapping={
            "status": status,
            "confirmed_fields": fields if status == "confirmed" else None,
            "fields": fields,
            "field_evidence": evidence,
            "warnings": [],
        }
    )


def test_review_request_bounds_and_single_document_changes() -> None:
    with pytest.raises(ValidationError):
        HouseholdDocumentReviewRequest(document_ids=[], state="filed")
    with pytest.raises(ValidationError):
        HouseholdDocumentReviewRequest(
            document_ids=[uuid4()] * (DOCUMENT_REVIEW_BATCH_LIMIT + 1), state="filed"
        )
    with pytest.raises(ValidationError):
        HouseholdDocumentReviewRequest.model_validate(
            {
                "document_ids": [uuid4(), uuid4()],
                "state": "filed",
                "changes": {"expected_updated_at": NOW, "title": "Neu"},
            }
        )
    with pytest.raises(ValidationError):
        HouseholdDocumentReviewRequest.model_validate(
            {"document_ids": [uuid4()], "state": "inbox", "changes": {"expected_updated_at": NOW}}
        )


def test_summary_is_one_household_scoped_aggregate_and_filters_are_independent() -> None:
    household = uuid4()
    session = AsyncMock()
    values = {
        "total": 10,
        "inbox": 5,
        "inbox_ready": 3,
        "inbox_waiting": 1,
        "inbox_failed": 1,
        "failed": 2,
        "health_suggested": 0,
        "duplicates": 1,
    }
    session.execute.return_value = SimpleNamespace(one=lambda: SimpleNamespace(_mapping=values))
    result = _run_now(queries.document_summary(session, household))
    assert result.model_dump() == values
    session.execute.assert_awaited_once()
    statement, params = session.execute.await_args.args
    assert "count(*) filter" in str(statement)
    assert params == {"household_id": str(household)}
    conditions, _params = queries._filters(
        household,
        entity_type=None,
        entity_id=None,
        doc_type=None,
        status_filter="ready",
        q=None,
        tag=None,
        link_state=None,
        review_state="inbox",
    )
    assert "d.filed_at is null" in conditions and "d.status = :status" in conditions


def test_batch_preserves_existing_filing_time_and_uses_two_statements() -> None:
    household, first, second = uuid4(), uuid4(), uuid4()
    old = NOW - timedelta(days=1)
    session = AsyncMock()
    session.execute.side_effect = [
        _rows([_row(second, filed_at=old), _row(first)]),
        _rows([_row(first, filed_at=NOW)]),
    ]
    result = _run_now(
        service.review_documents(
            session,
            household,
            uuid4(),
            HouseholdDocumentReviewRequest(document_ids=[first, second, first], state="filed"),
        )
    )
    assert [item.id for item in result.items] == [first, second]
    assert [item.filed_at for item in result.items] == [NOW, old]
    assert session.execute.await_count == 2
    select, update = session.execute.await_args_list
    assert "order by id for update" in str(select.args[0])
    assert "household_id = :household_id" in str(select.args[0])
    assert select.args[1]["household_id"] == str(household)
    assert "filed_at is null" in str(update.args[0])


@pytest.mark.parametrize("problem, code", [("missing", 404), ("pending", 409)])
def test_batch_validates_all_documents_before_any_write(problem: str, code: int) -> None:
    first, second = uuid4(), uuid4()
    session = AsyncMock()
    session.execute.return_value = _rows(
        [_row(first)] if problem == "missing" else [_row(first), _row(second, status="pending")]
    )
    with pytest.raises(HTTPException) as failure:
        _run_now(
            service.review_documents(
                session,
                uuid4(),
                uuid4(),
                HouseholdDocumentReviewRequest(document_ids=[first, second], state="filed"),
            )
        )
    assert failure.value.status_code == code
    # Vor dem Fehler wird nur gelesen - beim fehlenden Dokument zusaetzlich die
    # Rechtepruefung, die "nicht gefunden" von "nur lesbar" unterscheidet.
    statements = [str(call.args[0]) for call in session.execute.await_args_list]
    assert len(statements) == (2 if problem == "missing" else 1)
    assert not any("update household_documents" in statement for statement in statements)


def test_selected_changes_merge_tags_and_link_atomically(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    doc_id, household, target, user = uuid4(), uuid4(), uuid4(), uuid4()
    session = AsyncMock()
    session.execute.side_effect = [
        _rows([_row(doc_id, tags=["Wohnen"])]),
        _rows([_row(doc_id, title="Stadtwerke – Vertrag", tags=["Wohnen", "Miete"], filed_at=NOW)]),
    ]
    require = AsyncMock()
    link = AsyncMock(return_value=(uuid4(), True))
    monkeypatch.setattr(service, "require_entity", require)
    monkeypatch.setattr(service, "_insert_link", link)
    request = HouseholdDocumentReviewRequest.model_validate(
        {
            "document_ids": [doc_id],
            "state": "filed",
            "changes": {
                "expected_updated_at": NOW,
                "title": "  Stadtwerke – Vertrag  ",
                "add_tags": ["wohnen", "Miete"],
                "link": {"entity_type": "contract", "entity_id": target},
            },
        }
    )
    result = _run_now(service.review_documents(session, household, user, request))
    require.assert_awaited_once_with(session, household, "contract", target)
    link.assert_awaited_once_with(
        session, household, user, doc_id, request.changes.link if request.changes else None
    )
    assert result.items[0].tags == ["Wohnen", "Miete"]
    statement, params = session.execute.await_args.args
    assert "title = :title" in str(statement) and "filed_at = now()" in str(statement)
    assert params["title"] == "Stadtwerke – Vertrag"
    assert params["tags"] == ["Wohnen", "Miete"]


def test_stale_draft_cannot_overwrite_another_editor(monkeypatch: pytest.MonkeyPatch) -> None:
    doc_id = uuid4()
    session = AsyncMock()
    session.execute.return_value = _rows([_row(doc_id, updated_at=NOW + timedelta(seconds=10))])
    link = AsyncMock()
    monkeypatch.setattr(service, "_insert_link", link)
    request = HouseholdDocumentReviewRequest.model_validate(
        {
            "document_ids": [doc_id],
            "state": "filed",
            "changes": {
                "expected_updated_at": NOW,
                "title": "Alt",
                "link": {"entity_type": "contract", "entity_id": uuid4()},
            },
        }
    )
    with pytest.raises(HTTPException) as failure:
        _run_now(service.review_documents(session, uuid4(), uuid4(), request))
    assert failure.value.detail == "household_document_review_conflict"
    session.execute.assert_awaited_once()
    link.assert_not_awaited()


def test_reopen_does_not_change_metadata() -> None:
    doc_id = uuid4()
    session = AsyncMock()
    session.execute.side_effect = [
        _rows([_row(doc_id, filed_at=NOW, tags=["Beleg"])]),
        _rows([_row(doc_id, tags=["Beleg"])]),
    ]
    result = _run_now(
        service.review_documents(
            session,
            uuid4(),
            uuid4(),
            HouseholdDocumentReviewRequest(document_ids=[doc_id], state="inbox"),
        )
    )
    assert result.items[0].filed_at is None
    assert result.items[0].tags == ["Beleg"]
    assert "set filed_at = null" in str(session.execute.await_args.args[0])


def test_typbasierter_vorschlag_sucht_nur_passende_akten(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    doc = _doc(doc_type="tax")
    monkeypatch.setattr(filing.queries, "get_document", AsyncMock(return_value=doc))
    session = AsyncMock()
    session.execute.return_value = _rows([])
    result = _run_now(filing.suggest_filing(session, uuid4(), doc.id))
    assert result.tags == ["Steuern"] and result.title is None and result.link is None
    session.execute.assert_awaited_once()
    assert "household_document_collections" in str(session.execute.await_args.args[0])


def test_belegter_anbieter_und_eindeutiger_vertrag(monkeypatch: pytest.MonkeyPatch) -> None:
    doc, target = _doc(), uuid4()
    monkeypatch.setattr(filing.queries, "get_document", AsyncMock(return_value=doc))
    session = AsyncMock()
    session.execute.side_effect = [
        _rows([]),
        SimpleNamespace(first=lambda: _extraction("proposed")),
        _rows([SimpleNamespace(id=target, name="Strom")]),
    ]
    result = _run_now(filing.suggest_filing(session, uuid4(), doc.id))
    assert result.title == "Stadtwerke – Vertrag · 20.11.2026"
    assert result.tags == ["Verträge"]
    assert result.link and result.link.entity_id == target and result.link.reason == "provider"
    assert all(
        str(call.args[0]).startswith(("select ", "with "))
        for call in session.execute.await_args_list
    )


def test_unbelegte_ki_felder_und_mehrdeutige_vertraege_werden_nicht_zugeordnet(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    doc = _doc(title="Mein eigener Titel", tags=["Privat"])
    monkeypatch.setattr(filing.queries, "get_document", AsyncMock(return_value=doc))
    session = AsyncMock()
    session.execute.side_effect = [
        _rows([]),
        SimpleNamespace(first=lambda: _extraction("proposed", verified=False)),
    ]
    result = _run_now(filing.suggest_filing(session, uuid4(), doc.id))
    assert result.title is None and result.tags == [] and result.link is None
    assert session.execute.await_count == 2
    session.reset_mock()
    session.execute.side_effect = [
        _rows([]),
        SimpleNamespace(first=lambda: _extraction("confirmed")),
        _rows([SimpleNamespace(id=uuid4(), name="A"), SimpleNamespace(id=uuid4(), name="B")]),
    ]
    result = _run_now(filing.suggest_filing(session, uuid4(), doc.id))
    assert result.link is None and result.title is None


def test_police_mit_normalisierter_nummer(monkeypatch: pytest.MonkeyPatch) -> None:
    doc, target = _doc(doc_type="policy"), uuid4()
    monkeypatch.setattr(filing.queries, "get_document", AsyncMock(return_value=doc))
    session = AsyncMock()
    session.execute.side_effect = [
        _rows([]),
        SimpleNamespace(
            first=lambda: _extraction("proposed", provider="Versicherer", number="AB-123/45")
        ),
        _rows([SimpleNamespace(id=target, label="Haftpflicht", insurer_name="Versicherer")]),
    ]
    result = _run_now(filing.suggest_filing(session, uuid4(), doc.id))
    assert result.link and result.link.entity_id == target and result.link.reason == "policy_number"
    assert session.execute.await_args.args[1]["number"] == "AB12345"


@pytest.mark.parametrize(
    "content, expected",
    [
        ("Beleg\nGesamtbetrag: 1.234,56 EUR", 123456),
        ("Invoice total € 22.50\nAmount due 22.50 EUR", 2250),
        ("Rechnungsbetrag EUR 12,00\r\nEndbetrag 12,00 €", 1200),
        ("Gesamtbetrag: 11,11 EUR\nZahlbetrag: 13,13 EUR", None),
        ("Zwischensumme 20,10 EUR", None),
        ("Gesamtbetrag: 20,10 USD", None),
        ("Gesamtbetrag 20,10", None),
        ("Gesamtbetrag 0,00 EUR", None),
        ("Endbetrag -20,10 EUR", None),
    ],
)
def test_invoice_total_stays_conservative(content: str, expected: int | None) -> None:
    assert filing.invoice_total_minor(content) == expected


def test_filing_suggests_only_matching_unique_bank_transaction_and_folder(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    doc, target, folder = _doc(doc_type="invoice"), uuid4(), uuid4()
    monkeypatch.setattr(filing.queries, "get_document", AsyncMock(return_value=doc))
    session = AsyncMock()
    matching = SimpleNamespace(
        id=target, booked_date=date(2026, 11, 21), payee_name="Stadtwerke Nord", payee_label="SEPA"
    )
    unrelated = SimpleNamespace(
        id=uuid4(),
        booked_date=date(2026, 11, 21),
        payee_name="Anderer Betrieb",
        payee_label="PayPal",
    )
    session.execute.side_effect = [
        _rows([SimpleNamespace(id=folder, name="Belege", reason="tag")]),
        _rows([SimpleNamespace(page_text="Stadtwerke Nord\nZahlbetrag: 42,50 EUR\nPayPal")]),
        _rows([matching, unrelated]),
    ]
    result = _run_now(filing.suggest_filing(session, uuid4(), doc.id))
    assert result.link and result.link.entity_id == target and result.link.reason == "invoice_match"
    assert result.collections[0].collection_id == folder
    assert session.execute.await_args.args[1]["amount"] == -4250
    assert session.execute.await_args.args[1]["from_date"] == date(2026, 11, 18)
    assert session.execute.await_args.args[1]["to_date"] == date(2027, 1, 4)

    session.execute.side_effect = [
        _rows([]),
        _rows([SimpleNamespace(page_text="Stadtwerke Nord\nZahlbetrag: 42,50 EUR")]),
        _rows([matching, SimpleNamespace(**{**vars(matching), "id": uuid4()})]),
    ]
    assert _run_now(filing.suggest_filing(session, uuid4(), doc.id)).link is None


def test_filing_locks_and_adds_selected_folders_atomically(monkeypatch: pytest.MonkeyPatch) -> None:
    doc, household, user = uuid4(), uuid4(), uuid4()
    folder_ids = sorted([uuid4(), uuid4()])
    session = AsyncMock()
    events: list[str] = []

    async def require(*args: Any, **kwargs: Any) -> Any:
        events.append(f"collection:{args[2]}")
        return SimpleNamespace(kind="manual")

    async def execute(*args: Any, **kwargs: Any) -> Any:
        statement = str(args[0])
        events.append("doc_lock" if "for update" in statement else "filed")
        return _rows(
            [_row(doc, filed_at=NOW if "update household_documents" in statement else None)]
        )

    async def membership(*args: Any, **kwargs: Any) -> None:
        events.append(f"member:{args[2]}")

    monkeypatch.setattr(service.collections, "require_collection", AsyncMock(side_effect=require))
    monkeypatch.setattr(service.collections, "set_membership", AsyncMock(side_effect=membership))
    session.execute.side_effect = execute
    payload = HouseholdDocumentReviewRequest.model_validate(
        {
            "document_ids": [doc],
            "state": "filed",
            "changes": {"expected_updated_at": NOW, "collection_ids": [folder_ids[1], *folder_ids]},
        }
    )
    result = _run_now(service.review_documents(session, household, user, payload))
    assert result.items[0].filed_at == NOW
    assert events == [
        f"collection:{folder_ids[0]}",
        f"collection:{folder_ids[1]}",
        "doc_lock",
        f"member:{folder_ids[0]}",
        f"member:{folder_ids[1]}",
        "filed",
    ]


@pytest.mark.parametrize("overrides", [{"status": "pending"}, {"filed_at": NOW}])
def test_kein_vorschlag_fuer_laufende_oder_abgelegte_dokumente(
    monkeypatch: pytest.MonkeyPatch, overrides: dict[str, Any]
) -> None:
    doc = _doc(**overrides)
    monkeypatch.setattr(filing.queries, "get_document", AsyncMock(return_value=doc))
    session = AsyncMock()
    result = _run_now(filing.suggest_filing(session, uuid4(), doc.id))
    assert result.title is None and result.tags == [] and result.link is None
    session.execute.assert_not_awaited()


def test_thumbnail_begrenzt_bild_und_pdf_ohne_originalqualitaet_zu_veraendern() -> None:
    source = io.BytesIO()
    Image.new("RGB", (1000, 1500), "white").save(source, format="JPEG")
    with Image.open(io.BytesIO(service._image_page(source.getvalue(), 384))) as thumbnail:
        assert max(thumbnail.size) <= 384
    with Image.open(io.BytesIO(service._image_page(source.getvalue()))) as original:
        assert max(original.size) == 1500

    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))
    import pymupdf as fitz
    from worker.health_documents.reading import render_image

    with fitz.open() as pdf:
        pdf.new_page(width=600, height=800)
        content = bytes(pdf.tobytes())
    with Image.open(io.BytesIO(render_image(content, 1, max_edge=384))) as thumbnail:
        assert max(thumbnail.size) <= 385  # Renderer rundet Pixelkanten auf.
    with Image.open(io.BytesIO(render_image(content, 1))) as original:
        assert max(original.size) > 384
