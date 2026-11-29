"""Import attachments of an explicitly selected, saved .eml into household DMS."""

from __future__ import annotations

import asyncio
import hashlib
import logging
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, UploadFile
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_current_user, require_household_editor
from app.auth.jwt import AuthenticatedUser
from app.core.config import get_settings
from app.schemas.document_email_import import (
    DocumentEmailImportResult,
    DocumentEmailPreview,
    EmailAttachmentResult,
)
from app.schemas.household_document import HouseholdDocumentUpdate
from app.services import document_email_import_service as mail
from app.services import household_document_collection_service as collections
from app.services import household_document_dispatch as dispatch
from app.services import household_document_queries as queries
from app.services import household_document_service as documents
from app.services.household_document_storage import storage_key_for

router = APIRouter(prefix="/documents/email-import", tags=["documents"])
Editor = Annotated[tuple[AsyncSession, UUID], Depends(require_household_editor)]
CurrentUser = Annotated[AuthenticatedUser, Depends(get_current_user)]
logger = logging.getLogger(__name__)


async def _read_email(upload: UploadFile) -> bytes:
    total = 0
    chunks = []
    while chunk := await upload.read(min(1024 * 1024, mail.MAX_EMAIL_BYTES + 1 - total)):
        total += len(chunk)
        if total > mail.MAX_EMAIL_BYTES:
            raise HTTPException(413, "document_email_too_large")
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("/preview", response_model=DocumentEmailPreview)
async def preview_email(
    session_ctx: Editor, file: Annotated[UploadFile, File()]
) -> DocumentEmailPreview:
    # Editor permission is required even for preview; no database or storage write here.
    del session_ctx
    raw = await _read_email(file)
    parsed = await asyncio.to_thread(mail.parse_email, raw, get_settings())
    return parsed.preview


@router.post("/import", response_model=DocumentEmailImportResult)
async def import_email(
    session_ctx: Editor,
    user: CurrentUser,
    background: BackgroundTasks,
    file: Annotated[UploadFile, File()],
    message_sha256: Annotated[str, Form(min_length=64, max_length=64)],
    attachment_indices: Annotated[str, Form(min_length=1, max_length=160)],
    collection_id: Annotated[UUID | None, Form()] = None,
) -> DocumentEmailImportResult:
    db, household_id = session_ctx
    raw = await _read_email(file)
    parsed = await asyncio.to_thread(mail.parse_email, raw, get_settings())
    selected = mail.selected_attachments(parsed, message_sha256, attachment_indices)

    if collection_id:
        collection = await collections.require_collection(
            db, household_id, collection_id, lock=True
        )
        if collection.kind != "manual":
            raise HTTPException(422, "household_document_collection_smart_membership")

    # Serialise repeated EML imports for the same selected contents in this household.
    # Existing general uploads retain their deliberate duplicate-detection behaviour.
    hashes = sorted({hashlib.sha256(item.content).hexdigest() for item in selected})
    for sha in hashes:
        await db.execute(
            text("select pg_advisory_xact_lock(hashtextextended(:key, 0))"),
            {"key": f"document-email-import:{household_id}:{sha}"},
        )

    results = []
    for item in selected:
        filename, index = item.preview.filename, item.preview.index
        stored_key = None
        created_id = None
        outcome: Literal["duplicate", "imported"]
        try:
            async with db.begin_nested():
                duplicates = await queries.duplicates_of(
                    db, household_id, hashlib.sha256(item.content).hexdigest()
                )
                if duplicates:
                    existing = min(duplicates, key=lambda doc: (doc.created_at, str(doc.id)))
                    document_id = existing.id
                    outcome = "duplicate"
                else:
                    result = await documents.upload_document(
                        db, household_id, user.id, filename=filename, content=item.content
                    )
                    document_id = result.document.id
                    created_id = document_id
                    assert item.extension is not None  # validated preview
                    stored_key = storage_key_for(household_id, document_id, item.extension)
                    notes = ["Aus gespeicherter E-Mail importiert."]
                    if parsed.preview.subject:
                        notes.append(f"Betreff: {parsed.preview.subject}")
                    if parsed.preview.message_date:
                        notes.append(f"E-Mail-Datum: {parsed.preview.message_date.isoformat()}")
                    await documents.update_document(
                        db,
                        household_id,
                        document_id,
                        HouseholdDocumentUpdate(tags=["E-Mail"], notes="\n".join(notes)),
                    )
                    outcome = "imported"
                if collection_id:
                    await collections.set_membership(
                        db, household_id, collection_id, document_id, member=True
                    )
            if created_id is not None:
                background.add_task(dispatch.enqueue_processing, created_id)
            results.append(
                EmailAttachmentResult(
                    index=index,
                    filename=filename,
                    status=outcome,
                    document_id=document_id,
                )
            )
        except Exception as exc:
            # Separate savepoint per attachment: earlier imports remain valid, a failed
            # attached file never becomes an untracked second copy.
            if stored_key is not None:
                await dispatch.remove_stored_file(stored_key)
            if not isinstance(exc, HTTPException):
                logger.warning("E-Mail-Anhang konnte nicht importiert werden")
            results.append(
                EmailAttachmentResult(
                    index=index,
                    filename=filename,
                    status="failed",
                    error=str(exc.detail)
                    if isinstance(exc, HTTPException)
                    else "document_email_import_failed",
                )
            )
    return DocumentEmailImportResult(attachments=results)
