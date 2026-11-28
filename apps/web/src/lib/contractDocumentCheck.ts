import { apiFetch } from "./api";
import type { DocType, DocumentStatus, ExtractionStatus } from "./documentsApi";

/**
 * Vertragspruefung: Vertragsdokument <-> Vertrag <-> Buchungen
 * (docs/THEA.md 4.7; Schema services/api/app/schemas/contract_document_check.py).
 *
 * Gerechnet wird am Server, deterministisch und ohne Modell. Die Oberflaeche
 * zeigt die belegten Werte und den Status je Feld - sie vergleicht nichts
 * selbst nach. Typen von Hand, packages/contracts wird nicht neu erzeugt.
 */

export type CheckField =
  | "amount_minor"
  | "interval"
  | "start_date"
  | "minimum_term_months"
  | "notice_period_days"
  | "next_cancellation_date"
  | "price_guarantee_until";

export type CheckStatus =
  | "match"
  | "differs"
  | "missing_in_document"
  | "missing_in_contract"
  | "unknown";

export type CheckFindingCode =
  | "no_document"
  | "document_not_read"
  | "document_unconfirmed"
  | "price_increase_without_document"
  | "document_amount_differs_from_bookings"
  | "price_guarantee_active_but_increase"
  | "notice_deadline_upcoming";

/** Cent, `YYYY-MM-DD` oder Turnus (`monthly | quarterly | half_yearly |
 *  yearly`, beim Vertrag zusaetzlich `weekly`). */
export type CheckValue = number | string | null;

export interface CheckEvidenceLocation {
  page_number: number;
  box: number[];
  method: string | null;
  confidence: number | null;
  rotation: number | null;
}

export interface CheckEvidence {
  document_id: string;
  field: string;
  source: string | null;
  quote: string | null;
  verified: boolean | null;
  quote_matches_value: boolean | null;
  locations: CheckEvidenceLocation[];
}

export interface ContractFieldCheck {
  field: CheckField;
  document: {
    value: CheckValue;
    document_id: string | null;
    /** null: kein ausgelesenes Dokument; false: Felder nur vorgeschlagen. */
    confirmed: boolean | null;
    evidence: CheckEvidence | null;
  };
  contract: { value: CheckValue };
  bank: { value: CheckValue; since: string | null };
  status: CheckStatus;
  note: string | null;
}

export interface CheckDocument {
  document_id: string;
  title: string;
  doc_type: DocType;
  document_date: string | null;
  status: DocumentStatus;
  is_superseded: boolean;
  role: "main" | "price_change" | "other";
  extraction_status: ExtractionStatus | null;
  extraction_reason: string | null;
  confirmed: boolean;
  effective_from: string | null;
  amount_minor: number | null;
}

export interface CheckBankStage {
  amount_minor: number;
  valid_from: string;
  valid_to: string | null;
  transaction_count: number;
}

export interface CheckBank {
  stages: CheckBankStage[];
  transaction_count: number;
  first_booked_on: string | null;
  last_booked_on: string | null;
}

export interface ContractCheckFinding {
  code: CheckFindingCode | string;
  message: string;
  document_id: string | null;
  document_minor: number | null;
  bank_minor: number | null;
  since: string | null;
  deadline_on: string | null;
  term_ends_on: string | null;
  days_left: number | null;
}

export interface ContractDocumentCheck {
  contract_id: string;
  contract_name: string;
  direction: "expense" | "income";
  checked_on: string;
  main_document_id: string | null;
  documents: CheckDocument[];
  bank: CheckBank;
  fields: ContractFieldCheck[];
  findings: ContractCheckFinding[];
}

/** Wurzel "contract-…": die Invalidierung "contract*" (Vorschlagskarten,
 *  Vertragsaenderungen) trifft die Pruefung mit. */
export const contractDocumentCheckQueryKey = (householdId: string, contractId: string) =>
  ["contract-document-check", householdId, contractId] as const;

export const contractDocumentChecksQueryKey = (householdId: string) =>
  ["contract-document-check", householdId] as const;

export function getContractDocumentCheck(
  token: string,
  householdId: string,
  contractId: string,
): Promise<ContractDocumentCheck> {
  return apiFetch<ContractDocumentCheck>(
    `/v1/contracts/${encodeURIComponent(contractId)}/document-check`,
    { token, householdId },
  );
}
