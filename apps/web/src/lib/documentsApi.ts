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
export type DocumentSort =
  | "uploaded_desc"
  | "uploaded_asc"
  | "document_date_desc"
  | "document_date_asc"
  | "title_asc"
  | "title_desc";
export type DocumentLinkState = "linked" | "unlinked";
export type DocumentReviewState = "inbox" | "filed";
export type EntityType =
  | "contract"
  | "transaction"
  | "insurance_policy"
  | "insurance_claim"
  | "asset"
  | "project"
  | "debt"
  | "dish"
  | "funding_program_version";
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
  tags: string[];
  supersedes_id: string | null;
  uploaded_by: string | null;
  processed_at: string | null;
  filed_at: string | null;
  created_at: string;
  updated_at: string;
  is_superseded: boolean;
  link_count: number;
  /** Gesundheitsbeleg dieser Person: nur mit Gesundheitsfreigabe sichtbar (auch für Thea und die KI). */
  health_person_id?: string | null;
  health_person_name?: string | null;
  /** Möglicher Gesundheitsbeleg – der Nutzer entscheidet im Eingang. */
  health_suggested?: boolean;
  health_suggested_person_id?: string | null;
  /** Belegart laut Erkennung, z. B. benefit_statement oder invoice. */
  health_document_type?: string | null;
  /** Erstattungsbeleg zu diesem Dokument, falls es dort geführt wird. */
  reimbursement_document_id?: string | null;
  /** false: nur lesbar (Gesundheitsbeleg ohne Verwaltungsfreigabe). */
  can_edit?: boolean;
  /** Wer den Titel gesetzt hat; null bei älteren Dokumenten. */
  title_source?: DocumentTitleSource | null;
  document_date_source?: DocTypeSource | null;
  /** Duplikat dieses Originals (in Listen ausgeblendet). Titel null = Original unsichtbar. */
  duplicate_of_id?: string | null;
  duplicate_of_title?: string | null;
  /** Stand der KI-Ablage für dieses Dokument. */
  ai_filing?: DocumentAiFilingOutcome | null;
}

export type DocumentTitleSource = "file" | "user" | "model";
export type DocumentAiFilingOutcome =
  "requested" | "applied" | "no_change" | "skipped" | "failed" | "reverted";
/** Duplikate: ausblenden (Standard), nur Duplikate oder alles. */
export type DocumentDuplicates = "hide" | "only" | "include";

/** Allgemeine Dokumente, Gesundheitsbelege (samt Vorschlägen) oder alle. */
export type DocumentArea = "all" | "general" | "health";

export const HEALTH_DOCUMENT_TYPE_LABELS: Record<string, string> = {
  benefit_statement: "Leistungsabrechnung",
  invoice: "Arztrechnung",
  prescription: "Rezept",
  submission_receipt: "Einreichung",
  request_for_documents: "Nachforderung",
};

export function isHealthDocument(document: Pick<HouseholdDocument, "health_person_id">): boolean {
  return Boolean(document.health_person_id);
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

export interface HouseholdDocumentSummary {
  total: number;
  inbox: number;
  inbox_ready: number;
  inbox_waiting: number;
  inbox_failed: number;
  failed: number;
  /** Offene Vorschläge „möglicher Gesundheitsbeleg“. */
  health_suggested?: number;
  /** Ausgeblendete Duplikate. */
  duplicates?: number;
}

export type DocumentCollectionKind = "manual" | "smart";
export type DocumentCollectionOrigin = "user" | "ai" | "migration";

/** Höchste Tiefe des Akten-Baums (wie COLLECTION_MAX_DEPTH im Server). */
export const COLLECTION_MAX_DEPTH = 6;

export interface DocumentCollectionPathItem {
  id: string;
  name: string;
}

/** Virtuelle Akte; Originaldateien bleiben unabhängig von der Zugehörigkeit.
 * Manuelle Akten können Unterakten haben; eine private Akte (health_person_id)
 * ist nur mit Gesundheitsfreigabe sichtbar und nimmt nur Belege dieser Person auf. */
export interface DocumentCollection {
  id: string;
  name: string;
  description: string | null;
  kind: DocumentCollectionKind;
  tag: string | null;
  doc_type: DocType | null;
  query: string | null;
  /** Direkte Dokumente. */
  document_count: number;
  created_at: string;
  updated_at: string;
  parent_id?: string | null;
  health_person_id?: string | null;
  health_person_name?: string | null;
  reimbursement_source?: boolean;
  payer_name?: string | null;
  origin?: DocumentCollectionOrigin;
  /** Dokumente samt Unterakten (ohne Duplikate). */
  total_count?: number;
  child_count?: number;
  /** Vorfahren von oben nach unten, ohne die Akte selbst. */
  path?: DocumentCollectionPathItem[];
}

export interface DocumentCollectionUpdate {
  name?: string;
  description?: string | null;
  tag?: string | null;
  doc_type?: DocType | null;
  query?: string | null;
  /** Kostenträgerfilter, nur in privaten intelligenten Akten. */
  payer_name?: string | null;
  /** null verschiebt auf die oberste Ebene. */
  parent_id?: string | null;
  reimbursement_source?: boolean;
}

export interface DocumentCollectionCreate extends DocumentCollectionUpdate {
  name: string;
  kind: DocumentCollectionKind;
  /** Nur beim Anlegen; Unterakten erben die Person. */
  health_person_id?: string | null;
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
  /** Für versionierte Förderprogramme: ID des zugehörigen Programms. */
  entity_parent_id?: string | null;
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
  tags?: string[];
  supersedes_id?: string | null;
}

export interface DocumentMetadataSuggestion {
  title: string | null;
  doc_type: DocType | null;
  document_date: string | null;
  tags: string[];
}

export interface DocumentFilingSuggestions {
  title: string | null;
  tags: string[];
  link: {
    entity_type: "contract" | "insurance_policy" | "transaction";
    entity_id: string;
    entity_label: string;
    reason: "policy_number" | "provider" | "invoice_match";
  } | null;
  collections?: {
    collection_id: string;
    collection_name: string;
    reason: "tag" | "title" | "text" | "rule";
  }[];
  /** Möglicher Gesundheitsbeleg: nur Personen, deren Belege man verwalten darf. */
  health_person?: {
    person_id: string | null;
    candidates: { person_id: string; display_name: string }[];
    document_type: string | null;
  } | null;
}

export interface DocumentReviewChanges {
  expected_updated_at: string;
  title?: string;
  add_tags?: string[];
  link?: { entity_type: EntityType; entity_id: string };
  collection_ids?: string[];
  /** Nur auf ausdrückliche Auswahl: als Gesundheitsbeleg dieser Person ablegen. */
  health_person_id?: string;
}

export interface DocumentReviewInput {
  document_ids: string[];
  state: DocumentReviewState;
  changes?: DocumentReviewChanges;
}

export interface DocumentReviewResult {
  items: {
    id: string;
    filed_at: string | null;
    updated_at: string;
    title: string;
    tags: string[];
  }[];
}

export const DOCUMENT_TAG_LIMIT = 20;
export const DOCUMENT_TAG_LENGTH = 48;
export const DOCUMENT_REVIEW_BATCH_LIMIT = 100;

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

/** Was der Upload des Haushalts-DMS annimmt (Dateiauswahl im Browser). */
export const DOCUMENT_ACCEPT = ".pdf,application/pdf,image/jpeg,image/png";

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
export const FIELD_DOC_TYPES: ReadonlySet<DocType> = new Set([
  "contract",
  "price_change",
  "policy",
]);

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
  "dish",
  "funding_program_version",
];

export const ENTITY_TYPE_LABEL: Record<EntityType, string> = {
  contract: "Vertrag",
  transaction: "Buchung",
  insurance_policy: "Police",
  insurance_claim: "Schadenfall",
  asset: "Vermögen / Verbindlichkeit",
  project: "Vorhaben",
  debt: "Kredit",
  dish: "Gericht / Rezept",
  funding_program_version: "Förderprogramm-Version",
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
export function entityPath(
  entityType: EntityType,
  entityId: string,
  entityParentId?: string | null,
): string {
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
      return `/vorhaben/${id}?tab=dokumente`;
    case "asset":
      return `/vermoegen?asset_id=${id}`;
    case "debt":
      return `/schulden?debt_plan_id=${id}`;
    case "dish":
      return `/lebensmittel?dish_id=${id}`;
    case "funding_program_version":
      return entityParentId
        ? `/foerderungen?program_id=${encodeURIComponent(entityParentId)}&version_id=${id}`
        : "/foerderungen";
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
  household_document_no_readable_text: "In diesem Dokument wurde kein Text erkannt.",
  household_document_processing: "Das Dokument wird gerade verarbeitet.",
  household_document_fields_not_applicable: "Für diesen Dokumenttyp gibt es keine Vertragsfelder.",
  household_document_link_target_not_found: "Das Ziel der Verknüpfung wurde nicht gefunden.",
  household_document_link_incomplete: "Für den Filter fehlt das verknüpfte Objekt.",
  household_document_extraction_not_found: "Für dieses Dokument liegt noch keine Auslese vor.",
  household_document_page_not_found: "Diese Seite gibt es nicht.",
  household_document_not_finished: "Mindestens ein Dokument wird noch gelesen. Bitte warte kurz.",
  household_document_review_conflict:
    "Das Dokument wurde inzwischen geändert. Bitte prüfe die aktuellen Vorschläge.",
  household_document_tags_full: "Es sind bereits zu viele Tags vorhanden. Bitte prüfe die Auswahl.",
  household_document_collection_not_found: "Die Akte wurde nicht gefunden.",
  household_document_collection_kind_immutable:
    "Die Art der Akte lässt sich nachträglich nicht ändern.",
  household_document_collection_invalid_filters:
    "Eine intelligente Akte benötigt mindestens ein Filterkriterium.",
  household_document_collection_smart_membership:
    "Diese Akte wird über Filter automatisch befüllt.",
  household_document_collection_cycle: "Eine Akte kann nicht in sich selbst liegen.",
  household_document_collection_depth: `Akten lassen sich höchstens ${COLLECTION_MAX_DEPTH} Ebenen tief schachteln.`,
  household_document_collection_parent_invalid:
    "Unterakten gibt es nur in eigenen (manuellen) Akten.",
  household_document_collection_scope: "Eine private Akte nimmt nur Belege ihrer Person auf.",
  household_document_collection_scope_locked:
    "Die Sichtbarkeit lässt sich nur bei einer leeren Akte ohne Unterakten ändern.",
  collection_scope_mismatch:
    "Das Dokument gehört zu keiner oder einer anderen Person als diese private Akte.",
  reimbursement_source_forbidden:
    "Quellen für Erstattungen legt der Owner fest oder wer alle Personen verwalten darf.",
  document_filing_owner_only: "Die KI-Ablage schaltet nur der Owner des Haushalts um.",
  household_document_not_duplicate: "Dieses Dokument ist nicht als Duplikat markiert.",
  household_document_read_only:
    "Dieses Dokument darfst du nur ansehen. Für Gesundheitsbelege braucht es die Verwaltungsfreigabe der Person.",
  household_document_health_restricted:
    "Aus Gesundheitsbelegen lassen sich keine Rezepte übernehmen.",
  household_document_in_reimbursements:
    "Der Beleg liegt noch in Erstattungen. Entferne ihn dort zuerst.",
  household_document_no_health_suggestion: "Für dieses Dokument liegt kein Vorschlag mehr vor.",
  health_person_not_manageable: "Belege dieser Person darfst du nicht verwalten.",
  insured_person_not_found: "Die versicherte Person wurde nicht gefunden.",
  health_document_page_limit: "Erstattungen liest höchstens 120 Seiten. Bitte die Datei aufteilen.",
  household_document_health_person_conflict:
    "Das Dokument gehört bereits zu einer anderen versicherten Person.",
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

export const documentsQueryKey = (householdId: string) =>
  ["household-documents", householdId] as const;

export const documentListQueryKey = (householdId: string, params: DocumentListParams) =>
  [...documentsQueryKey(householdId), "list", params] as const;

export const documentTagsQueryKey = (householdId: string) =>
  [...documentsQueryKey(householdId), "tags"] as const;

export const documentCollectionsQueryKey = (householdId: string, documentId?: string) =>
  [...documentsQueryKey(householdId), "collections", documentId ?? "all"] as const;

export const documentSummaryQueryKey = (householdId: string) =>
  [...documentsQueryKey(householdId), "summary"] as const;

export const documentFilingSuggestionsQueryKey = (
  householdId: string,
  documentId: string,
  revision: string,
) => [...documentsQueryKey(householdId), "filing-suggestions", documentId, revision] as const;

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
  sort?: DocumentSort;
  tag?: string;
  linkState?: DocumentLinkState;
  reviewState?: DocumentReviewState;
  entityType?: EntityType | null;
  entityId?: string | null;
  collectionId?: string | null;
  /** Mit Akte: Unterakten einbeziehen (Standard true). */
  includeSubfolders?: boolean;
  duplicates?: DocumentDuplicates;
  area?: DocumentArea;
  limit?: number;
  offset?: number;
}

export function listDocuments(
  token: string,
  householdId: string,
  params: DocumentListParams = {},
  signal?: AbortSignal,
): Promise<HouseholdDocumentList> {
  const query = new URLSearchParams();
  if (params.q) query.set("q", params.q);
  if (params.docType) query.set("doc_type", params.docType);
  if (params.status) query.set("status", params.status);
  if (params.sort) query.set("sort", params.sort);
  if (params.tag) query.set("tag", params.tag);
  if (params.linkState) query.set("link_state", params.linkState);
  if (params.reviewState) query.set("review_state", params.reviewState);
  if (params.collectionId) {
    query.set("collection_id", params.collectionId);
    if (params.includeSubfolders === false) query.set("include_subfolders", "false");
  }
  if (params.duplicates && params.duplicates !== "hide") query.set("duplicates", params.duplicates);
  if (params.area && params.area !== "all") query.set("area", params.area);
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
    signal,
  });
}

export function listDocumentTags(token: string, householdId: string): Promise<string[]> {
  return apiFetch<string[]>("/v1/documents/tags", { token, householdId });
}

const COLLECTIONS_PATH = "/v1/documents/collections";

export function listDocumentCollections(
  token: string,
  householdId: string,
  documentId?: string,
): Promise<DocumentCollection[]> {
  const suffix = documentId ? `?document_id=${encodeURIComponent(documentId)}` : "";
  return apiFetch<DocumentCollection[]>(`${COLLECTIONS_PATH}${suffix}`, { token, householdId });
}

export function createDocumentCollection(
  token: string,
  householdId: string,
  input: DocumentCollectionCreate,
): Promise<DocumentCollection> {
  return apiFetch<DocumentCollection>(COLLECTIONS_PATH, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
  });
}

function collectionPath(collectionId: string) {
  return `${COLLECTIONS_PATH}/${encodeURIComponent(collectionId)}`;
}

export function updateDocumentCollection(
  token: string,
  householdId: string,
  collectionId: string,
  input: DocumentCollectionUpdate,
): Promise<DocumentCollection> {
  return apiFetch<DocumentCollection>(collectionPath(collectionId), {
    token,
    householdId,
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteDocumentCollection(
  token: string,
  householdId: string,
  collectionId: string,
  options: { recursive?: boolean } = {},
): Promise<void> {
  const suffix = options.recursive ? "?recursive=true" : "";
  return apiFetch<void>(`${collectionPath(collectionId)}${suffix}`, {
    token,
    householdId,
    method: "DELETE",
  });
}

/** Setzt alle Quellakten für Erstattungen in einem Schritt (nur manuelle Akten). */
export function setReimbursementSources(
  token: string,
  householdId: string,
  collectionIds: string[],
): Promise<DocumentCollection[]> {
  return apiFetch<DocumentCollection[]>(`${COLLECTIONS_PATH}/reimbursement-sources`, {
    token,
    householdId,
    method: "PUT",
    body: JSON.stringify({ collection_ids: collectionIds }),
  });
}

export function addDocumentToCollection(
  token: string,
  householdId: string,
  collectionId: string,
  documentId: string,
  options: { assignPerson?: boolean } = {},
): Promise<void> {
  const suffix = options.assignPerson ? "?assign_person=true" : "";
  return apiFetch<void>(
    `${collectionPath(collectionId)}/documents/${encodeURIComponent(documentId)}${suffix}`,
    {
      token,
      householdId,
      method: "PUT",
    },
  );
}

export function removeDocumentFromCollection(
  token: string,
  householdId: string,
  collectionId: string,
  documentId: string,
): Promise<void> {
  return apiFetch<void>(
    `${collectionPath(collectionId)}/documents/${encodeURIComponent(documentId)}`,
    {
      token,
      householdId,
      method: "DELETE",
    },
  );
}

export function getDocumentSummary(
  token: string,
  householdId: string,
): Promise<HouseholdDocumentSummary> {
  return apiFetch<HouseholdDocumentSummary>("/v1/documents/summary", { token, householdId });
}

export function getDocumentFilingSuggestions(
  token: string,
  householdId: string,
  documentId: string,
): Promise<DocumentFilingSuggestions> {
  return apiFetch<DocumentFilingSuggestions>(
    `/v1/documents/${encodeURIComponent(documentId)}/filing-suggestions`,
    { token, householdId },
  );
}

export function reviewDocuments(
  token: string,
  householdId: string,
  input: DocumentReviewInput,
): Promise<DocumentReviewResult> {
  return apiFetch<DocumentReviewResult>("/v1/documents/review", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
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
  /** Direkt in diese (manuelle) Akte hochladen, in derselben Transaktion. */
  collectionId?: string | null;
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
  if (options.collectionId) form.set("collection_id", options.collectionId);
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

export function suggestDocumentMetadata(
  token: string,
  householdId: string,
  documentId: string,
): Promise<DocumentMetadataSuggestion> {
  return apiFetch<DocumentMetadataSuggestion>(
    `/v1/documents/${encodeURIComponent(documentId)}/metadata/suggest`,
    { token, householdId, method: "POST" },
  );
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

/** Als Gesundheitsbeleg einer Person zuordnen; der Beleg wird privat und in Erstattungen geführt. */
export function assignHealthPerson(
  token: string,
  householdId: string,
  documentId: string,
  personId: string,
): Promise<HouseholdDocumentDetail> {
  return apiFetch<HouseholdDocumentDetail>(
    `/v1/documents/${encodeURIComponent(documentId)}/health-person`,
    { token, householdId, method: "PUT", body: JSON.stringify({ person_id: personId }) },
  );
}

/** Zuordnung aufheben; scheitert (409), solange der Beleg in Erstattungen liegt. */
export function unassignHealthPerson(
  token: string,
  householdId: string,
  documentId: string,
): Promise<HouseholdDocumentDetail> {
  return apiFetch<HouseholdDocumentDetail>(
    `/v1/documents/${encodeURIComponent(documentId)}/health-person`,
    { token, householdId, method: "DELETE" },
  );
}

/** „Kein Gesundheitsbeleg“: Vorschlag ablehnen. */
export function dismissHealthSuggestion(
  token: string,
  householdId: string,
  documentId: string,
): Promise<HouseholdDocumentDetail> {
  return apiFetch<HouseholdDocumentDetail>(
    `/v1/documents/${encodeURIComponent(documentId)}/health-suggestion`,
    { token, householdId, method: "DELETE" },
  );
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

async function fetchBinary(
  token: string,
  householdId: string,
  path: string,
  failure: string,
  signal?: AbortSignal,
) {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Household-Id": householdId },
      signal,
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
  options?: { maxEdge?: number; signal?: AbortSignal },
): Promise<Blob> {
  return fetchBinary(
    token,
    householdId,
    `/v1/documents/${encodeURIComponent(documentId)}/pages/${page}${options?.maxEdge ? `?max_edge=${options.maxEdge}` : ""}`,
    "Die Seite konnte nicht geladen werden.",
    options?.signal,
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
  return apiFetch<HouseholdDocumentLink>(`/v1/documents/${encodeURIComponent(documentId)}/links`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({
      entity_type: input.entity_type,
      entity_id: input.entity_id,
      ...(input.role ? { role: input.role } : {}),
    }),
  });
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
