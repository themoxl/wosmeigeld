import { apiFetch } from "./api";
import { documentsQueryKey } from "./documentsApi";

export type DocumentHistoryEventType =
  | "document_created"
  | "document_updated"
  | "document_deleted"
  | "link_added"
  | "link_removed"
  | "link_changed"
  | "collection_added"
  | "collection_removed"
  | "collection_changed"
  | "reminder_created"
  | "reminder_updated"
  | "reminder_deleted";

export interface DocumentHistoryFacts {
  fields: string[];
  status_before: string | null;
  status_after: string | null;
  filed_before: boolean | null;
  filed_after: boolean | null;
  doc_type_before: string | null;
  doc_type_after: string | null;
  date_before: string | null;
  date_after: string | null;
  target_type: string | null;
  target_id: string | null;
  previous_target_type: string | null;
  previous_target_id: string | null;
  collection_id: string | null;
  previous_collection_id: string | null;
  reminder_id: string | null;
  reminder_kind: string | null;
}

export interface DocumentHistoryEvent {
  id: string;
  document_id: string;
  actor_user_id: string | null;
  event: DocumentHistoryEventType;
  facts: DocumentHistoryFacts;
  created_at: string;
}

export interface DocumentHistoryList {
  items: DocumentHistoryEvent[];
  total: number;
  limit: number;
  offset: number;
}

export const documentHistoryQueryKey = (householdId: string) =>
  [...documentsQueryKey(householdId), "history"] as const;

export function listDocumentHistory(
  token: string,
  householdId: string,
  documentId: string,
  limit = 20,
  offset = 0,
) {
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  return apiFetch<DocumentHistoryList>(
    `/v1/documents/history/${encodeURIComponent(documentId)}?${query}`,
    { token, householdId },
  );
}
