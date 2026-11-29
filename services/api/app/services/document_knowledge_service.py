"""Wissensnotizen und eingefuegte Webseite-Inhalte als unveraenderte Text-PDFs.

Kein Browser, kein Webabruf und kein HTML-Renderer: auch ein vermeintliches
Script oder ein Link ist hier nur sichtbarer Text. Das PDF durchlaeuft die
ueblichen DMS-Pruefungen sowie die normale Texterkennung und Suche.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import unicodedata
from collections.abc import Iterator
from datetime import UTC, date, datetime
from typing import Any
from uuid import UUID

import pymupdf
from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.schemas.document_knowledge import KnowledgeDocumentCreate, KnowledgeDocumentResult
from app.schemas.household_document import HouseholdDocumentUpdate
from app.services import household_document_collection_service as collections
from app.services import household_document_queries as queries
from app.services import household_document_service as documents
from app.services.household_document_storage import HouseholdDocumentStorage, storage_key_for

logger = logging.getLogger(__name__)

# PyMuPDF liefert keine vollstaendig annotierte Factory- und Font-API.
PDF: Any = pymupdf

MAX_KNOWLEDGE_PAGES = 64
_PAGE_WIDTH = 595
_PAGE_HEIGHT = 842
_MARGIN = 48
_FONT_SIZE = 11
_LINE_HEIGHT = 16
_LINES_PER_PAGE = int((_PAGE_HEIGHT - 2 * _MARGIN - _FONT_SIZE) / _LINE_HEIGHT)


def _wrapped_lines(value: str, font: pymupdf.Font) -> Iterator[str]:
    """Bricht auch ueberlange Woerter/URLs um, ohne Zeichen abzuschneiden."""
    width = _PAGE_WIDTH - 2 * _MARGIN
    for paragraph in value.split("\n"):
        # Tabulatoren werden im druckbaren Abbild als vier Leerzeichen lesbar.
        paragraph = paragraph.expandtabs(4)
        if not paragraph:
            yield ""
            continue
        char_widths = font.char_lengths(paragraph, fontsize=_FONT_SIZE)  # type: ignore[no-untyped-call]
        start = 0
        while start < len(paragraph):
            end = start
            used = 0.0
            break_at = start
            while end < len(paragraph) and used + char_widths[end] <= width:
                used += char_widths[end]
                end += 1
                if paragraph[end - 1].isspace():
                    break_at = end
            if end == start:
                end += 1
            if end < len(paragraph) and break_at > start:
                end = break_at
            yield paragraph[start:end]
            start = end


def _metadata_lines(payload: KnowledgeDocumentCreate, captured_on: date) -> str:
    lines = [
        "Gespeicherte Webquelle (eingefuegter Text)" if payload.source_url else "Wissensnotiz",
        f"Erfasst am: {captured_on.isoformat()}",
    ]
    if payload.source_date is not None:
        lines.append(f"Quellenstand: {payload.source_date.isoformat()}")
    if payload.source_url is not None:
        lines.append(f"Quelle: {payload.source_url}")
    return "\n".join(lines)


def render_knowledge_pdf(
    payload: KnowledgeDocumentCreate, captured_on: date, *, max_pages: int
) -> bytes:
    """Erzeugt ein deterministisches, seitenweise durchsuchbares Text-PDF.

    Die eingebaute Unicode-Schrift wird eingebettet und auf benutzte Zeichen
    reduziert. Statt fehlende Glyphen still zu ersetzen, wird die Erfassung
    mit einer verstaendlichen Meldung abgelehnt. Das gilt auch fuer Zeichen
    ausserhalb der BMP, deren Textabbild PyMuPDF nicht durchgehend erhaelt.
    """
    value = f"{payload.title}\n\n{_metadata_lines(payload, captured_on)}\n\n{payload.text}"
    font = PDF.Font("cjk")
    if any(
        character not in ("\n", "\t")
        and (
            ord(character) > 0xFFFF
            or unicodedata.category(character) in {"Cc", "Cf", "Cs"}
            or not font.has_glyph(ord(character), fallback=False)
        )
        for character in set(value)
    ):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "knowledge_document_unsupported_characters"
        )
    page_limit = min(max_pages, MAX_KNOWLEDGE_PAGES)
    with PDF.open() as pdf:
        page = None
        for index, line in enumerate(_wrapped_lines(value, font)):
            if index % _LINES_PER_PAGE == 0:
                if len(pdf) >= page_limit:
                    raise HTTPException(
                        status.HTTP_422_UNPROCESSABLE_ENTITY, "knowledge_document_page_limit"
                    )
                page = pdf.new_page(width=_PAGE_WIDTH, height=_PAGE_HEIGHT)
                page.insert_font(fontname="Knowledge", fontbuffer=font.buffer)
            assert page is not None
            if line:
                page.insert_text(
                    (_MARGIN, _MARGIN + _FONT_SIZE + (index % _LINES_PER_PAGE) * _LINE_HEIGHT),
                    line,
                    fontsize=_FONT_SIZE,
                    fontname="Knowledge",
                )
        pdf.subset_fonts()
        # Kein zufaelliger PDF-ID-Zusatz oder Erstellungszeitpunkt: ein erneut
        # gesendeter gleichlautender Snapshot desselben Tages bleibt eindeutig.
        return bytes(pdf.tobytes(garbage=4, deflate=True, no_new_id=True))


async def capture_knowledge_document(
    session: AsyncSession, household_id: UUID, user_id: UUID, payload: KnowledgeDocumentCreate
) -> KnowledgeDocumentResult:
    settings = get_settings()
    captured_on = datetime.now(UTC).date()
    content = await asyncio.to_thread(
        render_knowledge_pdf, payload, captured_on, max_pages=settings.household_document_max_pages
    )

    if payload.collection_id is not None:
        # Wie die uebrigen DMS-Zuordnungen zuerst die Akte sperren. Eine
        # fremde/geloeschte Akte oder intelligente Suchakte darf keine neue
        # Datei zuruecklassen.
        collection = await collections.require_collection(
            session, household_id, payload.collection_id, lock=True
        )
        if collection.kind != "manual":
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "household_document_collection_smart_membership",
            )

    digest = hashlib.sha256(content).hexdigest()
    # Gleichzeitige Erfassungen derselben Quelle desselben Haushalts
    # serialisieren, auch wenn die erste Dokumentzeile erst im Commit sichtbar
    # wird. Die Sperre lebt ausschliesslich in dieser Transaktion.
    await session.execute(
        text("select pg_advisory_xact_lock(hashtextextended(:key, 0))"),
        {"key": f"knowledge:{household_id}:{digest}"},
    )
    duplicates = await queries.duplicates_of(session, household_id, digest)
    if duplicates:
        existing_id = duplicates[0].id
        if payload.collection_id is not None:
            await collections.set_membership(
                session, household_id, payload.collection_id, existing_id, member=True
            )
        # Eine vorhandene Datei weder neu ablegen noch deren Tags/Titel aendern.
        return KnowledgeDocumentResult(
            document=await queries.get_document_detail(session, household_id, existing_id),
            reused=True,
        )

    document_id: UUID | None = None
    try:
        async with session.begin_nested():
            upload = await documents.upload_document(
                session,
                household_id,
                user_id,
                filename="Wissensquelle.pdf" if payload.source_url else "Wissensnotiz.pdf",
                content=content,
                title=payload.title,
                doc_type="other",
            )
            document_id = upload.document.id
            document = await documents.update_document(
                session,
                household_id,
                document_id,
                HouseholdDocumentUpdate(
                    document_date=payload.source_date or captured_on,
                    notes=_metadata_lines(payload, captured_on),
                    tags=["Wissensquelle" if payload.source_url else "Wissensnotiz"],
                ),
            )
            if payload.collection_id is not None:
                await collections.set_membership(
                    session, household_id, payload.collection_id, document_id, member=True
                )
    except Exception:
        if document_id is not None:
            try:
                await HouseholdDocumentStorage(settings).delete(
                    storage_key_for(household_id, document_id, ".pdf")
                )
            except Exception:
                logger.exception("Datei einer nicht abgeschlossenen Wissenserfassung bleibt liegen")
        raise
    return KnowledgeDocumentResult(document=document)
