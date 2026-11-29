import { API_BASE, ApiError, apiFetch } from "./api";

export interface DocumentExportInfo {
  total_documents: number;
  total_size_bytes: number;
  offset: number;
  limit: number;
  batch_documents: number;
  batch_size_bytes: number;
  max_size_bytes: number;
  exportable: boolean;
  selection: string;
}

export interface DocumentExportScope {
  collectionId: string | null;
  offset: number;
  limit: number;
}

function parameters(scope: DocumentExportScope) {
  const params = new URLSearchParams({ offset: String(scope.offset), limit: String(scope.limit) });
  if (scope.collectionId) params.set("collection_id", scope.collectionId);
  return params;
}

export function getDocumentExportInfo(
  token: string,
  householdId: string,
  scope: DocumentExportScope,
): Promise<DocumentExportInfo> {
  return apiFetch<DocumentExportInfo>(`/v1/documents/export/info?${parameters(scope)}`, {
    token,
    householdId,
  });
}

export async function downloadDocumentExport(
  token: string,
  householdId: string,
  scope: DocumentExportScope,
  selection: string,
) {
  const params = parameters(scope);
  params.set("selection", selection);
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/v1/documents/export?${params}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Household-Id": householdId },
    });
  } catch {
    throw new ApiError("Die API ist nicht erreichbar.", undefined, true);
  }
  if (!response.ok) {
    let detail: string | null = null;
    try {
      const body: unknown = await response.json();
      if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string")
        detail = body.detail;
    } catch {
      // Nur die Fehlerkennung anzeigen, keine HTML-Antwort oder internen Pfade.
    }
    throw new ApiError("Das Archiv konnte nicht erstellt werden.", response.status, false, detail);
  }
  return response.blob();
}

export function documentExportErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return "Der Export ist fehlgeschlagen.";
  switch (error.detail) {
    case "document_export_selection_changed":
      return "Die Auswahl hat sich geändert. Bitte Vorschau aktualisieren.";
    case "document_export_batch_too_large":
    case "document_export_metadata_limit":
      return "Der Abschnitt ist zu groß. Bitte weniger Dokumente pro Archiv auswählen.";
    case "document_export_original_missing":
      return "Ein Original fehlt im Speicher. Es wurde kein unvollständiges Archiv erstellt.";
    case "document_export_invalid_storage_reference":
    case "document_export_original_mismatch":
      return "Ein Original passt nicht zu seinen Metadaten. Der Export wurde abgebrochen.";
    case "document_export_storage_error":
      return "Der Dokumentenspeicher konnte nicht sicher gelesen werden. Bitte später erneut versuchen.";
    case "document_export_empty":
      return "Dieser Abschnitt enthält keine Dokumente.";
    default:
      return error.message;
  }
}
