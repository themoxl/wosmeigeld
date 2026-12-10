import type { components } from "@finanzplaner/contracts";
import { apiFetch, apiFetchResponse } from "./api";
import type { OpenPayment } from "./openPaymentsApi";

// Paperless-Anbindung: Einstellungen (nur der Owner), Abruf, geprüfte
// Dokumente und die Vorschau eines Dokuments. Der Schlüssel kommt nie zurück,
// nur seine letzten vier Zeichen (token_hint).

type Schemas = components["schemas"];

export type PaperlessOverview = Schemas["PaperlessOverview"];
export type PaperlessConnection = Schemas["PaperlessConnection"];
export type PaperlessConnectionSaveInput = Schemas["PaperlessConnectionSave"];
export type PaperlessTestInput = Schemas["PaperlessTestRequest"];
export type PaperlessTestResult = Schemas["PaperlessTestResult"];
export type PaperlessDocumentList = Schemas["PaperlessDocumentList"];
export type PaperlessDocumentItem = Schemas["PaperlessDocumentItem"];
export type PaperlessStatus = PaperlessConnection["status"];
export type PaperlessCheckScope = PaperlessConnection["check_scope"];
export type PaymentVerdict = NonNullable<PaperlessDocumentItem["verdict"]>;

export function paperlessOverviewKey(householdId: string | null) {
  return ["paperless", householdId] as const;
}

export function paperlessDocumentsKey(householdId: string | null) {
  return ["paperless-documents", householdId] as const;
}

function documentPath(documentId: string, suffix: string): string {
  return `/v1/paperless/documents/${encodeURIComponent(documentId)}${suffix}`;
}

export function getPaperlessOverview(
  token: string,
  householdId: string,
): Promise<PaperlessOverview> {
  return apiFetch<PaperlessOverview>("/v1/paperless", { token, householdId });
}

/**
 * Anlegen oder ändern. Ohne `token` behält der Server beim Ändern den
 * hinterlegten Schlüssel. Neue Adresse oder neuer Schlüssel werden vorher
 * gegen Paperless geprüft (422 mit Meldung, wenn das scheitert).
 */
export function savePaperlessConnection(
  token: string,
  householdId: string,
  input: PaperlessConnectionSaveInput,
): Promise<PaperlessConnection> {
  return apiFetch<PaperlessConnection>("/v1/paperless", {
    token,
    householdId,
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function deletePaperlessConnection(token: string, householdId: string): Promise<void> {
  return apiFetch<void>("/v1/paperless", { token, householdId, method: "DELETE" });
}

/** Verbindung prüfen, ohne zu speichern. Ohne `token` gilt der hinterlegte. */
export function testPaperlessConnection(
  token: string,
  householdId: string,
  input: PaperlessTestInput,
): Promise<PaperlessTestResult> {
  return apiFetch<PaperlessTestResult>("/v1/paperless/test", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Jetzt neue Dokumente holen und prüfen (sonst alle fünf Minuten). */
export function requestPaperlessSync(
  token: string,
  householdId: string,
): Promise<{ queued: boolean }> {
  return apiFetch<{ queued: boolean }>("/v1/paperless/sync", {
    token,
    householdId,
    method: "POST",
  });
}

export async function listPaperlessDocuments(
  token: string,
  householdId: string,
  {
    limit = 50,
    offset = 0,
    withoutPayment = false,
  }: { limit?: number; offset?: number; withoutPayment?: boolean } = {},
): Promise<PaperlessDocumentList> {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
    without_payment: withoutPayment ? "true" : "false",
  });
  const result = await apiFetch<PaperlessDocumentList | undefined>(
    `/v1/paperless/documents?${params.toString()}`,
    { token, householdId },
  );
  return result && Array.isArray(result.items) ? result : { items: [], total: 0 };
}

export function recheckPaperlessDocument(
  token: string,
  householdId: string,
  documentId: string,
): Promise<{ queued: boolean }> {
  return apiFetch<{ queued: boolean }>(documentPath(documentId, "/recheck"), {
    token,
    householdId,
    method: "POST",
  });
}

/** "Doch bezahlen": aus einem geprüften Dokument eine offene Zahlung machen. */
export function createPaymentFromDocument(
  token: string,
  householdId: string,
  documentId: string,
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>(documentPath(documentId, "/payment"), {
    token,
    householdId,
    method: "POST",
  });
}

/**
 * Das Dokument aus Paperless (PDF oder Bild), vom Server durchgereicht.
 * `documentId` ist die ID des geprüften Dokuments in der App
 * (OpenPayment.paperless.id), nicht die Nummer in Paperless. Braucht die
 * Anmeldung, lässt sich also nicht direkt als `src` setzen.
 */
export async function fetchPaperlessDocumentFile(
  token: string,
  householdId: string,
  documentId: string,
  kind: "preview" | "thumb" = "preview",
): Promise<Blob> {
  const response = await apiFetchResponse(documentPath(documentId, `/${kind}`), {
    token,
    householdId,
    headers: { Accept: "application/pdf, image/*, */*" },
  });
  return response.blob();
}
