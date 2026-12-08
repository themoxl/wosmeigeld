"""DMS-Fristen ohne Datenbank: konservative OCR-Regeln und explizite Bestaetigung."""

from datetime import UTC, date, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.assistant.tools import deadlines
from app.assistant.tools.base import ToolContext
from app.schemas.document_reminder import (
    DocumentReminder,
    DocumentReminderConfirm,
    DocumentReminderList,
    DocumentReminderProposals,
    DocumentReminderUpdate,
)
from app.services import document_reminder_service as service
from tests.test_household_document_review_unit import _run_now

NOW = datetime(2026, 11, 29, 10, tzinfo=UTC)


def test_explicit_german_dates_across_pages() -> None:
    result = service.extract_proposals(
        [
            (1, "Rechnungsdatum 01.05.2026\nZahlbar bis: 12.06.2026\nZahlungsziel 12.06.2026"),
            (2, "Garantie gültig bis 4.1.2027\nGültig bis einschließlich 2027-01-08\n"),
            (3, "Kündigungsfrist bis\n  30.11.2026\nAntragsfrist bis: 15.01.2027"),
        ]
    )
    assert [(item.kind, item.due_on, item.source_page) for item in result.items] == [
        ("payment", date(2026, 6, 12), 1),
        ("warranty", date(2027, 1, 4), 2),
        ("validity", date(2027, 1, 8), 2),
        ("cancellation", date(2026, 11, 30), 3),
        ("submission", date(2027, 1, 15), 3),
    ]
    assert result.items[0].source_quote == "Zahlbar bis: 12.06.2026"
    assert len(result.items[0].key) == 64 and not result.truncated


@pytest.mark.parametrize(
    "content",
    [
        "Rechnungsdatum 01.02.2026. Auftragsdatum 03.02.2026",
        "Zahlbar innerhalb von 14 Tagen",
        "Kündigungsfrist 3 Monate",
        "Zahlungsziel 31.02.2026",
        "Garantie bis 3.1.26",
        "Frist bis 12/05/2026",
        "Nicht zahlbar bis 12.05.2026",
        "Zahlbar bis 12.05.1299",
    ],
)
def test_no_inferred_relative_or_invalid_dates(content: str) -> None:
    assert service.extract_proposals([(1, content)]).items == []


def test_bounded_proposal_scan_and_stable_key() -> None:
    pages = [(1, "\n".join(f"Zahlbar bis {day}.5.2026" for day in range(1, 30)))]
    result = service.extract_proposals(pages)
    assert result.truncated and len(result.items) == service.MAX_PROPOSALS
    assert service.extract_proposals(pages).items[0].key == result.items[0].key
    changed = service.extract_proposals([(1, "Zahlbar bis 2.5.2026")]).items[0]
    assert changed.key != result.items[0].key


def test_old_proposal_cannot_create_any_reminder(monkeypatch: pytest.MonkeyPatch) -> None:
    household, document = uuid4(), uuid4()
    first = AsyncMock(return_value=DocumentReminderProposals(items=[]))
    monkeypatch.setattr(service, "_current_proposals", first)
    db = AsyncMock()
    with pytest.raises(HTTPException) as failure:
        _run_now(
            service.confirm_reminder(
                db, household, DocumentReminderConfirm(document_id=document, proposal_key="a" * 64)
            )
        )
    assert failure.value.status_code == 409
    first.assert_awaited_once_with(db, household, document, lock=True)
    db.execute.assert_not_awaited()


def test_dismissed_and_manual_reminders_suppress_repeated_proposals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    household, document = uuid4(), uuid4()
    proposals = service.extract_proposals([(1, "Garantie bis 01.05.2027\nZahlbar bis 12.06.2026")])
    monkeypatch.setattr(service, "_current_proposals", AsyncMock(return_value=proposals))
    db = AsyncMock()
    db.execute.return_value = SimpleNamespace(
        all=lambda: [SimpleNamespace(kind="warranty", due_on=date(2027, 5, 1))]
    )
    result = _run_now(service.suggest_reminders(db, household, document))
    assert [item.kind for item in result.items] == ["payment"]
    assert db.execute.await_args.args[1] == {
        "household_id": str(household),
        "document_id": str(document),
    }


def test_confirmed_first_page_does_not_hide_later_proposals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proposals = service.extract_proposals(
        [(1, "\n".join(f"Zahlbar bis {day}.5.2026" for day in range(1, 30)))],
        limit=service.MAX_SCAN_PROPOSALS,
    )
    old = [SimpleNamespace(kind=item.kind, due_on=item.due_on) for item in proposals.items[:20]]
    monkeypatch.setattr(service, "_current_proposals", AsyncMock(return_value=proposals))
    db = AsyncMock()
    db.execute.return_value = SimpleNamespace(all=lambda: old)
    result = _run_now(service.suggest_reminders(db, uuid4(), uuid4()))
    assert len(result.items) == 9 and result.items[0].due_on == date(2026, 5, 21)


def test_confirmation_only_accepts_proposal_key_and_document() -> None:
    with pytest.raises(ValidationError):
        DocumentReminderConfirm.model_validate(
            {
                "document_id": uuid4(),
                "proposal_key": "a" * 64,
                "due_on": "2026-12-01",
            }
        )
    with pytest.raises(ValidationError):
        DocumentReminderUpdate.model_validate(
            {"status": "done", "expected_updated_at": "2026-12-01T12:00:00"}
        )


def test_thea_only_uses_confirmed_due_rows_with_no_ocr_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    household, document = uuid4(), uuid4()
    db = AsyncMock()
    today = date(2026, 11, 29)
    reminder = DocumentReminder(
        id=uuid4(),
        document_id=document,
        document_title="Rechnung",
        title="Zahlungsziel",
        kind="payment",
        status="open",
        due_on=date(2026, 11, 25),
        source="ocr",
        source_page=2,
        source_quote="Nicht an Thea senden",
        created_at=NOW,
        updated_at=NOW,
    )
    query = AsyncMock(
        return_value=DocumentReminderList(
            items=[reminder],
            total=2,
            overdue_count=1,
            upcoming_count=1,
            today=today,
            until=date(2026, 12, 15),
        )
    )
    monkeypatch.setattr(service, "list_reminders", query)
    rows: list[deadlines._Row] = []
    ctx = ToolContext(db, household, uuid4(), today)
    omitted = _run_now(deadlines._document_reminder_rows(ctx, date(2026, 12, 15), rows))
    assert len(rows) == 1 and rows[0].days_left == -4 and omitted == 1
    assert rows[0].certainty == "user_confirmed" and "Seite 2" in (rows[0].detail or "")
    assert "Nicht an Thea senden" not in str(rows[0].record())
    assert rows[0].link.path == f"/dokumente?document_id={document}"
    query.assert_awaited_once_with(
        db,
        household,
        today=today,
        status_filter="open",
        until=date(2026, 12, 15),
    )


@pytest.mark.parametrize("general_only", [True, False])
def test_general_only_hides_reminders_of_health_documents(general_only: bool) -> None:
    # Home Assistant und Thea: ausdruecklich ohne Gesundheitsbelege; die eigene
    # DMS-Ansicht zeigt, was die RLS freigibt.
    db = AsyncMock()
    db.execute.side_effect = [
        SimpleNamespace(one=lambda: SimpleNamespace(total=0, overdue_count=0, upcoming_count=0)),
        SimpleNamespace(all=lambda: []),
    ]
    _run_now(
        service.list_reminders(db, uuid4(), today=NOW.date(), general_only=general_only)
    )
    statements = [str(call.args[0]) for call in db.execute.await_args_list]
    assert len(statements) == 2
    assert all((service.GENERAL_ONLY in sql) is general_only for sql in statements)
