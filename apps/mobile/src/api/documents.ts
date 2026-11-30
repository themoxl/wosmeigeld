import type { components } from "@finanzplaner/contracts";
import { ApiError } from "./client";
import { getApiBaseUrl } from "./config";

type Schemas = components["schemas"];
export type HouseholdDocumentList = Schemas["HouseholdDocumentList"];
export type HouseholdDocumentListItem = HouseholdDocumentList["items"][number];
export type HouseholdDocumentDetail = Schemas["HouseholdDocumentDetail"];
export type HouseholdDocumentCollection = Schemas["HouseholdDocumentCollection"];
export type HouseholdDocumentUpload = Schemas["HouseholdDocumentUpload"];
export type HouseholdDocumentPageText = Schemas["HouseholdDocumentPageText"];
export type HouseholdDocumentLink = NonNullable<HouseholdDocumentDetail["links"]>[number];
export type HouseholdDocumentExtraction = Schemas["HouseholdDocumentExtraction"];
export type DocumentEntity = { type: HouseholdDocumentLink["entity_type"]; id: string };

export const DOCUMENT_QUERY_KEY = "household-documents";
export const DOCUMENT_PAGE_SIZE = 50;
export const DOCUMENT_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png"];

export type PickedDocument = {
  name: string;
  uri: string;
  size?: number;
  mimeType?: string;
  file?: File;
};

/** Nur die vom Server akzeptierten Formate; eine generische Provider-MIME
 * (wie application/octet-stream) darf per Dateiendung ergaenzt werden.
 * Die eigentliche Inhaltspruefung bleibt beim Server. */
export function pickedDocumentMime(file: PickedDocument): string | null {
  const mime = file.mimeType?.toLowerCase();
  if (mime && DOCUMENT_MIME_TYPES.includes(mime)) return mime;
  if (mime && mime !== "application/octet-stream") return null;
  if (/\.pdf$/i.test(file.name)) return "application/pdf";
  if (/\.jpe?g$/i.test(file.name)) return "image/jpeg";
  if (/\.png$/i.test(file.name)) return "image/png";
  return null;
}

type Context = { accessToken: string; householdId: string };
type Request = Context & { method?: "GET" | "POST" | "PUT"; body?: FormData; signal?: AbortSignal };

const DETAIL_MESSAGES: Record<string, string> = {
  household_role_readonly: "Diese Rolle darf im Haushalt nur lesen.",
  household_document_not_found: "Dieses Dokument ist nicht mehr verfügbar.",
  household_document_collection_not_found: "Diese Akte ist nicht mehr verfügbar.",
  household_document_page_not_found: "Diese Seite ist nicht mehr verfügbar.",
  household_document_too_large: "Die Datei überschreitet die erlaubte Upload-Größe.",
  household_document_not_ready: "Das Dokument wird noch verarbeitet.",
  household_document_processing: "Das Dokument wird bereits verarbeitet.",
};

async function requestResponse(path: string, options: Request): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${getApiBaseUrl()}${path}`, {
      method: options.method ?? "GET",
      headers: {
        Authorization: `Bearer ${options.accessToken}`,
        "X-Household-Id": options.householdId,
      },
      body: options.body,
      signal: options.signal,
    });
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    throw new Error("Die Dokumenten-API ist nicht erreichbar. Bitte prüfe die Verbindung.", {
      cause,
    });
  }
  if (!response.ok) {
    let detail: string | null = null;
    try {
      const parsed = (await response.json()) as { detail?: unknown };
      detail = typeof parsed?.detail === "string" ? parsed.detail : null;
    } catch {
      // Keine fremden Antwortkoerper oder Dateinamen im Fehler ausgeben.
    }
    const message =
      (detail && DETAIL_MESSAGES[detail]) ||
      (response.status === 403
        ? "Du hast keinen Zugriff auf diese Dokumente."
        : response.status === 413
          ? "Die Datei ist zu groß."
          : response.status === 415 || response.status === 422
            ? "Die Datei oder Anfrage ist ungültig. Unterstützt werden PDF, JPEG und PNG."
            : `Dokumenten-Anfrage fehlgeschlagen (${response.status}).`);
    throw new ApiError(message, response.status, { detail });
  }
  return response;
}

async function request<T>(path: string, options: Request): Promise<T> {
  const response = await requestResponse(path, options);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function listDocuments(
  context: Context,
  options: {
    query?: string;
    collectionId?: string;
    entity?: DocumentEntity;
    offset?: number;
    signal?: AbortSignal;
  } = {},
): Promise<HouseholdDocumentList> {
  const params = new URLSearchParams({
    limit: String(DOCUMENT_PAGE_SIZE),
    offset: String(options.offset ?? 0),
  });
  const query = options.query?.trim().slice(0, 200);
  if (query) params.set("q", query);
  if (options.collectionId) params.set("collection_id", options.collectionId);
  if (options.entity) {
    params.set("entity_type", options.entity.type);
    params.set("entity_id", options.entity.id);
  }
  return request(`/v1/documents?${params.toString()}`, { ...context, signal: options.signal });
}

export function listDocumentCollections(context: Context, signal?: AbortSignal) {
  return request<HouseholdDocumentCollection[]>("/v1/documents/collections", {
    ...context,
    signal,
  });
}

export function getDocument(context: Context, id: string, signal?: AbortSignal) {
  return request<HouseholdDocumentDetail>(`/v1/documents/${encodeURIComponent(id)}`, {
    ...context,
    signal,
  });
}

/** Geschuetzter OCR-Seitentext, kein Bildcache, kein Token in der URL. */
export function getDocumentPageText(
  context: Context,
  id: string,
  page: number,
  signal?: AbortSignal,
) {
  return request<HouseholdDocumentPageText>(
    `/v1/documents/${encodeURIComponent(id)}/pages/${page}/text`,
    { ...context, signal },
  );
}

/** Authentifizierte Seitenvorschau als Bild im Arbeitsspeicher. */
export async function getDocumentPageImage(
  context: Context,
  id: string,
  page: number,
  signal?: AbortSignal,
): Promise<string> {
  const response = await requestResponse(
    `/v1/documents/${encodeURIComponent(id)}/pages/${page}?max_edge=1400`,
    { ...context, signal },
  );
  if (response.headers.get("Content-Type")?.split(";")[0]?.trim() !== "image/png") {
    throw new Error("Der Server hat kein Seitenbild geliefert.");
  }
  const blob = (await response.blob()) as Blob & { close?: () => void };
  try {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      const fail = () => reject(new Error("Das Seitenbild konnte nicht gelesen werden."));
      reader.onerror = fail;
      reader.onload = () => {
        // Androids Blob-Bridge liefert den MIME-Typ nicht an den FileReader.
        const marker = ";base64,";
        const value = typeof reader.result === "string" ? reader.result : "";
        const markerIndex = value.indexOf(marker);
        const data = markerIndex >= 0 ? value.slice(markerIndex + marker.length) : "";
        if (data) resolve(`data:image/png;base64,${data}`);
        else fail();
      };
      reader.readAsDataURL(blob);
    });
  } finally {
    blob.close?.();
  }
}

export async function getDocumentExtraction(
  context: Context,
  id: string,
  signal?: AbortSignal,
): Promise<HouseholdDocumentExtraction | null> {
  try {
    return await request<HouseholdDocumentExtraction>(
      `/v1/documents/${encodeURIComponent(id)}/extraction`,
      { ...context, signal },
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function reprocessDocument(context: Context, id: string) {
  return request<HouseholdDocumentDetail>(`/v1/documents/${encodeURIComponent(id)}/reprocess`, {
    ...context,
    method: "POST",
  });
}

export function uploadDocument(context: Context, file: PickedDocument, signal?: AbortSignal) {
  const mimeType = pickedDocumentMime(file);
  if (!mimeType) throw new Error("Bitte wähle eine PDF-, JPEG- oder PNG-Datei.");
  const body = new FormData();
  // Native RN-Datei: der Systempicker liefert einen lesbaren URI zur Datei.
  // Expo Web liefert dagegen ein echtes File. Nicht base64-kodieren oder
  // Content-Type setzen: fetch erzeugt die korrekte Multipart-Grenze selbst.
  body.append(
    "file",
    file.file ?? ({ uri: file.uri, name: file.name, type: mimeType } as unknown as Blob),
  );
  return request<HouseholdDocumentUpload>("/v1/documents", {
    ...context,
    method: "POST",
    body,
    signal,
  });
}

export function addDocumentToCollection(
  context: Context,
  collectionId: string,
  documentId: string,
  signal?: AbortSignal,
) {
  return request<void>(
    `/v1/documents/collections/${encodeURIComponent(collectionId)}/documents/${encodeURIComponent(documentId)}`,
    { ...context, method: "PUT", signal },
  );
}

// Die deutschen Bezeichnungen bleiben zentral und typgesichert.
export const DOCUMENT_TYPE_LABEL: Record<
  NonNullable<HouseholdDocumentDetail["doc_type"]>,
  string
> = {
  contract: "Vertrag",
  price_change: "Preisänderung",
  policy: "Police",
  invoice: "Rechnung",
  receipt: "Beleg",
  statement: "Auszug",
  tax: "Steuer",
  payslip: "Lohnabrechnung",
  utility_bill: "Nebenkosten",
  other: "Sonstiges",
};

export const DOCUMENT_STATUS_LABEL: Record<HouseholdDocumentDetail["status"], string> = {
  pending: "Wartet",
  processing: "In Verarbeitung",
  ready: "Bereit",
  failed: "Fehlgeschlagen",
};
