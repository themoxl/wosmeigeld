"""Offene Zahlungen - was die Oberflaeche sieht und schicken darf.

Eine offene Zahlung ist etwas, das der Haushalt noch bezahlen muss oder das
abgebucht werden wird. Sie stammt aus Paperless (von der KI gelesen) oder ist
von Hand angelegt. "Bezahlt" wird sie durch eine bestaetigte Buchung, von Hand
oder - bei 'already_paid' - laut Dokument.

Faelligkeitsgruppen (due_state) rechnet der Server, damit Web und App sie
nicht unterschiedlich nachbauen:
  overdue      offen, Ueberweisung, Frist vorbei
  due_soon     offen, Ueberweisung, Frist in den naechsten 7 Tagen
  later        offen, Ueberweisung, Frist spaeter
  no_due_date  offen, Ueberweisung, keine Frist bekannt
  expected     offen, wird abgebucht (Lastschrift) - nichts zu tun, nur beobachten
  done         bezahlt oder erledigt
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.services.open_payment_fields import normalize_bic, normalize_iban

OpenPaymentKind = Literal["transfer", "direct_debit", "already_paid"]
OpenPaymentStatus = Literal["open", "paid", "dismissed"]
OpenPaymentSource = Literal["paperless", "manual"]
OpenPaymentPaidVia = Literal["transaction", "manual", "document"]
OpenPaymentDueState = Literal["overdue", "due_soon", "later", "no_due_date", "expected", "done"]
PaymentVerdict = Literal["transfer", "direct_debit", "already_paid", "reminder", "no_payment"]
MatchStatus = Literal["suggested", "confirmed"]
MatchSource = Literal["rule", "manual"]

# Bis zu so vielen Tagen vor der Frist gilt eine Zahlung als "bald faellig".
DUE_SOON_DAYS = 7


class PaperlessRef(BaseModel):
    """Das Paperless-Dokument hinter einer Zahlung (Verweis, keine Kopie)."""

    id: UUID
    paperless_id: int
    title: str
    correspondent: str | None
    document_type: str | None
    created_date: date | None
    added_at: datetime | None
    # Adresse des Dokuments in der Paperless-Oberflaeche; None ohne Verbindung.
    url: str | None


class OpenPaymentMatch(BaseModel):
    """Eine Buchung zu dieser Zahlung: vom Abgleich vorgeschlagen oder bestaetigt."""

    id: UUID
    transaction_id: UUID
    status: MatchStatus
    source: MatchSource
    score: float | None
    evidence: str | None
    booked_date: date
    amount_minor: int
    currency: str
    payee: str | None
    purpose: str | None
    account_name: str | None


class OpenPayment(BaseModel):
    id: UUID
    source: OpenPaymentSource
    kind: OpenPaymentKind
    status: OpenPaymentStatus
    due_state: OpenPaymentDueState
    # Tage bis zur Frist (negativ: ueberfaellig); None ohne Frist.
    days_until_due: int | None
    is_reminder: bool
    reminder_of_id: UUID | None
    title: str
    creditor_name: str | None
    creditor_iban: str | None
    creditor_bic: str | None
    amount_minor: int | None
    fee_minor: int | None
    currency: str
    invoice_number: str | None
    invoice_date: date | None
    due_date: date | None
    payment_reference: str | None
    # Woertliches Zitat aus dem Dokument je ausgelesenem Feld.
    evidence: dict[str, str]
    # Maschinenhinweise, z. B. "duplicate_of:<id>", "iban_invalid", "own_iban".
    warnings: list[str]
    reviewed_at: datetime | None
    review_note: str | None
    paid_on: date | None
    paid_via: OpenPaymentPaidVia | None
    dismissed_reason: str | None
    created_at: datetime
    updated_at: datetime
    paperless: PaperlessRef | None
    # Bestaetigte Buchung (bezahlt) oder der offene Vorschlag des Abgleichs.
    match: OpenPaymentMatch | None


class OpenPaymentSummary(BaseModel):
    open_count: int
    open_total_minor: int
    overdue_count: int
    overdue_total_minor: int
    due_soon_count: int
    due_soon_total_minor: int
    expected_count: int
    expected_total_minor: int
    # Offene Zahlungen ohne Haken "geprueft".
    unreviewed_count: int
    # Offene Zahlungen mit einem Buchungsvorschlag, der bestaetigt werden will.
    suggested_count: int
    # Offene Zahlungen ohne bekannten Betrag (fehlen in den Summen).
    without_amount_count: int


class PaperlessSyncState(BaseModel):
    """Kurzstand der Paperless-Anbindung fuer die Seite."""

    connected: bool
    status: Literal["active", "auth_failed", "unreachable", "error"] | None
    status_message: str | None
    sync_enabled: bool
    last_success_at: datetime | None
    pending_count: int
    failed_count: int
    # Warum Dokumente warten, falls die KI aus oder nicht erreichbar ist.
    ai_note: str | None


class OpenPaymentList(BaseModel):
    items: list[OpenPayment]
    summary: OpenPaymentSummary
    paperless: PaperlessSyncState
    can_edit: bool


class _PaymentFields(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @field_validator("creditor_iban", mode="before", check_fields=False)
    @classmethod
    def _iban(cls, value: object) -> str | None:
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        iban = normalize_iban(str(value))
        if iban is None:
            raise ValueError("Die IBAN ist ungültig (Prüfziffer oder Länge stimmt nicht).")
        return iban

    @field_validator("creditor_bic", mode="before", check_fields=False)
    @classmethod
    def _bic(cls, value: object) -> str | None:
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        bic = normalize_bic(str(value))
        if bic is None:
            raise ValueError("Die BIC ist ungültig (8 oder 11 Zeichen).")
        return bic

    @field_validator(
        "creditor_name", "invoice_number", "payment_reference", "review_note",
        mode="before", check_fields=False,
    )
    @classmethod
    def _blank_to_none(cls, value: object) -> object:
        if isinstance(value, str) and not value.strip():
            return None
        return value.strip() if isinstance(value, str) else value


class OpenPaymentCreate(_PaymentFields):
    title: str = Field(min_length=1, max_length=200)
    kind: OpenPaymentKind = "transfer"
    creditor_name: str | None = Field(default=None, max_length=200)
    creditor_iban: str | None = None
    creditor_bic: str | None = None
    amount_minor: int | None = Field(default=None, gt=0)
    currency: str = Field(default="EUR", pattern=r"^[A-Z]{3}$")
    invoice_number: str | None = Field(default=None, max_length=100)
    invoice_date: date | None = None
    due_date: date | None = None
    payment_reference: str | None = Field(default=None, max_length=300)
    review_note: str | None = Field(default=None, max_length=1000)


class OpenPaymentUpdate(_PaymentFields):
    """Nur gesetzte Felder werden geaendert; null loescht einen Wert."""

    title: str | None = Field(default=None, min_length=1, max_length=200)
    kind: OpenPaymentKind | None = None
    creditor_name: str | None = Field(default=None, max_length=200)
    creditor_iban: str | None = None
    creditor_bic: str | None = None
    amount_minor: int | None = Field(default=None, gt=0)
    fee_minor: int | None = Field(default=None, ge=0)
    currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    invoice_number: str | None = Field(default=None, max_length=100)
    invoice_date: date | None = None
    due_date: date | None = None
    payment_reference: str | None = Field(default=None, max_length=300)


class OpenPaymentReview(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reviewed: bool
    note: str | None = Field(default=None, max_length=1000)


class OpenPaymentPaid(BaseModel):
    """Als bezahlt markieren: mit einer Buchung (transaction_id) oder ohne
    (paid_on, Vorgabe heute) - etwa bar oder von einem Konto, das die App
    nicht kennt."""

    model_config = ConfigDict(extra="forbid")

    transaction_id: UUID | None = None
    paid_on: date | None = None


class OpenPaymentDismiss(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: str | None = Field(default=None, max_length=500)


class OpenPaymentCandidate(BaseModel):
    """Abbuchung zur Auswahl von Hand (bezahlt mit dieser Buchung)."""

    transaction_id: UUID
    booked_date: date
    amount_minor: int
    currency: str
    payee: str | None
    purpose: str | None
    account_name: str | None
    score: float
    evidence: str


class ReconcileResult(BaseModel):
    queued: bool
