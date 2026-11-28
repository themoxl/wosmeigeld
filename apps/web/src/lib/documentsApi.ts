import { API_BASE, ApiError, apiFetch } from "./api";

/**
 * Haushalts-DMS (/v1/documents; docs/THEA.md, Abschnitt 4.5; Schemas
 * services/api/app/schemas/household_document.py).
 *
 * Die Typen stehen von Hand hier: packages/contracts wird fuer diese
 * Endpunkte nicht neu erzeugt. Getrennt von den Gesundheitsbelegen
 * (reimbursementsApi.ts): dort haengt jedes Dokument an einer versicherten
 * Person, hier am ganzen Haushalt.
 */

export type DocType =
  | "contract"
  | "price_change"
  | "policy"
  | "invoice"
  | "receipt"
  | "statement"
  | "tax"
  | "payslip"
  | "utility_bill"
  | "other";
export type DocTypeSource = "user" | "rule" | "model";
export type DocumentStatus = "pending" | "processing" | "ready" | "failed";
export type EntityType =
  | "contract"
  | "transaction"
  | "insurance_policy"
  | "insurance_claim"
  | "asset"
  | "project"
  | "debt";
export type ExtractionStatus = "skipped" | "proposed" | "failed" | "confirmed";
export type ContractInterval = "monthly" | "quarterly" | "half_yearly" | "yearly";

export interface HouseholdDocument {
  id: string;
  title: string;
  doc_type: DocType | null;
  doc_type_source: DocTypeSource | null;
  original_filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  page_count: number | null;
  status: DocumentStatus;
  error: string | null;
  document_date: string | null;
  notes: string | null;
  supersedes_id: string | null;
  uploaded_by: string | null;
  processed_at: string | null;
  created_at: string;
  updated_at: string;
  is_superseded: boolean;
  link_count: number;
}

export interface HouseholdDocumentListItem extends HouseholdDocument {
  /** Nur bei einer Suche (q) gesetzt. */
  search_rank?: number | null;
  /** Ausschnitt der besten Seite; Treffer mit «…» markiert (Text, kein Markup). */
  search_snippet?: string | null;
  search_pages?: number[];
}

export interface HouseholdDocumentList {
  items: HouseholdDocumentListItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface HouseholdDocumentRef {
  id: string;
  title: string;
  status: DocumentStatus;
  created_at: string;
}

export interface HouseholdDocumentLink {
  id: string;
  document_id: string;
  entity_type: EntityType;
  entity_id: string;
  role: string | null;
  /** Anzeigename des Ziels unter den Rechten des Lesenden; null = unsichtbar. */
  entity_label: string | null;
  created_by: string | null;
  created_at: string;
}

export interface HouseholdDocumentPage {
  page_number: number;
  method: string;
  rotation: number;
  width: number | null;
  height: number | null;
  word_count: number;
  warnings: string[];
}

export interface HouseholdDocumentDetail extends HouseholdDocument {
  links: HouseholdDocumentLink[];
  duplicates: HouseholdDocumentRef[];
  superseded_by: HouseholdDocumentRef[];
  pages: HouseholdDocumentPage[];
}

export interface HouseholdDocumentUpload {
  document: HouseholdDocumentDetail;
  duplicate: boolean;
  duplicates: HouseholdDocumentRef[];
}

export interface HouseholdDocumentUpdate {
  title?: string;
  doc_type?: DocType;
  document_date?: string | null;
  notes?: string | null;
  supersedes_id?: string | null;
}

/** Vertragsfelder eines Vertrags, einer Preisanpassung oder einer Police.
 *  Unbekannt ist null; Daten als YYYY-MM-DD, Betrag in Cent. */
export interface ContractFields {
  provider: string | null;
  contract_number: string | null;
  amount_minor: number | null;
  interval: ContractInterval | null;
  start_date: string | null;
  minimum_term_months: number | null;
  notice_period_days: number | null;
  notice_period_text: string | null;
  price_guarantee_until: string | null;
  next_cancellation_date: string | null;
}

export type ContractFieldKey = keyof ContractFields;

/** Fundstelle wie bei den Gesundheitsbelegen (EvidencePageViewer). */
export interface DocumentFieldLocation {
  page_number: number;
  box: [number, number, number, number];
  method?: string;
  confidence?: number | null;
}

export interface DocumentFieldEvidence {
  source?: "ai" | "user" | string;
  locations?: DocumentFieldLocation[];
  quote?: string | null;
  quote_found?: boolean | null;
  verified?: boolean | null;
  quote_matches_value?: boolean | null;
}

export interface HouseholdDocumentExtraction {
  id: string;
  document_id: string;
  extractor_version: string;
  status: ExtractionStatus;
  reason: string | null;
  doc_type_guess: DocType | null;
  doc_type_source: DocTypeSource | null;
  model_name: string | null;
  fields: Partial<ContractFields>;
  field_evidence: Record<string, unknown>;
  warnings: string[];
  confirmed_fields: Partial<ContractFields> | null;
  corrections: Record<string, unknown>;
  confirmed_by: string | null;
  confirmed_at: string | null;
  created_at: string;
}

export interface HouseholdDocumentPageText {
  document_id: string;
  title: string;
  doc_type: DocType | null;
  page_number: number;
  page_count: number;
  method: string;
  text: string;
}

// ---------------------------------------------------------------------------
// Begriffe der Oberflaeche
// ---------------------------------------------------------------------------

export const DOC_TYPES: DocType[] = [
  "contract",
  "price_change",
  "policy",
  "invoice",
  "receipt",
  "statement",
  "utility_bill",
  "payslip",
  "tax",
  "other",
];

export const DOC_TYPE_LABEL: Record<DocType, string> = {
  contract: "Vertrag",
  price_change: "Preisanpassung",
  policy: "Versicherungspolice",
  invoice: "Rechnung",
  receipt: "Quittung / Kassenbon",
  statement: "Abrechnung / Auszug",
  tax: "Steuer",
  payslip: "Gehaltsabrechnung",
  utility_bill: "Versorgerrechnung",
  other: "Sonstiges",
};

export const DOC_TYPE_SOURCE_LABEL: Record<DocTypeSource, string> = {
  user: "von dir festgelegt",
  rule: "per Stichwortregel erkannt",
  model: "von der KI erkannt",
};

/** Nur fuer diese Typen werden Vertragsfelder ausgelesen und bestaetigt. */
export const FIELD_DOC_TYPES: ReadonlySet<DocType> = new Set(["contract", "price_change", "policy"]);

export const STATUS_LABEL: Record<DocumentStatus, string> = {
  pending: "Wartet auf Verarbeitung",
  processing: "Wird gelesen",
  ready: "Bereit",
  failed: "Fehlgeschlagen",
};

export const PROCESSING_ERROR_LABEL: Record<string, string> = {
  ocr_unavailable: "Die Texterkennung (OCR) ist auf diesem Server nicht verfügbar.",
  ocr_failed: "Im Dokument wurde kein lesbarer Text gefunden.",
  storage_object_missing: "Die Datei fehlt in der privaten Ablage.",
  storage_unavailable: "Die private Ablage war nicht erreichbar.",
  processing_failed: "Die Verarbeitung ist fehlgeschlagen.",
  processing_interrupted: "Die Verarbeitung wurde unterbrochen.",
};

export const ENTITY_TYPES: EntityType[] = [
  "contract",
  "insurance_policy",
  "insurance_claim",
  "transaction",
  "project",
  "asset",
  "debt",
];

export const ENTITY_TYPE_LABEL: Record<EntityType, string> = {
  contract: "Vertrag",
  transaction: "Buchung",
  insurance_policy: "Police",
  insurance_claim: "Schadenfall",
  asset: "Vermögen / Verbindlichkeit",
  project: "Vorhaben",
  debt: "Kredit",
};

export const CONTRACT_FIELD_KEYS: ContractFieldKey[] = [
  "provider",
  "contract_number",
  "amount_minor",
  "interval",
  "start_date",
  "minimum_term_months",
  "notice_period_days",
  "notice_period_text",
  "price_guarantee_until",
  "next_cancellation_date",
];

export const CONTRACT_FIELD_LABEL: Record<ContractFieldKey, string> = {
  provider: "Anbieter",
  contract_number: "Vertragsnummer",
  amount_minor: "Betrag",
  interval: "Zahlweise",
  start_date: "Vertragsbeginn",
  minimum_term_months: "Mindestlaufzeit (Monate)",
  notice_period_days: "Kündigungsfrist (Tage)",
  notice_period_text: "Kündigungsfrist laut Dokument",
  price_guarantee_until: "Preisgarantie bis",
  next_cancellation_date: "Nächster Kündigungstermin",
};

export const INTERVAL_LABEL: Record<ContractInterval, string> = {
  monthly: "monatlich",
  quarterly: "vierteljährlich",
  half_yearly: "halbjährlich",
  yearly: "jährlich",
};

export const EMPTY_CONTRACT_FIELDS: ContractFields = {
  provider: null,
  contract_number: null,
  amount_minor: null,
  interval: null,
  start_date: null,
  minimum_term_months: null,
  notice_period_days: null,
  notice_period_text: null,
  price_guarantee_until: null,
  next_cancellation_date: null,
};

/** Router-Pfad zum verknuepften Objekt (docs/THEA.md 4.1). */
export function entityPath(entityType: EntityType, entityId: string): string {
  const id = encodeURIComponent(entityId);
  switch (entityType) {
    case "contract":
      return `/fixkosten?contract_id=${id}`;
    case "transaction":
      return `/buchungen?transaction_id=${id}`;
    case "insurance_policy":
      return `/versicherungen?policy_id=${id}`;
    case "insurance_claim":
      return `/versicherungen?claim_id=${id}`;
    case "project":
      return `/vorhaben/${id}`;
    case "asset":
      return "/vermoegen";
    case "debt":
      return "/schulden";
  }
}

/** Ein Hinweis der Feldauslese in Klartext. */
export function extractionWarningText(code: string): string {
  const [key, detail = ""] = code.split(/:(.*)/s);
  const fieldLabel = CONTRACT_FIELD_LABEL[detail as ContractFieldKey] ?? detail;
  switch (key) {
    case "field_unverified":
      return `Für „${fieldLabel}“ wurde keine Fundstelle im gelesenen Text gefunden.`;
    case "quote_mismatch":
      return `Bei „${fieldLabel}“ passt das Zitat im Dokument nicht zum Wert.`;
    case "field_low_confidence":
      return `„${fieldLabel}“ wurde unsicher gelesen.`;
    case "field_invalid":
      return `Der gelesene Wert für „${fieldLabel}“ war ungültig und wurde verworfen.`;
    case "amount_unit_assumed":
      return "Die Einheit des Betrags stand nicht da und wurde als Euro angenommen.";
    case "doc_type_conflict": {
      const [rule, model] = detail.split("/");
      const ruleLabel = DOC_TYPE_LABEL[rule as DocType] ?? rule;
      const modelLabel = DOC_TYPE_LABEL[model as DocType] ?? model;
      return `Stichwortregel und KI sind sich beim Typ uneinig (Regel: ${ruleLabel}, KI: ${modelLabel}).`;
    }
    case "model_input_partial": {
      const [read, total] = detail.split("/");
      return `Die KI hat nur die ersten ${read} von ${total} Seiten gelesen.`;
    }
    case "ocr_unavailable":
      return `Seite ${detail}: Die Texterkennung war nicht verfügbar.`;
    case "vision_requires_review":
      return `Seite ${detail} wurde aus dem Bild gelesen – bitte am Original prüfen.`;
    default:
      return `Hinweis der Auslese: ${code}`;
  }
}

const ERROR_MESSAGES: Record<string, string> = {
  household_document_unsupported_type: "Nur PDF, JPEG und PNG werden angenommen.",
  household_document_invalid_pdf: "Die PDF-Datei ist beschädigt oder nicht lesbar.",
  household_document_invalid_image: "Das Bild ist beschädigt oder nicht lesbar.",
  household_document_encrypted: "Verschlüsselte PDFs lassen sich nicht lesen.",
  household_document_active_content:
    "Die PDF enthält aktive Inhalte (zum Beispiel Skripte) und wurde abgelehnt.",
  household_document_page_limit: "Mehr als 250 Seiten – bitte die Datei aufteilen.",
  household_document_image_limit: "Das Bild ist zu groß.",
  household_document_empty: "Die Datei ist leer.",
  household_document_too_large: "Die Datei ist größer als 25 MB.",
  household_document_not_found: "Das Dokument wurde nicht gefunden.",
  household_document_not_ready: "Das Dokument ist noch nicht fertig gelesen.",
  household_document_processing: "Das Dokument wird gerade verarbeitet.",
  household_document_fields_not_applicable:
    "Für diesen Dokumenttyp gibt es keine Vertragsfelder.",
  household_document_link_target_not_found: "Das Ziel der Verknüpfung wurde nicht gefunden.",
  household_document_link_incomplete: "Für den Filter fehlt das verknüpfte Objekt.",
  household_document_extraction_not_found: "Für dieses Dokument liegt noch keine Auslese vor.",
  household_document_page_not_found: "Diese Seite gibt es nicht.",
};

export function documentErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detail && ERROR_MESSAGES[error.detail]) return ERROR_MESSAGES[error.detail] ?? "";
    if (error.status === 413) return ERROR_MESSAGES.household_document_too_large ?? "";
    return error.message;
  }
  return error instanceof Error ? error.message : "Unbekannter Fehler";
}

export function isNotFoundError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 422);
}

// ---------------------------------------------------------------------------
// Abfrageschluessel
// ---------------------------------------------------------------------------

export const documentsQueryKey = (householdId: string) => ["household-documents", householdId] as const;

export const documentListQueryKey = (householdId: string, params: DocumentListParams) =>
  [...documentsQueryKey(householdId), "list", params] as const;

export const documentDetailQueryKey = (householdId: string, documentId: string) =>
  [...documentsQueryKey(householdId), "detail", documentId] as const;

export const documentExtractionQueryKey = (householdId: string, documentId: string) =>
  [...documentsQueryKey(householdId), "extraction", documentId] as const;

export const entityDocumentsQueryKey = (
  householdId: string,
  entityType: EntityType,
  entityId: string,
) => [...documentsQueryKey(householdId), "entity", entityType, entityId] as const;

// ---------------------------------------------------------------------------
// Abrufe
// ---------------------------------------------------------------------------

export interface DocumentListParams {
  q?: string;
  docType?: DocType | null;
  status?: DocumentStatus | null;
  entityType?: EntityType | null;
  entityId?: string | null;
  limit?: number;
  offset?: number;
}

export function listDocuments(
  token: string,
  householdId: string,
  params: DocumentListParams = {},
): Promise<HouseholdDocumentList> {
  const query = new URLSearchParams();
  if (params.q) query.set("q", params.q);
  if (params.docType) query.set("doc_type", params.docType);
  if (params.status) query.set("status", params.status);
  if (params.entityType && params.entityId) {
    query.set("entity_type", params.entityType);
    query.set("entity_id", params.entityId);
  }
  if (params.limit) query.set("limit", String(params.limit));
  if (params.offset) query.set("offset", String(params.offset));
  const suffix = query.toString();
  return apiFetch<HouseholdDocumentList>(`/v1/documents${suffix ? `?${suffix}` : ""}`, {
    token,
    householdId,
  });
}

export function getDocument(
  token: string,
  householdId: string,
  documentId: string,
): Promise<HouseholdDocumentDetail> {
  return apiFetch<HouseholdDocumentDetail>(`/v1/documents/${encodeURIComponent(documentId)}`, {
    token,
    householdId,
  });
}

export interface DocumentUploadOptions {
  title?: string | null;
  docType?: DocType | null;
  entityType?: EntityType | null;
  entityId?: string | null;
  role?: string | null;
  supersedesId?: string | null;
}

export function uploadDocument(
  token: string,
  householdId: string,
  file: File,
  options: DocumentUploadOptions = {},
): Promise<HouseholdDocumentUpload> {
  const form = new FormData();
  form.set("file", file, file.name);
  if (options.title) form.set("title", options.title);
  if (options.docType) form.set("doc_type", options.docType);
  if (options.entityType && options.entityId) {
    form.set("entity_type", options.entityType);
    form.set("entity_id", options.entityId);
  }
  if (options.role) form.set("role", options.role);
  if (options.supersedesId) form.set("supersedes_id", options.supersedesId);
  return apiFetch<HouseholdDocumentUpload>("/v1/documents", {
    token,
    householdId,
    method: "POST",
    body: form,
  });
}

export function updateDocument(
  token: string,
  householdId: string,
  documentId: string,
  input: HouseholdDocumentUpdate,
): Promise<HouseholdDocumentDetail> {
  return apiFetch<HouseholdDocumentDetail>(`/v1/documents/${encodeURIComponent(documentId)}`, {
    token,
    householdId,
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteDocument(
  token: string,
  householdId: string,
  documentId: string,
): Promise<void> {
  return apiFetch<void>(`/v1/documents/${encodeURIComponent(documentId)}`, {
    token,
    householdId,
    method: "DELETE",
  });
}

export function reprocessDocument(
  token: string,
  householdId: string,
  documentId: string,
): Promise<HouseholdDocumentDetail> {
  return apiFetch<HouseholdDocumentDetail>(
    `/v1/documents/${encodeURIComponent(documentId)}/reprocess`,
    { token, householdId, method: "POST" },
  );
}

async function fetchBinary(token: string, householdId: string, path: string, failure: string) {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Household-Id": householdId },
    });
  } catch {
    throw new ApiError("Die API ist nicht erreichbar. Läuft der Backend-Dienst?", undefined, true);
  }
  if (!response.ok) throw new ApiError(failure, response.status);
  return response.blob();
}

/**
 * Original als Blob. Bewusst kein Link auf /v1/...: der Endpunkt verlangt
 * Bearer-Token und X-Household-Id, die ein Browser bei einer Navigation nicht
 * mitschickt.
 */
export function fetchDocumentFile(
  token: string,
  householdId: string,
  documentId: string,
  disposition: "inline" | "attachment" = "attachment",
): Promise<Blob> {
  return fetchBinary(
    token,
    householdId,
    `/v1/documents/${encodeURIComponent(documentId)}/download?disposition=${disposition}`,
    "Das Dokument konnte nicht geladen werden.",
  );
}

/** Seite als PNG (PDF gerendert, Bild gedreht und verkleinert). */
export function fetchDocumentPage(
  token: string,
  householdId: string,
  documentId: string,
  page: number,
): Promise<Blob> {
  return fetchBinary(
    token,
    householdId,
    `/v1/documents/${encodeURIComponent(documentId)}/pages/${page}`,
    "Die Seite konnte nicht geladen werden.",
  );
}

export function getDocumentPageText(
  token: string,
  householdId: string,
  documentId: string,
  page: number,
): Promise<HouseholdDocumentPageText> {
  return apiFetch<HouseholdDocumentPageText>(
    `/v1/documents/${encodeURIComponent(documentId)}/pages/${page}/text`,
    { token, householdId },
  );
}

export function createDocumentLink(
  token: string,
  householdId: string,
  documentId: string,
  input: { entity_type: EntityType; entity_id: string; role?: string | null },
): Promise<HouseholdDocumentLink> {
  return apiFetch<HouseholdDocumentLink>(
    `/v1/documents/${encodeURIComponent(documentId)}/links`,
    {
      token,
      householdId,
      method: "POST",
      body: JSON.stringify({
        entity_type: input.entity_type,
        entity_id: input.entity_id,
        ...(input.role ? { role: input.role } : {}),
      }),
    },
  );
}

export function deleteDocumentLink(
  token: string,
  householdId: string,
  documentId: string,
  linkId: string,
): Promise<void> {
  return apiFetch<void>(
    `/v1/documents/${encodeURIComponent(documentId)}/links/${encodeURIComponent(linkId)}`,
    { token, householdId, method: "DELETE" },
  );
}

/** Juengste Auslese; vor der ersten Verarbeitung `null` statt eines Fehlers. */
export async function getDocumentExtraction(
  token: string,
  householdId: string,
  documentId: string,
): Promise<HouseholdDocumentExtraction | null> {
  try {
    return await apiFetch<HouseholdDocumentExtraction>(
      `/v1/documents/${encodeURIComponent(documentId)}/extraction`,
      { token, householdId },
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function confirmDocumentExtraction(
  token: string,
  householdId: string,
  documentId: string,
  input: { doc_type?: DocType | null; fields: ContractFields },
): Promise<HouseholdDocumentExtraction> {
  return apiFetch<HouseholdDocumentExtraction>(
    `/v1/documents/${encodeURIComponent(documentId)}/extraction/confirm`,
    {
      token,
      householdId,
      method: "POST",
      body: JSON.stringify({
        ...(input.doc_type ? { doc_type: input.doc_type } : {}),
        fields: input.fields,
      }),
    },
  );
}
