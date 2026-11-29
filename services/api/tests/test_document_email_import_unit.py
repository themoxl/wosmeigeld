from email.message import EmailMessage
from uuid import uuid4

import pymupdf as fitz
import pytest
from fastapi import HTTPException

from app.core.config import get_settings
from app.services import document_email_import_service as mail


def _pdf() -> bytes:
    with fitz.open() as document:
        document.new_page().insert_text((30, 50), "Rechnung Test")
        return bytes(document.tobytes())


def _message() -> EmailMessage:
    message = EmailMessage()
    message["From"] = "sender@example.invalid"
    message["To"] = "recipient@example.invalid"
    message["Subject"] = "Belege November"
    message["Date"] = "Sun, 29 Nov 2026 09:00:00 +0000"
    message.set_content("E-Mail-Text, wird nicht importiert")
    message.add_attachment(_pdf(), maintype="application", subtype="pdf", filename="../Beleg.pdf")
    message.add_attachment(b"no pdf", maintype="application", subtype="pdf", filename="falsch.pdf")
    message.add_attachment(
        b"other", maintype="text", subtype="plain", filename="inline.txt", disposition="inline"
    )
    return message


def test_saved_email_previews_only_supported_attachments_and_sanitizes_path() -> None:
    parsed = mail.parse_email(_message().as_bytes(), get_settings())
    preview = parsed.preview
    assert preview.subject == "Belege November"
    assert preview.message_date and preview.message_date.isoformat() == "2026-11-29"
    assert len(preview.attachments) == 2
    first, second = preview.attachments
    assert (
        first.supported and first.filename == "Beleg.pdf" and first.mime_type == "application/pdf"
    )
    assert not second.supported and second.error
    assert parsed.attachments[1].content == b""


def test_explicit_selection_checks_preview_hash_and_unsupported_items() -> None:
    parsed = mail.parse_email(_message().as_bytes(), get_settings())
    digest = parsed.preview.message_sha256
    assert len(mail.selected_attachments(parsed, digest, "0,0")) == 1
    for invalid in ("", "1", "0,9", "x"):
        with pytest.raises(HTTPException) as error:
            mail.selected_attachments(parsed, digest, invalid)
        assert error.value.status_code == 422
    with pytest.raises(HTTPException) as changed:
        mail.selected_attachments(parsed, str(uuid4()), "0")
    assert changed.value.status_code == 409


def test_invalid_email_and_size_limit_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(HTTPException) as invalid:
        mail.parse_email(b"not an email", get_settings())
    assert invalid.value.status_code == 422
    monkeypatch.setattr(mail, "MAX_EMAIL_BYTES", 10)
    with pytest.raises(HTTPException) as oversized:
        mail.parse_email(b"x" * 11, get_settings())
    assert oversized.value.status_code == 413


def test_attachment_count_is_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(mail, "MAX_ATTACHMENTS", 1)
    with pytest.raises(HTTPException) as error:
        mail.parse_email(_message().as_bytes(), get_settings())
    assert error.value.detail == "document_email_too_many_attachments"
