import { ApiError, apiFetch } from "./api";

export type PassageMode = "lexical" | "hybrid";
export interface DocumentPassageHit {
  document_id: string;
  title: string;
  page: number;
  snippet: string;
  document_date: string | null;
  is_superseded: boolean;
  source: "lexical" | "semantic" | "both";
}

export interface DocumentPassageResults {
  items: DocumentPassageHit[];
  mode: PassageMode;
  semantic_status: "not_requested" | "not_configured" | "used" | "empty" | "unavailable";
  scan_capped: boolean;
  offset: number;
  has_more: boolean;
}

export interface DocumentEmbeddingStatus {
  configured: boolean;
  eligible_pages: number;
  indexed_pages: number;
  oversized_pages: number;
}

export interface DocumentEmbeddingIndexResult {
  indexed_pages: number;
  indexed_passages: number;
  skipped_changed_pages: number;
  has_more: boolean;
}

export function findPassages(
  token: string,
  householdId: string,
  q: string,
  collectionId: string | null,
  mode: PassageMode,
  offset: number,
  signal?: AbortSignal,
): Promise<DocumentPassageResults> {
  const params = new URLSearchParams({ q, mode, offset: String(offset), limit: "12" });
  if (collectionId) params.set("collection_id", collectionId);
  return apiFetch<DocumentPassageResults>(`/v1/documents/passages?${params}`, {
    token,
    householdId,
    signal,
  });
}

export function documentEmbeddingStatus(
  token: string,
  householdId: string,
  collectionId: string | null,
  signal?: AbortSignal,
): Promise<DocumentEmbeddingStatus> {
  const params = new URLSearchParams();
  if (collectionId) params.set("collection_id", collectionId);
  return apiFetch<DocumentEmbeddingStatus>(
    `/v1/documents/passages/status${params.size ? `?${params}` : ""}`,
    { token, householdId, signal },
  );
}

export function indexDocumentPassages(
  token: string,
  householdId: string,
  collectionId: string | null,
): Promise<DocumentEmbeddingIndexResult> {
  return apiFetch<DocumentEmbeddingIndexResult>("/v1/documents/passages/index", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ collection_id: collectionId, pages: 4 }),
  });
}

export function clearDocumentPassages(
  token: string,
  householdId: string,
  collectionId: string | null,
): Promise<void> {
  const params = new URLSearchParams();
  if (collectionId) params.set("collection_id", collectionId);
  return apiFetch<void>(`/v1/documents/passages/index${params.size ? `?${params}` : ""}`, {
    token,
    householdId,
    method: "DELETE",
  });
}

export function passageErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detail === "document_embeddings_not_configured")
      return "Der lokale Embedding-Dienst wurde noch nicht eingerichtet.";
    if (error.detail === "document_embeddings_unavailable")
      return "Der lokale Embedding-Dienst antwortet nicht. Die Volltextsuche bleibt verfügbar.";
    if (error.status === 404) return "Diese Akte ist nicht mehr verfügbar.";
    return error.message;
  }
  return "Die Wissenssuche ist momentan nicht verfügbar.";
}
