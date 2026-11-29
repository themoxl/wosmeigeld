"""DMS-Dokumente als portables Archiv herunterladen (Editor/Owner)."""

from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from fastapi.responses import FileResponse
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.types import Receive, Scope, Send

from app.auth.dependencies import require_household_editor
from app.schemas.document_export import DocumentExportInfo
from app.services import document_export_service as service

router = APIRouter(prefix="/documents/export", tags=["documents"])
HouseholdEditorSession = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]


class TemporaryZipResponse(FileResponse):
    """Loescht das private Temp-Archiv auch bei abgebrochenem Download."""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            Path(self.path).unlink(missing_ok=True)


@router.get("/info", response_model=DocumentExportInfo)
async def export_info(
    ctx: HouseholdEditorSession,
    collection_id: UUID | None = None,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=service.MAX_DOCUMENTS)] = 100,
) -> DocumentExportInfo:
    db, household_id = ctx
    selection = await service.select_documents(
        db, household_id, collection_id=collection_id, offset=offset, limit=limit
    )
    return selection.info


@router.get("", response_class=FileResponse)
async def export_documents(
    ctx: HouseholdEditorSession,
    selection: Annotated[str, Query(pattern=r"^[0-9a-f]{64}$")],
    collection_id: UUID | None = None,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=service.MAX_DOCUMENTS)] = 100,
) -> FileResponse:
    db, household_id = ctx
    path = await service.create_archive(
        db,
        household_id,
        collection_id=collection_id,
        offset=offset,
        limit=limit,
        expected_selection=selection,
    )
    try:
        today = datetime.now(UTC).strftime("%Y-%m-%d")
        return TemporaryZipResponse(
            path,
            media_type="application/zip",
            filename=f"wosmeigeld-dms-{today}-{offset + 1}.zip",
            headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
        )
    except BaseException:
        path.unlink(missing_ok=True)
        raise
