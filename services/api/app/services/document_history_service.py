"""Lesender Zugriff auf die durch DB-Trigger erzeugte Haushalts-DMS-Historie."""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.document_history import DocumentHistoryEvent, DocumentHistoryList
from app.services.household_document_queries import not_found


async def list_document_history(
    session: AsyncSession,
    household_id: UUID,
    document_id: UUID,
    *,
    limit: int = 50,
    offset: int = 0,
) -> DocumentHistoryList:
    params = {"household_id": str(household_id), "document_id": str(document_id)}
    existing = (
        await session.execute(
            text(
                "select 1 from household_documents "
                "where household_id = :household_id and id = :document_id"
            ),
            params,
        )
    ).scalar_one_or_none()
    if existing is None:
        # Auch geloeschte Dokumente bleiben im Archiv, sind ueber diese
        # dokumentbezogene API aber ebenso wenig sichtbar wie fremde Kennungen.
        raise not_found()
    where = (
        " from household_document_history "
        "where household_id = :household_id and document_id = :document_id"
    )
    total = (await session.execute(text("select count(*)" + where), params)).scalar_one()
    rows = (
        await session.execute(
            text(
                "select id, document_id, actor_user_id, event, facts, created_at"
                + where
                + " order by created_at desc, id desc limit :limit offset :offset"
            ),
            {**params, "limit": limit, "offset": offset},
        )
    ).all()
    return DocumentHistoryList(
        items=[DocumentHistoryEvent.model_validate(dict(row._mapping)) for row in rows],
        total=total,
        limit=limit,
        offset=offset,
    )
