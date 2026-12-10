import type {
  ReimbursementCase,
  ReimbursementDocumentView,
  ReimbursementSummary,
} from "../pages/ReimbursementsPage";
import { API_BASE, ApiError, apiFetch } from "./api";

export interface ReimbursementPerson {
  id: string;
  display_name: string;
  birth_date: string | null;
  linked_user_id: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  /** Darf der Nutzer Belege dieser Person verwalten? Ältere APIs liefern das Feld nicht. */
  can_manage?: boolean;
}

export interface ReimbursementDocumentUpload {
  document: { id: string; processing_status: string };
  duplicate: boolean;
  task_id: string | null;
}

export interface ExtractedStatementItem {
  person_name: string | null;
  provider_name: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  billed_minor: number | null;
  approved_minor: number | null;
  deductible_minor: number | null;
  noncovered_minor: number | null;
  page_number: number | null;
  source_index?: number | null;
}

export interface ExtractedDocumentData {
  document_type: ReimbursementDocumentView["document_type"];
  person_name: string | null;
  provider_name: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  due_date: string | null;
  billed_minor: number | null;
  expected_minor: number | null;
  reimbursed_minor: number | null;
  currency: string;
  external_reference: string | null;
  statement_number?: string | null;
  statement_date?: string | null;
  submission_date?: string | null;
  payer_name?: string | null;
  payer_type?: "pkv" | "beihilfe" | "supplementary" | "other" | null;
  approved_minor?: number | null;
  deductible_minor?: number | null;
  noncovered_minor?: number | null;
  items?: ExtractedStatementItem[];
}

export interface DocumentExtraction {
  id: string;
  document_id: string;
  model_name: string | null;
  status: "success" | "needs_review" | "failed" | "needs_ocr";
  confidence: number | null;
  structured_data: ExtractedDocumentData;
  field_evidence: Record<string, unknown>;
  validation_warnings: unknown[];
  confirmed_data: ExtractedDocumentData | null;
  confirmed_at: string | null;
  created_at: string;
  previous_confirmed_data?: ExtractedDocumentData | null;
}

export const reimbursementDocumentsQueryKey = (householdId: string) =>
  ["reimbursement-documents", householdId] as const;

export function listReimbursementPeople(
  token: string,
  householdId: string,
): Promise<ReimbursementPerson[]> {
  return apiFetch<ReimbursementPerson[]>("/v1/reimbursements/people", {
    token,
    householdId,
  });
}

export function createReimbursementPerson(
  token: string,
  householdId: string,
  displayName: string,
): Promise<ReimbursementPerson> {
  return apiFetch<ReimbursementPerson>("/v1/reimbursements/people", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ display_name: displayName }),
  });
}

export function listReimbursementCases(
  token: string,
  householdId: string,
): Promise<ReimbursementCase[]> {
  return apiFetch<ReimbursementCase[]>("/v1/reimbursements/cases", { token, householdId });
}

export function getReimbursementSummary(
  token: string,
  householdId: string,
  year: number,
): Promise<ReimbursementSummary> {
  return apiFetch<ReimbursementSummary>(`/v1/reimbursements/summary?year=${year}`, {
    token,
    householdId,
  });
}

export interface ReimbursementUploadOptions {
  /** Legt den neuen Beleg in derselben Transaktion in diese Akte (nur manuelle;
   *  eine private Akte einer anderen Person lehnt der Server ab). */
  collectionId?: string | null;
}

export function uploadReimbursementDocument(
  token: string,
  householdId: string,
  personId: string,
  file: File,
  options: ReimbursementUploadOptions = {},
): Promise<ReimbursementDocumentUpload> {
  const form = new FormData();
  form.set("person_id", personId);
  if (options.collectionId) form.set("collection_id", options.collectionId);
  form.set("file", file, file.name);
  return apiFetch<ReimbursementDocumentUpload>("/v1/reimbursements/documents", {
    token,
    householdId,
    method: "POST",
    body: form,
  });
}

/** Alle sichtbaren Belege; jeder trägt seine direkten Akten (`collection_ids`),
 *  nach Akte gefiltert wird im Browser (lib/reimbursementCollections.ts). */
export function listReimbursementDocuments(
  token: string,
  householdId: string,
): Promise<ReimbursementDocumentView[]> {
  return apiFetch<ReimbursementDocumentView[]>("/v1/reimbursements/documents", {
    token,
    householdId,
  });
}

/**
 * Laedt das Original als Blob.
 *
 * Bewusst kein <iframe src="/v1/...">: der Endpunkt verlangt Bearer-Token und
 * X-Household-Id, die ein Browser bei einer Navigation nicht mitschickt. Die
 * Bytes bleiben im Speicher des Tabs und werden nur ueber eine Object-URL
 * angezeigt, die der Aufrufer wieder freigeben muss.
 */
export async function fetchReimbursementDocumentFile(
  token: string,
  householdId: string,
  documentId: string,
): Promise<Blob> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/v1/reimbursements/documents/${documentId}/download`, {
      headers: { Authorization: `Bearer ${token}`, "X-Household-Id": householdId },
    });
  } catch {
    throw new ApiError("Die API ist nicht erreichbar. Läuft der Backend-Dienst?", undefined, true);
  }
  if (!response.ok) {
    throw new ApiError(
      response.status === 410
        ? "Das Original liegt nicht mehr in der privaten Ablage."
        : `Das Dokument konnte nicht geladen werden (HTTP ${response.status}).`,
      response.status,
    );
  }
  return response.blob();
}

export async function fetchReimbursementDocumentPage(
  token: string,
  householdId: string,
  documentId: string,
  page: number,
): Promise<Blob> {
  const response = await fetch(
    `${API_BASE}/v1/reimbursements/documents/${documentId}/pages/${page}`,
    {
      headers: { Authorization: `Bearer ${token}`, "X-Household-Id": householdId },
    },
  );
  if (!response.ok)
    throw new ApiError("Die PDF-Seite konnte nicht geladen werden.", response.status);
  return response.blob();
}

export interface ReimbursementPayer {
  id: string;
  name: string;
  payer_type: "pkv" | "beihilfe" | "supplementary" | "other";
}

export function listReimbursementPayers(
  token: string,
  householdId: string,
): Promise<ReimbursementPayer[]> {
  return apiFetch("/v1/reimbursements/payers", { token, householdId });
}

export function deleteReimbursementDocument(
  token: string,
  householdId: string,
  documentId: string,
): Promise<void> {
  return apiFetch<void>(`/v1/reimbursements/documents/${documentId}`, {
    token,
    householdId,
    method: "DELETE",
  });
}

export function reprocessReimbursementDocument(
  token: string,
  householdId: string,
  documentId: string,
): Promise<ReimbursementDocumentUpload> {
  return apiFetch<ReimbursementDocumentUpload>(
    `/v1/reimbursements/documents/${documentId}/reprocess`,
    { token, householdId, method: "POST" },
  );
}

export interface ReimbursementCaseCandidate {
  case_id: string;
  person_id: string;
  person_name: string;
  provider_name: string;
  invoice_number: string | null;
  invoice_date: string;
  billed_minor: number;
  reimbursed_minor: number;
  currency: string;
  overall_status: ReimbursementCase["overall_status"];
  score: number;
  evidence: string[];
  version?: number;
  expected_minor?: number;
  item_index?: number | null;
  manual?: boolean;
}

export function getReimbursementCaseCandidates(
  token: string,
  householdId: string,
  documentId: string,
  itemIndex?: number | null,
): Promise<ReimbursementCaseCandidate[]> {
  return apiFetch<ReimbursementCaseCandidate[]>(
    `/v1/reimbursements/documents/${documentId}/case-candidates${itemIndex == null ? "" : `?item_index=${itemIndex}`}`,
    { token, householdId },
  );
}

export interface DocumentLinkOptions {
  item_index?: number | null;
  payer_id?: string | null;
  expected_case_version?: number;
  apply_decision?: boolean;
}

export interface DocumentCasePreview {
  case_id: string;
  case_version: number;
  expected_before_minor: number;
  expected_after_minor: number;
  received_minor: number;
  outstanding_after_minor: number;
  approved_minor: number | null;
  currency: string;
}

export function reimbursementErrorMessage(error: unknown): string {
  const messages: Record<string, string> = {
    statement_approved_amount_missing:
      "Der bewilligte Betrag ist unbekannt. Bitte am Bescheid prüfen.",
    statement_payer_required: "Bitte den Kostenträger erfassen oder auswählen.",
    statement_confirmation_required: "Bitte zuerst die gelesenen Felder bestätigen.",
    statement_case_amount_mismatch:
      "Rechnungsbetrag und Vorgang stimmen nicht überein. Bitte die Zuordnung prüfen.",
    statement_case_number_mismatch: "Die Rechnungsnummer gehört zu einem anderen Vorgang.",
    statement_case_currency_mismatch: "Dokument und Vorgang haben unterschiedliche Währungen.",
    transaction_allocation_currency_mismatch:
      "Bankbuchung und Vorgang haben unterschiedliche Währungen.",
    statement_linked_item_removed:
      "Eine zugeordnete Rechnung fehlt. Bitte zuerst ihre Zuordnung lösen.",
    statement_totals_exceed_invoice:
      "Die Bescheide ergeben zusammen mehr als den Rechnungsbetrag. Bitte doppelte oder korrigierte Bescheide prüfen.",
    statement_approved_exceeds_billed: "Der bewilligte Betrag übersteigt den Rechnungsbetrag.",
    statement_item_already_linked:
      "Diese Rechnung ist bereits einem Vorgang zugeordnet. Zuerst die Zuordnung lösen.",
    reimbursement_case_changed:
      "Der Vorgang wurde inzwischen geändert. Bitte den Vergleich neu öffnen.",
    health_document_case_person_mismatch:
      "Die Person im Dokument stimmt nicht mit dem Vorgang überein.",
    receipt_photos_unavailable:
      "Die Fotos dieser Einreichung sind nicht einzeln gelesen. Bitte zuerst „Neu auswerten“.",
    receipt_groups_invalid:
      "Die Zuordnung ist ungültig: jede Seite muss genau einem Beleg gehören.",
    check_signature_stale: "Die Werte haben sich gerade geändert – bitte neu laden.",
  };
  return error instanceof ApiError && error.detail && messages[error.detail]
    ? (messages[error.detail] ?? error.message)
    : error instanceof Error
      ? error.message
      : "Unbekannter Fehler";
}

export async function getReimbursementCasePreview(
  token: string,
  householdId: string,
  documentId: string,
  caseId: string,
  options: DocumentLinkOptions,
): Promise<DocumentCasePreview> {
  try {
    return await apiFetch(`/v1/reimbursements/documents/${documentId}/case-preview`, {
      token,
      householdId,
      method: "POST",
      body: JSON.stringify({ case_id: caseId, ...options }),
    });
  } catch (error) {
    throw new Error(reimbursementErrorMessage(error), { cause: error });
  }
}

export function unlinkReimbursementDocumentCase(
  token: string,
  householdId: string,
  documentId: string,
  itemIndex: number | null,
): Promise<ReimbursementDocumentView> {
  return apiFetch(
    `/v1/reimbursements/documents/${documentId}/case${itemIndex == null ? "" : `?item_index=${itemIndex}`}`,
    { token, householdId, method: "DELETE" },
  );
}

export function linkReimbursementDocumentCase(
  token: string,
  householdId: string,
  documentId: string,
  caseId: string,
  options: DocumentLinkOptions = {},
): Promise<{ document: ReimbursementDocumentView; case: ReimbursementCase }> {
  return apiFetch(`/v1/reimbursements/documents/${documentId}/case`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ case_id: caseId, apply_decision: true, ...options }),
  });
}

export interface ReimbursementBulkReprocess {
  queued: number;
  task_id: string | null;
}

export function reprocessAllReimbursementDocuments(
  token: string,
  householdId: string,
): Promise<ReimbursementBulkReprocess> {
  return apiFetch<ReimbursementBulkReprocess>("/v1/reimbursements/documents/reprocess-all", {
    token,
    householdId,
    method: "POST",
  });
}

export function getReimbursementExtraction(
  token: string,
  householdId: string,
  documentId: string,
): Promise<DocumentExtraction> {
  return apiFetch<DocumentExtraction>(`/v1/reimbursements/documents/${documentId}/extraction`, {
    token,
    householdId,
  });
}

export function confirmReimbursementExtraction(
  token: string,
  householdId: string,
  documentId: string,
  structuredData: ExtractedDocumentData,
  expectedCaseVersion?: number,
): Promise<{ extraction: DocumentExtraction; case: ReimbursementCase | null }> {
  return apiFetch(`/v1/reimbursements/documents/${documentId}/confirm-extraction`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({
      structured_data: structuredData,
      create_case: true,
      expected_case_version: expectedCaseVersion,
    }),
  });
}

// ---------------------------------------------------------------------------
// Erstattungsfaehigkeit am Buchungsstrom
// ---------------------------------------------------------------------------

export type MarkState = "expected" | "excluded";
export type ExpectationMode = "full" | "quota" | "fixed" | "unknown";
export type MarkSource = "manual" | "rule" | "category";

export interface ReimbursementMark {
  id: string;
  transaction_id: string;
  state: MarkState;
  expectation_mode: ExpectationMode;
  expectation_rate: string | null;
  expectation_minor: number | null;
  /** Aus Modus und Buchungsbetrag gerechnet. null bei "unknown" und bei
   *  "excluded" - in beiden Faellen waere jede Zahl erfunden. */
  expected_minor: number | null;
  source: MarkSource;
  rule_id: string | null;
  converted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OpenReimbursementMark extends ReimbursementMark {
  booked_date: string;
  amount_minor: number;
  payee_label: string | null;
  note: string | null;
}

export interface ReimbursementMarkInput {
  state?: MarkState;
  expectation_mode?: ExpectationMode;
  expectation_rate?: string | null;
  expectation_minor?: number | null;
}

export interface BulkMarkItem {
  transaction_id: string;
  status: "applied" | "unchanged" | "skipped" | "conflict";
  reason: string | null;
}

export interface BulkMarkResult {
  applied: number;
  unchanged: number;
  skipped: number;
  conflict: number;
  items: BulkMarkItem[];
}

export interface RuleMarkWithdrawResult {
  withdrawn: number;
  kept_manual: number;
  kept_converted: number;
}

export function listReimbursementMarks(
  token: string,
  householdId: string,
  options: { onlyOpen?: boolean; limit?: number } = {},
): Promise<OpenReimbursementMark[]> {
  const params = new URLSearchParams();
  if (options.onlyOpen === false) params.set("only_open", "false");
  if (options.limit) params.set("limit", String(options.limit));
  const query = params.toString();
  return apiFetch<OpenReimbursementMark[]>(
    `/v1/reimbursements/marks/open${query ? `?${query}` : ""}`,
    { token, householdId },
  );
}

export function setReimbursementMark(
  token: string,
  householdId: string,
  transactionId: string,
  input: ReimbursementMarkInput,
): Promise<ReimbursementMark> {
  return apiFetch<ReimbursementMark>(`/v1/reimbursements/marks/${transactionId}`, {
    token,
    householdId,
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function removeReimbursementMark(
  token: string,
  householdId: string,
  transactionId: string,
): Promise<void> {
  return apiFetch<void>(`/v1/reimbursements/marks/${transactionId}`, {
    token,
    householdId,
    method: "DELETE",
  });
}

/** Vorschau und Anwendung teilen sich Rumpf und Ergebnis - der einzige
 *  Unterschied ist der Pfad. Getrennte Funktionen wuerden nur denselben Code
 *  zweimal fuehren. */
export function bulkReimbursementMarks(
  token: string,
  householdId: string,
  transactionIds: string[],
  input: ReimbursementMarkInput,
  mode: "preview" | "apply",
): Promise<BulkMarkResult> {
  return apiFetch<BulkMarkResult>(`/v1/reimbursements/marks/bulk/${mode}`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ transaction_ids: transactionIds, ...input }),
  });
}

export function withdrawRuleMarks(
  token: string,
  householdId: string,
  ruleId: string,
  preview: boolean,
): Promise<RuleMarkWithdrawResult> {
  return apiFetch<RuleMarkWithdrawResult>(
    `/v1/reimbursements/marks/by-rule/${ruleId}/withdraw?preview=${preview}`,
    { token, householdId, method: "POST" },
  );
}

export const reimbursementMarksQueryKey = (householdId: string, onlyOpen: boolean) =>
  ["reimbursement-marks", householdId, onlyOpen] as const;

export function convertMarkToCase(
  token: string,
  householdId: string,
  transactionId: string,
  insuredPersonId: string,
): Promise<{ case_id: string }> {
  return apiFetch<{ case_id: string }>(`/v1/reimbursements/marks/${transactionId}/case`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ insured_person_id: insuredPersonId }),
  });
}

// ---------------------------------------------------------------------------
// Bankabgleich: von der erwarteten Erstattung zur eingegangenen Zahlung
// ---------------------------------------------------------------------------

/** Ein Vorschlag, welche Kontobewegung zu einem Vorgang gehoert.
 *
 *  `score` sortiert, `evidence` begruendet. Die Oberflaeche zeigt beides -
 *  eine Trefferliste ohne Begruendung waere nicht nachpruefbar, und zugeordnet
 *  wird ohnehin nur, was jemand angeklickt hat. */
export interface ReimbursementTransactionCandidate {
  transaction_id: string;
  booked_date: string;
  amount_minor: number;
  payee_label: string | null;
  note: string | null;
  score: number;
  evidence: string[];
  /** Was von der Buchung noch frei ist - eine Sammelueberweisung deckt mehrere
   *  Vorgaenge, und der Rest muss sichtbar bleiben. */
  remaining_minor: number;
}

export interface ReimbursementAllocation {
  id: string;
  case_id: string;
  submission_id: string | null;
  transaction_id: string;
  allocation_type: "provider_payment" | "reimbursement";
  amount_minor: number;
  source: string;
  confidence: number | null;
  confirmed_by: string | null;
  created_at: string;
  booked_date: string;
  payee_label: string | null;
  transaction_amount_minor: number;
}

export const reimbursementCandidatesQueryKey = (householdId: string, caseId: string | null) =>
  ["reimbursement-transaction-candidates", householdId, caseId] as const;

export const reimbursementAllocationsQueryKey = (householdId: string, caseId: string | null) =>
  ["reimbursement-allocations", householdId, caseId] as const;

export function listTransactionCandidates(
  token: string,
  householdId: string,
  caseId: string,
): Promise<ReimbursementTransactionCandidate[]> {
  return apiFetch<ReimbursementTransactionCandidate[]>(
    `/v1/reimbursements/cases/${caseId}/transaction-candidates?allocation_type=reimbursement`,
    { token, householdId },
  );
}

export function listCaseAllocations(
  token: string,
  householdId: string,
  caseId: string,
): Promise<ReimbursementAllocation[]> {
  return apiFetch<ReimbursementAllocation[]>(`/v1/reimbursements/cases/${caseId}/allocations`, {
    token,
    householdId,
  });
}

export function createAllocation(
  token: string,
  householdId: string,
  caseId: string,
  transactionId: string,
  amountMinor: number,
): Promise<ReimbursementAllocation> {
  return apiFetch<ReimbursementAllocation>(`/v1/reimbursements/cases/${caseId}/allocations`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({
      transaction_id: transactionId,
      allocation_type: "reimbursement",
      amount_minor: amountMinor,
    }),
  });
}

export function deleteAllocation(
  token: string,
  householdId: string,
  caseId: string,
  allocationId: string,
): Promise<void> {
  return apiFetch<void>(`/v1/reimbursements/cases/${caseId}/allocations/${allocationId}`, {
    token,
    householdId,
    method: "DELETE",
  });
}

// --- Prüfmatrix: Übersicht, Abhaken, Vorschläge -----------------------------

export type ReceiptKind =
  "pharmacy" | "doctor" | "dentist" | "hospital" | "therapy" | "aid" | "vision" | "other";

export type ReceiptStatus =
  | "paid_out"
  | "reimbursed"
  | "own_share"
  | "not_covered"
  | "duplicate"
  | "waiting"
  | "open_match"
  | "no_case";

/** Ein Kontoeingang, der einer Erstattung zugeordnet ist. */
export interface OverviewBooking {
  transaction_id: string;
  /** ISO-Datum der Bankbuchung. */
  booked_on: string;
  /** Der Teil der Buchung, der diesem Beleg zugeordnet ist. */
  amount_minor: number;
  /** Gegenseite der Buchung, z. B. die Krankenversicherung. */
  payee: string | null;
}

/** Die drei Prüfpunkte je Beleg, in fester Reihenfolge. */
export type CheckKey = "receipt_statement" | "covered" | "bank";

/** Ergebnis der Regel: open/na brauchen kein Urteil, die übrigen sind beurteilbar. */
export type CheckStatus = "passed" | "deviation" | "open" | "missing" | "unreadable" | "na";

/** Das Urteil des Prüfers zu einem Prüfpunkt, getrennt vom Regel-Ergebnis. */
export interface OverviewCheckReview {
  verdict: "ok" | "finding";
  note: string | null;
  reviewed_at: string;
  /** Die Werte haben sich seit dem Urteil geändert: es gilt nicht mehr. */
  lapsed: boolean;
}

export interface OverviewCheck {
  key: CheckKey;
  status: CheckStatus;
  expected_minor: number | null;
  actual_minor: number | null;
  /** Erklärung des Ergebnisses in einem Satz. */
  detail: string;
  /** Stand der geprüften Werte; ein Urteil gilt nur für diesen Stand. */
  signature: string;
  review: OverviewCheckReview | null;
}

/** Ein Urteil zum Speichern; verdict null nimmt es zurück. */
export interface CheckReviewInput {
  key: CheckKey;
  verdict: "ok" | "finding" | null;
  note: string | null;
  /** Ergebnis der Regel, auf das sich das Urteil bezieht (fürs Protokoll). */
  rule_status?: CheckStatus;
  signature: string;
}

/** Eine Zeile der Prüfmatrix: ein eingereichter Beleg (oder ein Vorgang ohne Einreichung). */
export interface OverviewReceipt {
  document_id: string | null;
  item_index: number | null;
  /** Erste Seite des Belegs in der Einreichung. */
  page_number: number | null;
  /** Seiten dieses Belegs in der Einreichung (1-basiert); leer ohne Einreichung. */
  pages: number[];
  case_id: string | null;
  label: string;
  receipt_kind: ReceiptKind | null;
  patient_name: string | null;
  /** null: Betrag noch unbekannt (Foto nicht lesbar, keine Abrechnung). */
  billed_minor: number | null;
  /** Betrag laut Belegfotos. */
  read_billed_minor: number | null;
  /** Rechnungsbetrag laut Leistungsabrechnung. */
  statement_billed_minor: number | null;
  approved_minor: number;
  received_minor: number;
  deductible_minor: number;
  noncovered_minor: number;
  status: ReceiptStatus;
  waiting_days: number | null;
  automatic: boolean;
  evidence: string | null;
  statement_number: string | null;
  statement_document_id: string | null;
  statement_item_index: number | null;
  /** Datum der Leistungsabrechnung, an der der Beleg hängt. */
  statement_date: string | null;
  submitted_on: string | null;
  submission_reference: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  /** Kontoeingänge, die dieser Erstattung zugeordnet sind. */
  bookings: OverviewBooking[];
  /** Warum die Fotos ein Beleg sind, z. B. "gleiche Rechnungsnummer", "von Hand zugeordnet". */
  grouping: string[];
  /** Immer drei: receipt_statement, covered, bank; ohne Vorgang alle "na". */
  checks: OverviewCheck[];
}

export interface OverviewSubmission {
  /** null: "Ohne Einreichung" (Vorgänge aus Abrechnungen). */
  document_id: string | null;
  reference: string | null;
  submitted_on: string | null;
  receipts: OverviewReceipt[];
  billed_minor: number;
  approved_minor: number;
  received_minor: number;
  /** Alle Belegfotos (Seiten) der Einreichung. */
  photo_pages: number[];
  /** Lassen sich die Fotos von Hand neu zu Belegen zuordnen? */
  regroupable: boolean;
  grouped_by_hand: boolean;
}

export interface PatientHint {
  person_id: string;
  person_name: string;
  patients: string[];
}

/**
 * Kopfzahlen der Prüfmatrix. Es gilt: angefragt = erstattet + Eigenanteil +
 * noch ohne Abrechnung. Belege mit unbekanntem Betrag und doppelt eingereichte
 * zählen in keiner Summe.
 */
export interface ReimbursementOverview {
  year: number;
  currency: string;
  /** Angefragt, ohne doppelt eingereichte Belege. */
  submitted_minor: number;
  approved_minor: number;
  received_minor: number;
  /** Angefragt minus erstattet aller entschiedenen Belege: Selbstbehalt,
   *  nicht Erstattungsfähiges und Kürzungen nach Tarif. */
  own_share_minor: number;
  /** Noch ohne Abrechnung plus unterwegs (`pending_minor + in_transit_minor`). */
  open_minor: number;
  /** Angefragt, aber noch ohne Leistungsabrechnung (wartet / Zuordnung offen). */
  pending_minor: number;
  /** Erstattet laut Abrechnung, aber noch nicht auf dem Konto. */
  in_transit_minor: number;
  /** Selbstbehalt, ein Teil des Eigenanteils. */
  deductible_minor: number;
  /** Doppelt eingereichte Belege: zählen in keiner Summe. */
  duplicate_count: number;
  duplicate_minor: number;
  unknown_amount_count: number;
  review_count: number;
  processing_count: number;
  suggestion_count: number;
  submissions: OverviewSubmission[];
  patient_hints: PatientHint[];
}

export interface SuggestionCandidate {
  case_id: string | null;
  transaction_id: string | null;
  label: string;
  day: string | null;
  billed_minor: number | null;
  amount_minor: number | null;
  receipt_kind: ReceiptKind | null;
  submission_reference: string | null;
  page_number: number | null;
  score: number;
  evidence: string[];
}

export interface MatchSuggestion {
  kind: "link" | "bank";
  document_id: string;
  item_index: number;
  person_id: string;
  statement_number: string | null;
  statement_date: string;
  billed_minor: number | null;
  approved_minor: number | null;
  receipt_kind: ReceiptKind | null;
  patient_name: string | null;
  current_case_id: string | null;
  candidates: SuggestionCandidate[];
}

export interface SuggestionDecision {
  kind: "link" | "bank";
  document_id: string;
  item_index: number;
  case_id?: string | null;
  transaction_id?: string | null;
}

export interface SuggestionAcceptResult {
  accepted: number;
  failed: { decision: SuggestionDecision; detail: string }[];
}

export interface SuggestionReject extends SuggestionDecision {
  none_of_them?: boolean;
}

export const reimbursementOverviewQueryKey = (householdId: string, year: number) =>
  ["reimbursement-overview", householdId, year] as const;

export const reimbursementSuggestionsQueryKey = (householdId: string) =>
  ["reimbursement-suggestions", householdId] as const;

export function getReimbursementOverview(
  token: string,
  householdId: string,
  year: number,
): Promise<ReimbursementOverview> {
  return apiFetch<ReimbursementOverview>(`/v1/reimbursements/overview?year=${year}`, {
    token,
    householdId,
  });
}

/** Prüfmatrix: eine Zeile abhaken (oder wieder öffnen), mit Vermerk. */
export function setReimbursementCaseReview(
  token: string,
  householdId: string,
  caseId: string,
  input: { checked: boolean; note: string | null },
): Promise<ReimbursementCase> {
  return apiFetch<ReimbursementCase>(`/v1/reimbursements/cases/${caseId}/review`, {
    token,
    householdId,
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** Prüfmatrix: Urteile zu Prüfpunkten eines Falls; `close_case` schließt den Fall zugleich. */
export async function setReimbursementCaseChecks(
  token: string,
  householdId: string,
  caseId: string,
  body: { reviews: CheckReviewInput[]; close_case?: boolean },
): Promise<void> {
  try {
    await apiFetch<void>(`/v1/reimbursements/cases/${caseId}/checks`, {
      token,
      householdId,
      method: "PUT",
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(reimbursementErrorMessage(error), { cause: error });
  }
}

/** Fotos einer Einreichung von Hand zu Belegen zusammenstellen (je Gruppe ein Beleg). */
export async function regroupReimbursementReceipts(
  token: string,
  householdId: string,
  documentId: string,
  groups: number[][],
): Promise<{ receipts: number }> {
  try {
    return await apiFetch<{ receipts: number }>(
      `/v1/reimbursements/documents/${documentId}/receipt-groups`,
      { token, householdId, method: "PUT", body: JSON.stringify({ groups }) },
    );
  } catch (error) {
    throw new Error(reimbursementErrorMessage(error), { cause: error });
  }
}

export function listReimbursementSuggestions(
  token: string,
  householdId: string,
): Promise<MatchSuggestion[]> {
  return apiFetch<MatchSuggestion[]>("/v1/reimbursements/suggestions", { token, householdId });
}

export function acceptReimbursementSuggestions(
  token: string,
  householdId: string,
  decisions: SuggestionDecision[],
): Promise<SuggestionAcceptResult> {
  return apiFetch<SuggestionAcceptResult>("/v1/reimbursements/suggestions/accept", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ decisions }),
  });
}

export function rejectReimbursementSuggestion(
  token: string,
  householdId: string,
  input: SuggestionReject,
): Promise<void> {
  return apiFetch<void>("/v1/reimbursements/suggestions/reject", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Einen automatischen Schritt zurücknehmen (Vorgang, Verknüpfung oder Bank-Zuordnung). */
export function revertReimbursementAuto(
  token: string,
  householdId: string,
  input: { case_id?: string; document_id?: string; item_index?: number; allocation_id?: string },
): Promise<void> {
  return apiFetch<void>("/v1/reimbursements/auto/revert", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function runReimbursementAuto(
  token: string,
  householdId: string,
): Promise<{ queued: boolean }> {
  return apiFetch<{ queued: boolean }>("/v1/reimbursements/auto/run", {
    token,
    householdId,
    method: "POST",
  });
}

export function chooseReimbursementPatients(
  token: string,
  householdId: string,
  personId: string,
  mode: "keep" | "split",
): Promise<{ created_person_ids: string[]; reverted_cases: number }> {
  return apiFetch(`/v1/reimbursements/people/${personId}/patients`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ mode }),
  });
}
