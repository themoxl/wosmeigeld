"""Read saved email attachments only; never fetch remote mail or HTML content."""

from __future__ import annotations

import hashlib
from collections.abc import Iterator
from dataclasses import dataclass
from email import policy
from email.errors import MessageError
from email.message import Message
from email.parser import BytesParser
from email.utils import parsedate_to_datetime

from fastapi import HTTPException

from app.core.config import Settings
from app.schemas.document_email_import import DocumentEmailPreview, EmailAttachmentPreview
from app.services.household_document_security import validate_household_document

MAX_EMAIL_BYTES = 45 * 1024 * 1024
MAX_ATTACHMENTS = 20
MAX_PARTS = 128
MAX_DEPTH = 12


@dataclass(frozen=True)
class EmailAttachment:
    preview: EmailAttachmentPreview
    content: bytes
    extension: str | None = None


@dataclass(frozen=True)
class ParsedEmail:
    preview: DocumentEmailPreview
    attachments: list[EmailAttachment]


def _bounded_parts(message: Message) -> Iterator[Message]:
    # Do not recursively process attached .eml files or remote references.
    stack: list[tuple[Message, int]] = [(message, 0)]
    count = 0
    while stack:
        part, depth = stack.pop()
        count += 1
        if count > MAX_PARTS or depth > MAX_DEPTH:
            raise HTTPException(422, "document_email_too_complex")
        if part.get_content_maintype() == "multipart":
            children = part.get_payload()
            if not isinstance(children, list):
                raise HTTPException(422, "document_email_invalid")
            stack.extend((child, depth + 1) for child in reversed(children))
        else:
            yield part


def _filename(raw: str | None, index: int) -> str:
    # Never trust a filename as a path (including Windows-style MIME names).
    clean = (raw or f"Anhang-{index + 1}").replace("\\", "/").rsplit("/", 1)[-1]
    return " ".join(clean.split())[:240] or f"Anhang-{index + 1}"


def parse_email(content: bytes, settings: Settings) -> ParsedEmail:
    if not content:
        raise HTTPException(422, "document_email_invalid")
    if len(content) > MAX_EMAIL_BYTES:
        raise HTTPException(413, "document_email_too_large")
    try:
        # typeshed's parser policy parameter is invariant, although the standard
        # library accepts EmailPolicy and returns its Message subclass.
        message = BytesParser(policy=policy.default).parsebytes(content)  # type: ignore[arg-type]
        # Prevent treating an arbitrary file as an email; no HTML execution or fetching.
        if not any(message.get(key) for key in ("From", "To", "Subject", "Date", "MIME-Version")):
            raise HTTPException(422, "document_email_invalid")
        subject = " ".join(str(message.get("Subject") or "").split())[:200] or None
        message_date = None
        if message.get("Date"):
            try:
                message_date = parsedate_to_datetime(str(message["Date"])).date()
            except (ValueError, TypeError, OverflowError):
                pass
        attachments: list[EmailAttachment] = []
        for part in _bounded_parts(message):
            filename = part.get_filename()
            disposition = part.get_content_disposition()
            if disposition != "attachment" and (not filename or disposition == "inline"):
                continue
            if len(attachments) >= MAX_ATTACHMENTS:
                raise HTTPException(422, "document_email_too_many_attachments")
            index = len(attachments)
            safe_name = _filename(filename, index)
            payload = part.get_payload(decode=True)
            body = payload if isinstance(payload, bytes) else b""
            extension = None
            try:
                validated = validate_household_document(body, safe_name, settings)
                extension = validated.extension
                preview = EmailAttachmentPreview(
                    index=index,
                    filename=validated.filename,
                    size_bytes=len(body),
                    mime_type=validated.mime_type,
                    supported=True,
                )
            except HTTPException as exc:
                preview = EmailAttachmentPreview(
                    index=index,
                    filename=safe_name,
                    size_bytes=len(body),
                    supported=False,
                    error=str(exc.detail),
                )
            attachments.append(
                EmailAttachment(preview, body if preview.supported else b"", extension)
            )
    except HTTPException:
        raise
    except (ValueError, TypeError, RecursionError, UnicodeError, MessageError) as exc:
        raise HTTPException(422, "document_email_invalid") from exc
    return ParsedEmail(
        DocumentEmailPreview(
            message_sha256=hashlib.sha256(content).hexdigest(),
            subject=subject,
            message_date=message_date,
            attachments=[item.preview for item in attachments],
        ),
        attachments,
    )


def selected_attachments(parsed: ParsedEmail, digest: str, indices: str) -> list[EmailAttachment]:
    # Confirm the exact previewed file and a bounded, explicitly chosen set.
    if digest != parsed.preview.message_sha256:
        raise HTTPException(409, "document_email_preview_changed")
    try:
        wanted = {int(value) for value in indices.split(",") if value.strip()}
    except ValueError as exc:
        raise HTTPException(422, "document_email_invalid_selection") from exc
    selected = [item for item in parsed.attachments if item.preview.index in wanted]
    if (
        not selected
        or len(selected) != len(wanted)
        or any(not item.preview.supported for item in selected)
    ):
        raise HTTPException(422, "document_email_invalid_selection")
    return selected
