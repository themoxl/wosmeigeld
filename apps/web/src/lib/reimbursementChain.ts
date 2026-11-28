import { apiFetch } from "./api";

/**
 * Erstattungskette eines Falls: Rechnung <-> Bescheid(e) <-> Bankeingang
 * (docs/THEA.md, Abschnitt 4.4; Schema
 * services/api/app/schemas/reimbursement_chain.py).
 *
 * Die Typen stehen bewusst von Hand hier und nicht in den generierten
 * Vertraegen: packages/contracts wird fuer diesen Endpunkt (noch) nicht neu
 * erzeugt. Eigene Datei statt reimbursementsApi.ts, damit Tests, die das
 * gesamte Erstattungsmodul ersetzen, die Kette nicht mitverlieren.
 *
 * Gerechnet wird ausschliesslich am Server. Die Oberflaeche zeigt Betraege,
 * Einordnung und Befunde so, wie sie kommen - sie rechnet nichts nach.
 * Betraege in Minor Units.
 */

/** Einordnung einer Rechnungsposition. */
export type ChainOutcome = "full" | "reduced" | "rejected" | "open" | "not_submitted";

/** Woher das Einreichungsdatum stammt - in dieser Rangfolge. */
export type ChainSubmissionBasis = "submission_receipt" | "status_change" | "case_created";

/** Feste Befundcodes der Kette. Unbekannte Codes kommen als `string` durch. */
export type ChainNoteCode =
  | "received_exceeds_approved"
  | "received_without_booking"
  | "cash_verification_required"
  | "expected_differs_from_decisions"
  | "decision_overdue";

/**
 * Fundstelle eines Werts im Original. Dieselbe Form wie ein Eintrag in
 * `field_evidence[*].locations` (FieldLocation in EvidencePageViewer.tsx):
 * Seite, Box normalisiert auf 0..1 (x0, y0, x1, y1), Lesemethode.
 * `approximate` ist wahr bei der Bildlesung (method `vision*`).
 */
export interface ChainEvidence {
  document_id: string;
  field: string;
  page_number: number;
  box: [number, number, number, number];
  method: string | null;
  rotation: number;
  approximate: boolean;
}

export interface ChainInvoice {
  document_id: string | null;
  item_index: number | null;
  label: string;
  provider_name: string;
  invoice_number: string | null;
  invoice_date: string;
  billed_minor: number;
  evidence: ChainEvidence | null;
}

export interface ChainDecision {
  source: "document" | "manual";
  submission_id: string | null;
  payer_id: string | null;
  payer_name: string | null;
  payer_type: string | null;
  reference: string | null;
  statement_date: string | null;
  recorded_on: string | null;
  status: string;
  approved_minor: number;
  deductible_minor: number;
  noncovered_minor: number;
  document_id: string | null;
  item_index: number | null;
  evidence: ChainEvidence | null;
}

export interface ChainLine {
  invoice: ChainInvoice;
  decisions: ChainDecision[];
  /** null, solange kein Bescheid vorliegt. */
  approved_minor: number | null;
  difference_minor: number | null;
  deductible_minor: number;
  noncovered_minor: number;
  unexplained_minor: number | null;
  outcome: ChainOutcome;
}

export interface ChainBankEntry {
  allocation_id: string;
  allocation_type: "provider_payment" | "reimbursement";
  transaction_id: string;
  booked_date: string;
  amount_minor: number;
  transaction_amount_minor: number;
  payee_label: string | null;
  submission_id: string | null;
}

export interface ChainTotals {
  billed_minor: number;
  submitted_minor: number;
  approved_minor: number;
  expected_minor: number;
  received_minor: number;
  outstanding_minor: number;
  excess_received_minor: number;
  unexplained_minor: number;
  deductible_minor: number;
  noncovered_minor: number;
  bank_received_minor: number;
  received_without_booking_minor: number;
  unverified_received_minor: number;
  paid_to_provider_minor: number;
}

export interface ReimbursementChain {
  case_id: string;
  person_id: string;
  person_name: string;
  provider_name: string;
  currency: string;
  overall_status: string;
  payment_status: string;
  submission_status: string;
  decision_status: string;
  reimbursement_status: string;
  submitted_on: string | null;
  submitted_on_basis: ChainSubmissionBasis | null;
  /** Nur solange auf den Bescheid gewartet wird. */
  waiting_days: number | null;
  waiting_threshold_days: number;
  lines: ChainLine[];
  bank: ChainBankEntry[];
  totals: ChainTotals;
  notes: (ChainNoteCode | string)[];
}

export const reimbursementChainQueryKey = (householdId: string, caseId: string) =>
  ["reimbursement-chain", householdId, caseId] as const;

/** Praefix fuer die Invalidierung aller Ketten eines Haushalts. */
export const reimbursementChainsQueryKey = (householdId: string) =>
  ["reimbursement-chain", householdId] as const;

export function getReimbursementCaseChain(
  token: string,
  householdId: string,
  caseId: string,
): Promise<ReimbursementChain> {
  return apiFetch<ReimbursementChain>(
    `/v1/reimbursements/cases/${encodeURIComponent(caseId)}/chain`,
    { token, householdId },
  );
}
