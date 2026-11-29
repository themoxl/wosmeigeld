"""DMS-Historie: kleine read-only API unter explizitem Haushaltsscope."""

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.services.document_history_service import list_document_history
from tests.test_household_document_review_unit import _run_now


def test_history_only_reads_scoped_page_and_whitelisted_metadata() -> None:
    household, doc, actor = uuid4(), uuid4(), uuid4()
    db = AsyncMock()
    row = {
        "id": uuid4(),
        "document_id": doc,
        "actor_user_id": actor,
        "event": "document_updated",
        "facts": {
            "fields": ["title", "status"],
            "status_before": "processing",
            "status_after": "ready",
            "not_exposed": "sensitive unexpected key",
        },
        "created_at": datetime.now(UTC),
    }
    db.execute.side_effect = [
        SimpleNamespace(scalar_one_or_none=lambda: 1),
        SimpleNamespace(scalar_one=lambda: 42),
        SimpleNamespace(all=lambda: [SimpleNamespace(_mapping=row)]),
    ]
    result = _run_now(list_document_history(db, household, doc, limit=20, offset=20))
    assert result.total == 42 and result.offset == 20 and result.items[0].actor_user_id == actor
    assert result.items[0].facts.fields == ["title", "status"]
    assert "sensitive" not in result.model_dump_json()
    for call in db.execute.await_args_list:
        assert str(call.args[0]).startswith("select ")
        assert call.args[1]["household_id"] == str(household)
        assert call.args[1]["document_id"] == str(doc)
    assert "order by created_at desc, id desc" in str(db.execute.await_args.args[0])
    assert db.execute.await_args.args[1]["offset"] == 20


def test_missing_or_foreign_doc_does_not_read_history() -> None:
    db = AsyncMock()
    db.execute.return_value = SimpleNamespace(scalar_one_or_none=lambda: None)
    with pytest.raises(HTTPException) as error:
        _run_now(list_document_history(db, uuid4(), uuid4()))
    assert error.value.status_code == 404
    db.execute.assert_awaited_once()
