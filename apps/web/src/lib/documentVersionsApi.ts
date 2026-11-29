import { apiFetch } from "./api";
import type { DocType } from "./documentsApi";

export interface DocumentVersionMeta {
  id: string;
  title: string;
  doc_type: DocType | null;
  document_date: string | null;
  page_count: number | null;
}

export interface DocumentVersionSuggestion extends DocumentVersionMeta {
  reason: "verified_identity" | "same_title_type";
}

export interface DocumentVersionSuggestions {
  candidates: DocumentVersionSuggestion[];
}

export interface DocumentComparisonSide {
  document: DocumentVersionMeta;
  page_number: number;
  page_available: boolean;
  truncated: boolean;
}

export interface DocumentTextChange {
  kind: "added" | "removed" | "changed";
  older_start_line: number;
  newer_start_line: number;
  older_lines: string[];
  newer_lines: string[];
}

export interface DocumentVersionComparison {
  older: DocumentComparisonSide;
  newer: DocumentComparisonSide;
  same_file_content: boolean;
  compared_text_identical: boolean;
  unchanged_lines: number;
  changes: DocumentTextChange[];
}

export function suggestDocumentVersions(token: string, householdId: string, documentId: string) {
  return apiFetch<DocumentVersionSuggestions>(
    `/v1/documents/versions/${encodeURIComponent(documentId)}/suggestions`,
    { token, householdId },
  );
}

export function compareDocumentVersions(
  token: string,
  householdId: string,
  olderId: string,
  newerId: string,
  olderPage: number,
  newerPage: number,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({
    older_id: olderId,
    newer_id: newerId,
    older_page: String(olderPage),
    newer_page: String(newerPage),
  });
  return apiFetch<DocumentVersionComparison>(`/v1/documents/versions/compare?${params}`, {
    token,
    householdId,
    signal,
  });
}
