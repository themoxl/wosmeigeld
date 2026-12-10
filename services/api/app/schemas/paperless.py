"""Paperless-Anbindung - Einstellungen und geprueften Dokumente.

Nie enthalten: der Schluessel. Die Oberflaeche erfaehrt nur seine letzten
vier Zeichen."""

from __future__ import annotations

from datetime import date, datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from app.schemas.open_payments import OpenPaymentStatus, PaymentVerdict

PaperlessStatus = Literal["active", "auth_failed", "unreachable", "error"]
PaperlessCheckScope = Literal["all", "invoices"]
PaperlessCheckStatus = Literal["pending", "checked", "skipped", "failed"]


class PaperlessConnection(BaseModel):
    base_url: str
    # Adresse fuer den Browser; None = wie base_url.
    public_url: str | None
    token_hint: str | None
    status: PaperlessStatus
    status_message: str | None
    sync_enabled: bool
    check_scope: PaperlessCheckScope
    import_since: date
    write_tags: bool
    tag_open_name: str
    tag_paid_name: str
    last_sync_at: datetime | None
    last_success_at: datetime | None
    created_at: datetime
    documents_total: int
    documents_pending: int
    documents_failed: int


class PaperlessOverview(BaseModel):
    connection: PaperlessConnection | None
    # Nur der Owner richtet die Verbindung ein (es ist sein Paperless-Zugang).
    can_manage: bool


class PaperlessConnectionSave(BaseModel):
    """Anlegen oder aendern. token ist beim Anlegen Pflicht, beim Aendern
    optional (leer = der hinterlegte bleibt)."""

    model_config = ConfigDict(extra="forbid")

    base_url: str = Field(min_length=1, max_length=300)
    # Leer = der Browser nutzt dieselbe Adresse wie der Server.
    public_url: str | None = Field(default=None, max_length=300)
    token: str | None = Field(default=None, max_length=300)
    sync_enabled: bool = True
    check_scope: PaperlessCheckScope = "all"
    import_since: date | None = None
    write_tags: bool = True
    tag_open_name: str = Field(default="offen", min_length=1, max_length=60)
    tag_paid_name: str = Field(default="bezahlt", min_length=1, max_length=60)


class PaperlessTestRequest(BaseModel):
    """Verbindung pruefen, bevor gespeichert wird. Ohne token gilt der hinterlegte."""

    model_config = ConfigDict(extra="forbid")

    base_url: str = Field(min_length=1, max_length=300)
    token: str | None = Field(default=None, max_length=300)


class PaperlessTestResult(BaseModel):
    ok: bool
    document_count: int | None
    message: str


class PaperlessSyncRequested(BaseModel):
    queued: bool


class PaperlessDocumentItem(BaseModel):
    id: UUID
    paperless_id: int
    title: str
    correspondent: str | None
    document_type: str | None
    created_date: date | None
    added_at: datetime | None
    check_status: PaperlessCheckStatus
    verdict: PaymentVerdict | None
    verdict_reason: str | None
    check_message: str | None
    checked_at: datetime | None
    url: str | None
    open_payment_id: UUID | None
    open_payment_status: OpenPaymentStatus | None


class PaperlessDocumentList(BaseModel):
    items: list[PaperlessDocumentItem]
    total: int
