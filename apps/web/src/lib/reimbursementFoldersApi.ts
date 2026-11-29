import { ApiError, apiFetch } from "./api";

export interface ReimbursementFolder {
  id: string;
  insured_person_id: string;
  name: string;
  kind?: "manual" | "smart";
  payer_name?: string | null;
  created_at: string;
  updated_at: string;
  document_ids: string[];
  document_count?: number;
}

export interface ReimbursementFolderList {
  folders: ReimbursementFolder[];
  manageable_person_ids: string[];
}

export const reimbursementFoldersQueryKey = (householdId: string, userId: string) =>
  ["reimbursement-document-folders", householdId, userId] as const;

const PATH = "/v1/reimbursements/document-folders";

export function listReimbursementFolders(token: string, householdId: string) {
  return apiFetch<ReimbursementFolderList>(PATH, { token, householdId });
}

export function createReimbursementFolder(
  token: string,
  householdId: string,
  personId: string,
  name: string,
  payerName?: string,
) {
  return apiFetch<ReimbursementFolder>(PATH, {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({
      insured_person_id: personId,
      name,
      ...(payerName !== undefined ? { kind: "smart", payer_name: payerName } : {}),
    }),
  });
}

export function renameReimbursementFolder(
  token: string,
  householdId: string,
  folderId: string,
  name: string,
  payerName?: string,
) {
  return apiFetch<ReimbursementFolder>(`${PATH}/${encodeURIComponent(folderId)}`, {
    token,
    householdId,
    method: "PATCH",
    body: JSON.stringify({ name, ...(payerName !== undefined ? { payer_name: payerName } : {}) }),
  });
}

export function deleteReimbursementFolder(token: string, householdId: string, folderId: string) {
  return apiFetch<void>(`${PATH}/${encodeURIComponent(folderId)}`, {
    token,
    householdId,
    method: "DELETE",
  });
}

export function changeReimbursementFolderMembership(
  token: string,
  householdId: string,
  folderId: string,
  documentId: string,
  add: boolean,
) {
  return apiFetch<void>(
    `${PATH}/${encodeURIComponent(folderId)}/documents/${encodeURIComponent(documentId)}`,
    { token, householdId, method: add ? "PUT" : "DELETE" },
  );
}

export function reimbursementFolderError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detail === "health_document_folder_name_exists")
      return "Ein Ordner mit diesem Namen existiert für die Person bereits.";
    if (error.detail === "health_document_folder_smart_membership")
      return "Intelligente Ordner werden automatisch nach ihrer Regel befüllt.";
    if (error.detail === "health_document_folder_invalid_filter")
      return "Die Kostenträger-Regel ist ungültig.";
    if (error.status === 403) return "Für diese Änderung fehlt die persönliche Freigabe.";
    if (error.status === 404 || error.detail === "health_document_folder_changed")
      return "Ordner oder Dokument nicht mehr verfügbar. Bitte aktualisiere die Ablage.";
  }
  return "Die Ordneraktion konnte nicht abgeschlossen werden.";
}
