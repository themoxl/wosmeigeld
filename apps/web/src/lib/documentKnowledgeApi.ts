import { ApiError, apiFetch } from "./api";
import { documentErrorMessage, type HouseholdDocumentDetail } from "./documentsApi";

export const KNOWLEDGE_TEXT_LIMIT = 40_000;

export interface KnowledgeDocumentCreate {
  title: string;
  text: string;
  source_url?: string;
  source_date?: string;
  collection_id?: string;
}

export interface KnowledgeDocumentResult {
  document: HouseholdDocumentDetail;
  reused: boolean;
}

export function captureKnowledgeDocument(
  token: string,
  householdId: string,
  payload: KnowledgeDocumentCreate,
): Promise<KnowledgeDocumentResult> {
  return apiFetch<KnowledgeDocumentResult>("/v1/documents/knowledge", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function knowledgeDocumentErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detail === "knowledge_document_unsupported_characters")
      return "Einige Sonderzeichen (z. B. Emojis) können im PDF nicht sicher dargestellt werden. Bitte entferne sie; der Text wurde nicht gespeichert.";
    if (error.detail === "knowledge_document_page_limit")
      return "Der Text benötigt zu viele PDF-Seiten. Teile ihn in kleinere Notizen auf.";
    if (error.status === 422 && !error.detail) return "Bitte prüfe Titel, Text, Datum und URL.";
  }
  return documentErrorMessage(error);
}
