/**
 * KI-Ablage im DMS: Schalter, Anfragen, Läufe, Journal und Rückgängig.
 *
 * Die Antworten werden defensiv gelesen: ein älterer Server oder ein
 * unerwartetes Feld führt zu leeren Werten statt zu einem Absturz.
 */
import { apiFetch } from "./api";
import {
  DOC_TYPE_LABEL,
  documentsQueryKey,
  type DocType,
  type DocumentAiFilingOutcome,
} from "./documentsApi";

export type DocumentFilingScope = "new" | "all";
export type DocumentAiRunOrigin = "auto" | "request" | "assistant";
export type DocumentAiRunStatus =
  "open" | "completed" | "failed" | "reverted" | "partially_reverted";
export type DocumentAiChangeKind =
  | "title"
  | "doc_type"
  | "document_date"
  | "tags_added"
  | "membership_added"
  | "membership_removed"
  | "collection_created"
  | "filed"
  | "duplicate_marked"
  | "revert";
export type DocumentAiRevertStatus = "applied" | "conflict" | "skipped";

export interface DocumentFilingSettings {
  enabled: boolean;
  scope: DocumentFilingScope;
  new_folder_share: number;
  enabled_at: string | null;
  /** Nur der Owner schaltet um. */
  can_change: boolean;
  /** Dokumente, die auf die Ablage warten. */
  pending: number;
  task_id: string | null;
}

export interface DocumentFilingRequest {
  document_ids?: string[];
  collection_id?: string;
  include_subfolders?: boolean;
  inbox?: boolean;
}

export interface DocumentFilingRequestResult {
  run_id: string | null;
  requested: number;
  task_id: string | null;
}

export interface DocumentAiChange {
  id: string;
  run_id: string;
  seq: number;
  kind: DocumentAiChangeKind;
  document_id: string | null;
  collection_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  created_at: string;
  revert_status: DocumentAiRevertStatus | null;
  reverts_change_id: string | null;
  /** Schon zurückgenommen (mit welchem Ergebnis)? */
  reverted: DocumentAiRevertStatus | null;
  document_title: string | null;
  collection_name: string | null;
}

export interface DocumentAiRun {
  id: string;
  origin: DocumentAiRunOrigin;
  status: DocumentAiRunStatus;
  model_name: string | null;
  counts: Record<string, number>;
  created_at: string;
  completed_at: string | null;
  reverted_at: string | null;
  change_count: number;
  open_change_count: number;
  document_count: number;
}

export interface DocumentAiRunDetail extends DocumentAiRun {
  changes: DocumentAiChange[];
}

export interface DocumentAiFilingState {
  outcome: string | null;
  reason: string | null;
  run_id: string | null;
  possible_duplicate_of: string | null;
  possible_duplicate_title: string | null;
  checked_at: string | null;
  changes: DocumentAiChange[];
  can_revert: boolean;
}

export interface DocumentAiRevertResult {
  applied: number;
  conflicts: number;
  skipped: number;
}

export interface DocumentMoveResult {
  moved: number;
  unchanged: number;
  skipped: { document_id: string; reason: string }[];
}

// ---------------------------------------------------------------------------
// Lesen (defensiv)
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>;

function record(value: unknown): Raw {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Raw) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function optionalOneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

const CHANGE_KINDS: readonly DocumentAiChangeKind[] = [
  "title",
  "doc_type",
  "document_date",
  "tags_added",
  "membership_added",
  "membership_removed",
  "collection_created",
  "filed",
  "duplicate_marked",
  "revert",
];
const REVERT_STATUSES: readonly DocumentAiRevertStatus[] = ["applied", "conflict", "skipped"];
const RUN_STATUSES: readonly DocumentAiRunStatus[] = [
  "open",
  "completed",
  "failed",
  "reverted",
  "partially_reverted",
];
const RUN_ORIGINS: readonly DocumentAiRunOrigin[] = ["auto", "request", "assistant"];

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseFilingSettings(value: unknown): DocumentFilingSettings {
  const raw = record(value);
  const share = typeof raw.new_folder_share === "number" ? raw.new_folder_share : 0.25;
  return {
    enabled: raw.enabled === true,
    scope: oneOf(raw.scope, ["new", "all"] as const, "new"),
    new_folder_share: Math.min(1, Math.max(0, share)),
    enabled_at: text(raw.enabled_at),
    can_change: raw.can_change === true,
    pending: count(raw.pending),
    task_id: text(raw.task_id),
  };
}

export function parseChange(value: unknown): DocumentAiChange | null {
  const raw = record(value);
  const id = text(raw.id);
  const kind = optionalOneOf(raw.kind, CHANGE_KINDS);
  if (!id || !kind) return null;
  return {
    id,
    run_id: text(raw.run_id) ?? "",
    seq: count(raw.seq),
    kind,
    document_id: text(raw.document_id),
    collection_id: text(raw.collection_id),
    before: jsonObject(raw.before),
    after: jsonObject(raw.after),
    created_at: text(raw.created_at) ?? "",
    revert_status: optionalOneOf(raw.revert_status, REVERT_STATUSES),
    reverts_change_id: text(raw.reverts_change_id),
    reverted: optionalOneOf(raw.reverted, REVERT_STATUSES),
    document_title: text(raw.document_title),
    collection_name: text(raw.collection_name),
  };
}

function parseChanges(value: unknown): DocumentAiChange[] {
  return Array.isArray(value)
    ? value.map(parseChange).filter((item): item is DocumentAiChange => item !== null)
    : [];
}

function parseCounts(value: unknown): Record<string, number> {
  const raw = record(value);
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
  );
}

export function parseRun(value: unknown): DocumentAiRun | null {
  const raw = record(value);
  const id = text(raw.id);
  if (!id) return null;
  return {
    id,
    origin: oneOf(raw.origin, RUN_ORIGINS, "auto"),
    status: oneOf(raw.status, RUN_STATUSES, "open"),
    model_name: text(raw.model_name),
    counts: parseCounts(raw.counts),
    created_at: text(raw.created_at) ?? "",
    completed_at: text(raw.completed_at),
    reverted_at: text(raw.reverted_at),
    change_count: count(raw.change_count),
    open_change_count: count(raw.open_change_count),
    document_count: count(raw.document_count),
  };
}

export function parseFilingState(value: unknown): DocumentAiFilingState {
  const raw = record(value);
  return {
    outcome: text(raw.outcome),
    reason: text(raw.reason),
    run_id: text(raw.run_id),
    possible_duplicate_of: text(raw.possible_duplicate_of),
    possible_duplicate_title: text(raw.possible_duplicate_title),
    checked_at: text(raw.checked_at),
    changes: parseChanges(raw.changes),
    can_revert: raw.can_revert === true,
  };
}

function parseRevert(value: unknown): DocumentAiRevertResult {
  const raw = record(value);
  return {
    applied: count(raw.applied),
    conflicts: count(raw.conflicts),
    skipped: count(raw.skipped),
  };
}

function parseRequestResult(value: unknown): DocumentFilingRequestResult {
  const raw = record(value);
  return { run_id: text(raw.run_id), requested: count(raw.requested), task_id: text(raw.task_id) };
}

// ---------------------------------------------------------------------------
// Abfrageschlüssel
// ---------------------------------------------------------------------------

export const filingSettingsQueryKey = (householdId: string) =>
  [...documentsQueryKey(householdId), "ai-filing", "settings"] as const;
export const filingRunsQueryKey = (householdId: string) =>
  [...documentsQueryKey(householdId), "ai-filing", "runs"] as const;
export const filingRunQueryKey = (householdId: string, runId: string) =>
  [...documentsQueryKey(householdId), "ai-filing", "run", runId] as const;
export const documentFilingQueryKey = (householdId: string, documentId: string) =>
  [...documentsQueryKey(householdId), "ai-filing", "document", documentId] as const;

// ---------------------------------------------------------------------------
// Abrufe
// ---------------------------------------------------------------------------

const BASE = "/v1/documents/ai-filing";

export async function getFilingSettings(
  token: string,
  householdId: string,
): Promise<DocumentFilingSettings> {
  return parseFilingSettings(await apiFetch<unknown>(`${BASE}/settings`, { token, householdId }));
}

export async function updateFilingSettings(
  token: string,
  householdId: string,
  input: { enabled?: boolean; scope?: DocumentFilingScope; new_folder_share?: number },
): Promise<DocumentFilingSettings> {
  return parseFilingSettings(
    await apiFetch<unknown>(`${BASE}/settings`, {
      token,
      householdId,
      method: "PUT",
      body: JSON.stringify(input),
    }),
  );
}

/** Schaltet die Ablage ein (Umfang: alle Dokumente) und arbeitet den Bestand ab. */
export async function startFilingCleanup(
  token: string,
  householdId: string,
): Promise<DocumentFilingRequestResult> {
  return parseRequestResult(
    await apiFetch<unknown>(`${BASE}/cleanup`, { token, householdId, method: "POST" }),
  );
}

export async function requestFiling(
  token: string,
  householdId: string,
  input: DocumentFilingRequest,
): Promise<DocumentFilingRequestResult> {
  return parseRequestResult(
    await apiFetch<unknown>(`${BASE}/requests`, {
      token,
      householdId,
      method: "POST",
      body: JSON.stringify(input),
    }),
  );
}

export async function listFilingRuns(
  token: string,
  householdId: string,
  limit = 20,
): Promise<DocumentAiRun[]> {
  const raw = record(
    await apiFetch<unknown>(`${BASE}/runs?limit=${limit}`, { token, householdId }),
  );
  return Array.isArray(raw.runs)
    ? raw.runs.map(parseRun).filter((item): item is DocumentAiRun => item !== null)
    : [];
}

export async function getFilingRun(
  token: string,
  householdId: string,
  runId: string,
): Promise<DocumentAiRunDetail | null> {
  const raw = await apiFetch<unknown>(`${BASE}/runs/${encodeURIComponent(runId)}`, {
    token,
    householdId,
  });
  const run = parseRun(raw);
  return run ? { ...run, changes: parseChanges(record(raw).changes) } : null;
}

export async function revertFilingRun(
  token: string,
  householdId: string,
  runId: string,
): Promise<DocumentAiRevertResult> {
  return parseRevert(
    await apiFetch<unknown>(`${BASE}/runs/${encodeURIComponent(runId)}/revert`, {
      token,
      householdId,
      method: "POST",
    }),
  );
}

function documentPath(documentId: string) {
  return `/v1/documents/${encodeURIComponent(documentId)}`;
}

export async function getDocumentFiling(
  token: string,
  householdId: string,
  documentId: string,
): Promise<DocumentAiFilingState> {
  return parseFilingState(
    await apiFetch<unknown>(`${documentPath(documentId)}/ai-filing`, { token, householdId }),
  );
}

export async function revertDocumentFiling(
  token: string,
  householdId: string,
  documentId: string,
): Promise<DocumentAiRevertResult> {
  return parseRevert(
    await apiFetch<unknown>(`${documentPath(documentId)}/ai-filing/revert`, {
      token,
      householdId,
      method: "POST",
    }),
  );
}

/** Nimmt die Duplikat-Markierung zurück; das Paar wird danach nie wieder markiert. */
export async function markNotDuplicate(
  token: string,
  householdId: string,
  documentId: string,
): Promise<DocumentAiRevertResult> {
  return parseRevert(
    await apiFetch<unknown>(`${documentPath(documentId)}/not-duplicate`, {
      token,
      householdId,
      method: "POST",
    }),
  );
}

export async function moveDocuments(
  token: string,
  householdId: string,
  input: { document_ids: string[]; collection_id: string; from_collection_id?: string | null },
): Promise<DocumentMoveResult> {
  const raw = record(
    await apiFetch<unknown>("/v1/documents/organize/move", {
      token,
      householdId,
      method: "POST",
      body: JSON.stringify(input),
    }),
  );
  return {
    moved: count(raw.moved),
    unchanged: count(raw.unchanged),
    skipped: Array.isArray(raw.skipped)
      ? raw.skipped
          .map((item) => record(item))
          .map((item) => ({
            document_id: text(item.document_id) ?? "",
            reason: text(item.reason) ?? "",
          }))
          .filter((item) => item.document_id)
      : [],
  };
}

// ---------------------------------------------------------------------------
// Anzeige
// ---------------------------------------------------------------------------

/** Ein Satz je Änderung, aus den gespeicherten Werten (keine Modelltexte). */
export function describeChange(change: DocumentAiChange): string {
  const after = change.after ?? {};
  const before = change.before ?? {};
  const value = (source: Record<string, unknown>, key: string) => {
    const raw = source[key];
    return typeof raw === "string" ? raw : null;
  };
  switch (change.kind) {
    case "title":
      return `Titel „${value(before, "title") ?? "–"}“ → „${value(after, "title") ?? "–"}“`;
    case "doc_type": {
      const type = value(after, "doc_type");
      return `Typ ${type ? (DOC_TYPE_LABEL[type as DocType] ?? type) : "gesetzt"}`;
    }
    case "document_date":
      return `Datum ${value(after, "document_date") ?? "gesetzt"}`;
    case "tags_added": {
      const tags = Array.isArray(after.tags) ? after.tags.filter((t) => typeof t === "string") : [];
      return tags.length ? `Tags ${tags.join(", ")}` : "Tags ergänzt";
    }
    case "membership_added":
      return `In Akte „${change.collection_name ?? "unbekannt"}“ einsortiert`;
    case "membership_removed":
      return `Aus Akte „${change.collection_name ?? "unbekannt"}“ genommen`;
    case "collection_created":
      return `Neue Akte „${change.collection_name ?? value(after, "name") ?? "unbekannt"}“`;
    case "filed":
      return "Aus dem Posteingang abgelegt";
    case "duplicate_marked":
      return "Als Duplikat ausgeblendet";
    case "revert":
      return "Zurückgenommen";
  }
}

export const RUN_STATUS_LABEL: Record<DocumentAiRunStatus, string> = {
  open: "läuft",
  completed: "fertig",
  failed: "fehlgeschlagen",
  reverted: "zurückgenommen",
  partially_reverted: "teilweise zurückgenommen",
};

export const RUN_ORIGIN_LABEL: Record<DocumentAiRunOrigin, string> = {
  auto: "automatisch",
  request: "angefragt",
  assistant: "über Thea",
};

export function revertSummary(result: DocumentAiRevertResult): string {
  const parts = [`${result.applied} zurückgenommen`];
  if (result.conflicts)
    parts.push(
      `${result.conflicts} ${result.conflicts === 1 ? "blieb" : "blieben"}, weil inzwischen geändert`,
    );
  if (result.skipped) parts.push(`${result.skipped} übersprungen`);
  return `${parts.join(", ")}.`;
}

/** Kurzer Stand der KI-Ablage eines Dokuments (Chip in der Detailansicht). */
export const AI_FILING_OUTCOME_LABEL: Record<DocumentAiFilingOutcome, string> = {
  requested: "Wartet auf die KI-Ablage",
  applied: "Von der KI bearbeitet",
  no_change: "KI-Ablage: nichts zu ändern",
  skipped: "KI-Ablage übersprungen",
  failed: "KI-Ablage fehlgeschlagen",
  reverted: "KI-Änderungen zurückgenommen",
};

/** Gründe, aus denen die Ablage ein Dokument übersprungen hat (organize._skip_reason). */
export const AI_FILING_REASON_LABEL: Record<string, string> = {
  not_ready: "Das Dokument war noch nicht fertig gelesen.",
  health_suggestion_open:
    "Ein möglicher Gesundheitsbeleg wartet noch auf deine Entscheidung im Eingang.",
  duplicate: "Das Dokument ist ein Duplikat.",
  filed_by_user: "Du hattest das Dokument schon selbst abgelegt; die KI hat es nicht umsortiert.",
};

/** Wie eine Änderung zurückgenommen wurde (Markierung in Journal-Listen). */
export const REVERT_MARK_LABEL: Record<DocumentAiRevertStatus, string> = {
  applied: "zurückgenommen",
  conflict: "blieb, weil inzwischen geändert",
  skipped: "übersprungen",
};

export const FILING_SCOPE_LABEL: Record<DocumentFilingScope, string> = {
  new: "Nur neue Dokumente",
  all: "Alle Dokumente",
};

/** "1 Dokument" / "3 Dokumente". */
export function documentCountLabel(value: number): string {
  return `${value} ${value === 1 ? "Dokument" : "Dokumente"}`;
}

/** Rückmeldung, nachdem Dokumente bei der KI-Ablage angefragt wurden. */
export function requestSummary(result: DocumentFilingRequestResult): string {
  if (result.requested > 0) {
    return `${documentCountLabel(result.requested)} an die KI-Ablage übergeben.`;
  }
  return "Nichts zum Ablegen: Die KI nimmt nur fertig gelesene Dokumente, die keine Duplikate sind.";
}

/**
 * Zähler eines Laufs (counts) oder einer Aufgabe (result_summary) als Satzteil,
 * z. B. "12 gelesen, 8 geändert, 2 Duplikate, 1 neue Akte". null, wenn nichts
 * Zählbares darin steht.
 */
export function describeFilingCounts(
  counts: Record<string, unknown> | null | undefined,
): string | null {
  const raw = record(counts);
  const value = (key: string) => count(raw[key]);
  const parts: string[] = [];
  if (value("processed")) parts.push(`${value("processed")} gelesen`);
  else if (value("requested")) parts.push(`${value("requested")} angefragt`);
  if (value("applied")) parts.push(`${value("applied")} geändert`);
  if (value("no_change")) parts.push(`${value("no_change")} ohne Änderung`);
  if (value("duplicates"))
    parts.push(`${value("duplicates")} ${value("duplicates") === 1 ? "Duplikat" : "Duplikate"}`);
  if (value("folders_created"))
    parts.push(
      `${value("folders_created")} ${value("folders_created") === 1 ? "neue Akte" : "neue Akten"}`,
    );
  if (value("skipped")) parts.push(`${value("skipped")} übersprungen`);
  if (value("failed")) parts.push(`${value("failed")} fehlgeschlagen`);
  return parts.length ? parts.join(", ") : null;
}
