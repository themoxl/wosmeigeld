"""Eingangspruefung fuer Haushaltsdokumente.

Dieselben Regeln wie fuer Gesundheitsbelege (app/services/health_document_security.py):
Dateiname und Content-Type des Clients zaehlen nicht, entscheidend sind Magic
Bytes, Struktur und Groesse. Erlaubt sind PDF, JPEG und PNG. Die Pruefung auf
aktive PDF-Inhalte und die Bereinigung des Dateinamens werden von dort
uebernommen; eigene Fehlercodes (`household_document_*`) und eigene Grenzen
(HOUSEHOLD_DOCUMENT_MAX_BYTES/_MAX_PAGES) halten die beiden Wege getrennt.
Dokumentinhalte landen weder im Log noch in Fehlermeldungen.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from io import BytesIO
from typing import NoReturn

from fastapi import HTTPException, status
from PIL import Image, UnidentifiedImageError
from pypdf import PdfReader
from pypdf.errors import PdfReadError

from app.core.config import Settings
from app.services.health_document_security import _active_content_reason, sanitize_filename

logger = logging.getLogger(__name__)

_MAX_IMAGE_PIXELS = 80_000_000

PDF_MIME = "application/pdf"
_IMAGE_SIGNATURES = (
    (b"\xff\xd8\xff", "image/jpeg", ".jpg"),
    (b"\x89PNG\r\n\x1a\n", "image/png", ".png"),
)


@dataclass(frozen=True)
class ValidatedHouseholdDocument:
    filename: str
    mime_type: str
    extension: str
    page_count: int


def _reject(detail: str, http_status: int = status.HTTP_422_UNPROCESSABLE_ENTITY) -> NoReturn:
    raise HTTPException(status_code=http_status, detail=detail)


def validate_household_document(
    content: bytes, filename: str | None, settings: Settings
) -> ValidatedHouseholdDocument:
    size = len(content)
    if size == 0:
        _reject("household_document_empty")
    if size > settings.household_document_max_bytes:
        _reject("household_document_too_large", status.HTTP_413_REQUEST_ENTITY_TOO_LARGE)

    if content.startswith(b"%PDF-"):
        try:
            reader = PdfReader(BytesIO(content), strict=True)
            if reader.is_encrypted:
                _reject("household_document_encrypted")
            page_count = len(reader.pages)
            if page_count < 1 or page_count > settings.household_document_max_pages:
                _reject("household_document_page_limit")
            active_reason = _active_content_reason(reader)
            if active_reason is not None:
                logger.info("Haushaltsdokument abgelehnt: aktiver PDF-Inhalt (%s)", active_reason)
                _reject("household_document_active_content")
        except HTTPException:
            raise
        except (PdfReadError, ValueError, TypeError, OSError) as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="household_document_invalid_pdf",
            ) from exc
        return ValidatedHouseholdDocument(
            filename=sanitize_filename(filename, ".pdf"),
            mime_type=PDF_MIME,
            extension=".pdf",
            page_count=page_count,
        )

    image_type = next((item for item in _IMAGE_SIGNATURES if content.startswith(item[0])), None)
    if image_type is None:
        _reject("household_document_unsupported_type")
    _, mime_type, extension = image_type
    try:
        with Image.open(BytesIO(content)) as image:
            width, height = image.size
            if width <= 0 or height <= 0 or width * height > _MAX_IMAGE_PIXELS:
                _reject("household_document_image_limit")
            image.verify()
    except HTTPException:
        raise
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="household_document_invalid_image",
        ) from exc
    return ValidatedHouseholdDocument(
        filename=sanitize_filename(filename, extension),
        mime_type=mime_type,
        extension=extension,
        page_count=1,
    )
