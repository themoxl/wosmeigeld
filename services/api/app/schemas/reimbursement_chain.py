"""API-Vertrag der Erstattungskette (docs/THEA.md, Abschnitt 4.4).

Rechnung <-> Bescheid <-> Bankeingang je Fall, deterministisch aus den
gespeicherten Daten (app/services/reimbursement_chain_service.py). Betraege
in Minor Units wie ueberall in der API.
"""

from datetime import date
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from app.schemas.reimbursements import (
    DecisionStatus,
    OverallStatus,
    PaymentStatus,
    ReimbursementStatus,
    SubmissionStatus,
)

# Einordnung einer Rechnungsposition, nur aus vorhandenen Daten:
#   full           genehmigt >= berechnet
#   reduced        genehmigt zwischen 0 und berechnet (gekuerzt)
#   rejected       Bescheid ueber 0 (abgelehnt)
#   open           eingereicht, noch kein Bescheid
#   not_submitted  noch nicht (oder bewusst nicht) eingereicht, kein Bescheid
ChainOutcome = Literal["full", "reduced", "rejected", "open", "not_submitted"]

# Woher das Einreichungsdatum stammt - in dieser Rangfolge:
#   submission_receipt  bestaetigter Einreichungsbeleg am Fall
#   status_change       letzte Aenderung des Einreichungsstatus (Fallprotokoll)
#   case_created        Anlage des Falls (Status stand seitdem unveraendert)
SubmissionBasis = Literal["submission_receipt", "status_change", "case_created"]


class ChainEvidence(BaseModel):
    """Fundstelle eines Werts im Original.

    Dieselbe Form wie ein Eintrag in `document_extractions.field_evidence[*]
    .locations` (FieldLocation in EvidencePageViewer.tsx): Seite, Box
    normalisiert auf 0..1 (x0, y0, x1, y1), Lesemethode. `rotation` stammt
    aus `field_evidence._pages`; `approximate` ist wahr bei der Bildlesung
    (method vision*) - dort zeigt die Oberflaeche "ungefaehre Fundstelle"."""

    document_id: UUID
    field: str
    page_number: int
    box: tuple[float, float, float, float]
    method: str | None = None
    rotation: int = 0
    approximate: bool = False


class ChainInvoice(BaseModel):
    """Rechnungsseite einer Position."""

    document_id: UUID | None
    item_index: int | None
    label: str
    provider_name: str
    invoice_number: str | None
    invoice_date: date
    billed_minor: int
    evidence: ChainEvidence | None = None


class ChainDecision(BaseModel):
    """Bescheidseite: eine Entscheidung eines Kostentraegers.

    `source = 'document'`: aus einer uebernommenen Leistungsabrechnung
    (reimbursement_submissions). `source = 'manual'`: am Fall eingetragene
    Entscheidung ohne Bescheiddokument - dann ohne Kostentraeger und ohne
    Fundstelle. Einen Kuerzungsgrund als Code speichert die App nicht; die
    Gruende in den Daten sind Selbstbehalt (`deductible_minor`) und nicht
    erstattungsfaehig (`noncovered_minor`)."""

    source: Literal["document", "manual"]
    submission_id: UUID | None = None
    payer_id: UUID | None = None
    payer_name: str | None = None
    payer_type: str | None = None
    reference: str | None = None
    statement_date: date | None = None
    recorded_on: date | None = None
    status: str
    approved_minor: int
    deductible_minor: int
    noncovered_minor: int
    document_id: UUID | None = None
    item_index: int | None = None
    evidence: ChainEvidence | None = None


class ChainLine(BaseModel):
    """Eine Rechnungsposition mit ihren Bescheiden.

    `approved_minor`, `difference_minor` und `unexplained_minor` sind null,
    solange kein Bescheid vorliegt."""

    invoice: ChainInvoice
    decisions: list[ChainDecision] = Field(default_factory=list)
    approved_minor: int | None
    difference_minor: int | None
    deductible_minor: int
    noncovered_minor: int
    unexplained_minor: int | None
    outcome: ChainOutcome


class ChainBankEntry(BaseModel):
    """Eine dem Fall zugeordnete Bankbuchung (Fallebene, keine Aufteilung)."""

    allocation_id: UUID
    allocation_type: Literal["provider_payment", "reimbursement"]
    transaction_id: UUID
    booked_date: date
    amount_minor: int
    transaction_amount_minor: int
    payee_label: str | None
    submission_id: UUID | None = None


class ChainTotals(BaseModel):
    """Summen des Falls.

    billed      berechnet (Rechnungsbetrag)
    submitted   eingereicht (Rechnungsbetrag, sobald eingereicht)
    approved    genehmigt laut Bescheiden; ohne Bescheid 0
    expected    erwartet laut Fall (= genehmigt, sobald Bescheide da sind)
    received    eingegangen (wie GET /cases: zugeordnete Gutschriften bzw.
                von Hand eingetragen)
    outstanding offen = (genehmigt, ohne Bescheid erwartet) - eingegangen,
                nie negativ; mehr eingegangen steht in excess_received
    unexplained Differenz berechnet - genehmigt ohne Grund in den Daten"""

    billed_minor: int
    submitted_minor: int
    approved_minor: int
    expected_minor: int
    received_minor: int
    outstanding_minor: int
    excess_received_minor: int
    unexplained_minor: int
    deductible_minor: int
    noncovered_minor: int
    bank_received_minor: int
    received_without_booking_minor: int
    unverified_received_minor: int
    paid_to_provider_minor: int


class ReimbursementChain(BaseModel):
    """Die Kette eines Falls. `notes` traegt feste Befundcodes:

    received_exceeds_approved        mehr eingegangen als genehmigt/erwartet
    received_without_booking         eingegangen ohne zugeordnete Buchung
    cash_verification_required       Altwert aus einem PDF ohne Banknachweis
    expected_differs_from_decisions  Erwartung am Fall weicht von den
                                     Bescheiden ab
    decision_overdue                 wartet laenger als waiting_threshold_days
                                     auf einen Bescheid"""

    case_id: UUID
    person_id: UUID
    person_name: str
    provider_name: str
    currency: str
    overall_status: OverallStatus
    payment_status: PaymentStatus
    submission_status: SubmissionStatus
    decision_status: DecisionStatus
    reimbursement_status: ReimbursementStatus
    submitted_on: date | None = None
    submitted_on_basis: SubmissionBasis | None = None
    waiting_days: int | None = None
    waiting_threshold_days: int
    lines: list[ChainLine]
    bank: list[ChainBankEntry]
    totals: ChainTotals
    notes: list[str] = Field(default_factory=list)
