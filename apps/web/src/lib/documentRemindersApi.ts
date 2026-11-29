import { ApiError, apiFetch } from "./api";
import { documentErrorMessage, documentsQueryKey } from "./documentsApi";

export type ReminderKind =
  "payment" | "cancellation" | "warranty" | "validity" | "submission" | "other";
export type ReminderStatus = "open" | "done" | "dismissed";

export const REMINDER_KIND_LABEL: Record<ReminderKind, string> = {
  payment: "Zahlung",
  cancellation: "Kündigung",
  warranty: "Garantie / Gewährleistung",
  validity: "Gültigkeit",
  submission: "Einreichung / Frist",
  other: "Sonstiges",
};
export const REMINDER_STATUS_LABEL: Record<ReminderStatus, string> = {
  open: "Offen",
  done: "Erledigt",
  dismissed: "Verworfen",
};

export interface DocumentReminderProposal {
  key: string;
  title: string;
  kind: ReminderKind;
  due_on: string;
  source_page: number;
  source_quote: string;
}

export interface DocumentReminder {
  id: string;
  document_id: string;
  document_title: string;
  title: string;
  kind: ReminderKind;
  status: ReminderStatus;
  due_on: string;
  note: string | null;
  source: "manual" | "ocr";
  source_page: number | null;
  source_quote: string | null;
  created_at: string;
  updated_at: string;
}

export interface DocumentReminderList {
  items: DocumentReminder[];
  total: number;
  overdue_count: number;
  upcoming_count: number;
  today: string;
  until: string | null;
}

export interface DocumentReminderListParams {
  documentId?: string;
  status?: ReminderStatus;
  until?: string;
  limit?: number;
  offset?: number;
}

export interface DocumentReminderCreate {
  document_id: string;
  title: string;
  kind: ReminderKind;
  due_on: string;
  note?: string | null;
}

const PATH = "/v1/documents/reminders";

export const documentRemindersQueryKey = (householdId: string) =>
  [...documentsQueryKey(householdId), "reminders"] as const;

export function listDocumentReminders(
  token: string,
  householdId: string,
  params: DocumentReminderListParams = {},
) {
  const query = new URLSearchParams();
  if (params.documentId) query.set("document_id", params.documentId);
  if (params.status) query.set("status", params.status);
  if (params.until) query.set("until", params.until);
  if (params.limit) query.set("limit", String(params.limit));
  if (params.offset) query.set("offset", String(params.offset));
  return apiFetch<DocumentReminderList>(`${PATH}?${query.toString()}`, { token, householdId });
}

export function getDocumentReminderProposals(
  token: string,
  householdId: string,
  documentId: string,
) {
  return apiFetch<{ items: DocumentReminderProposal[]; truncated: boolean }>(
    `${PATH}/proposals/${encodeURIComponent(documentId)}`,
    { token, householdId },
  );
}

export function createDocumentReminder(
  token: string,
  householdId: string,
  input: DocumentReminderCreate,
) {
  return apiFetch<DocumentReminder>(PATH, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function confirmDocumentReminder(
  token: string,
  householdId: string,
  documentId: string,
  proposalKey: string,
) {
  return apiFetch<DocumentReminder>(`${PATH}/confirm`, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ document_id: documentId, proposal_key: proposalKey }),
  });
}

export function setDocumentReminderStatus(
  token: string,
  householdId: string,
  reminder: DocumentReminder,
  status: ReminderStatus,
) {
  return apiFetch<DocumentReminder>(`${PATH}/${encodeURIComponent(reminder.id)}`, {
    token,
    householdId,
    method: "PATCH",
    body: JSON.stringify({ status, expected_updated_at: reminder.updated_at }),
  });
}

export function reminderErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detail === "document_reminder_proposal_changed")
      return "Die Fundstelle hat sich geändert. Bitte erneut prüfen.";
    if (error.detail === "document_reminder_changed")
      return "Die Erinnerung wurde inzwischen geändert. Bitte neu prüfen.";
    if (error.detail === "document_reminder_not_found")
      return "Die Erinnerung ist nicht mehr verfügbar.";
  }
  return documentErrorMessage(error);
}

export function localDateString(day: Date): string {
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}
