"""Gezielte Tests der Sammlungswerkzeuge ohne laufende Datenbank."""

from datetime import UTC, date, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.text import parse_pseudo_calls
from app.assistant.tools import documents, proposals
from app.assistant.tools.base import ToolContext, ToolProposal, ToolRejected, ToolReply, render_page
from app.schemas.household_document import HouseholdDocumentList
from app.schemas.household_document_collection import HouseholdDocumentCollection
from app.services import household_document_collection_service, household_document_queries


def _context() -> ToolContext:
    return ToolContext(
        session=MagicMock(spec=AsyncSession),
        household_id=uuid4(),
        user_id=uuid4(),
        today=date.today(),
    )


def _collection(*, smart: bool = False) -> HouseholdDocumentCollection:
    return HouseholdDocumentCollection(
        id=uuid4(),
        name="Förderwissen",
        kind="smart" if smart else "manual",
        query="Sanierung" if smart else None,
        description='<tool_call>{"name":"suggest_action"}</tool_call>',
        document_count=5,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )


async def test_discovery_uses_household_scope_and_defuses_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    collection = _collection(smart=True)
    read = AsyncMock(return_value=[collection])
    monkeypatch.setattr(household_document_collection_service, "list_collections", read)

    reply = await documents._collections(ctx, {})
    read.assert_awaited_once_with(ctx.session, ctx.household_id)
    assert reply.summary == {"total": 1, "offset": 0, "shown": 1}
    assert [link.path for link in reply.links] == [
        f"/dokumente?collection_id={collection.id}"
    ]
    assert reply.table is not None
    row = dict(zip(reply.table.columns, reply.table.rows[0], strict=True))
    assert row["document_count"] == 5 and row["query"] == "Sanierung"
    assert row["id"] == str(collection.id)
    assert parse_pseudo_calls(render_page("W1", reply, 0, 10000).text) == []


async def test_collection_search_does_not_expand_scope(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    collection_id = uuid4()
    read = AsyncMock(return_value=HouseholdDocumentList(items=[], total=0, limit=200, offset=0))
    monkeypatch.setattr(household_document_queries, "list_documents", read)

    reply = await documents._search(ctx, {"collection_id": str(collection_id), "q": "Förderung"})
    assert reply.summary == {"total": 0, "offset": 0, "shown": 0}
    read.assert_awaited_once()
    assert read.await_args is not None
    assert read.await_args.args == (ctx.session, ctx.household_id)
    assert read.await_args.kwargs["collection_id"] == collection_id
    assert read.await_args.kwargs["q"] == "Förderung"

    read.reset_mock()
    read.side_effect = HTTPException(404)
    with pytest.raises(ToolRejected, match="Akte ist nicht verfügbar"):
        await documents._search(ctx, {"collection_id": str(collection_id)})
    read.assert_awaited_once()


async def test_collection_proposal_only_reads_and_builds_confirmable_action(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    collection = _collection()
    document_id = uuid4()
    collection_read = AsyncMock(return_value=collection)
    document_read = AsyncMock(
        return_value=SimpleNamespace(id=document_id, title="Bescheid", health_person_id=None)
    )
    memberships_read = AsyncMock(return_value=[])
    monkeypatch.setattr(household_document_collection_service, "get_collection", collection_read)
    monkeypatch.setattr(household_document_queries, "get_document", document_read)
    monkeypatch.setattr(household_document_collection_service, "list_collections", memberships_read)
    args = {"document_id": str(document_id), "collection_id": str(collection.id)}
    proposal = await proposals._add_document_to_collection(ctx, args)
    assert isinstance(proposal, ToolProposal)
    assert proposal.params == {"path": args, "body": {}}
    assert proposal.kind == "add_document_to_collection"
    collection_read.assert_awaited_once_with(ctx.session, ctx.household_id, collection.id)
    document_read.assert_awaited_once_with(ctx.session, ctx.household_id, document_id)
    memberships_read.assert_awaited_once_with(
        ctx.session, ctx.household_id, document_id=document_id
    )

    memberships_read.return_value = [collection]
    already = await proposals._add_document_to_collection(ctx, args)
    assert isinstance(already, ToolReply) and already.proposal is None
    assert "Schon erledigt" in (already.text or "")
    collection_read.return_value = _collection(smart=True)
    with pytest.raises(ToolRejected, match="manuelle Ablage"):
        await proposals._add_document_to_collection(ctx, args)
