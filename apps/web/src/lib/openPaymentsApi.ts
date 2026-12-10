import type { components } from "@finanzplaner/contracts";
import { ApiError, apiFetch } from "./api";

// Offene Zahlungen (Seite /zahlungen): Rechnungen und Lastschriften, die der
// Haushalt noch bezahlen muss - aus Paperless gelesen oder von Hand erfasst.
// Die Typen kommen aus dem OpenAPI-Schema (packages/contracts); die
// Fälligkeitsgruppen (due_state) rechnet der Server.

type Schemas = components["schemas"];

export type OpenPayment = Schemas["OpenPayment"];
export type OpenPaymentList = Schemas["OpenPaymentList"];
export type OpenPaymentSummary = Schemas["OpenPaymentSummary"];
export type OpenPaymentMatch = Schemas["OpenPaymentMatch"];
export type OpenPaymentSyncState = Schemas["PaperlessSyncState"];
export type PaperlessRef = Schemas["PaperlessRef"];
export type OpenPaymentCreateInput = Schemas["OpenPaymentCreate"];
export type OpenPaymentUpdateInput = Schemas["OpenPaymentUpdate"];
export type OpenPaymentPaidInput = Schemas["OpenPaymentPaid"];
export type OpenPaymentKind = OpenPayment["kind"];
export type OpenPaymentDueState = OpenPayment["due_state"];
/** Buchung zur Auswahl von Hand ("Als bezahlt markieren"), beste zuerst. */
export type PaymentCandidate = Schemas["OpenPaymentCandidate"];

/** Gemeinsamer Schlüssel: Seite und Zähler in der Navigation teilen sich die Abfrage. */
export function openPaymentsKey(householdId: string | null) {
  return ["open-payments", householdId] as const;
}

function path(paymentId: string, suffix = ""): string {
  return `/v1/open-payments/${encodeURIComponent(paymentId)}${suffix}`;
}

/**
 * Nur eine echte Liste durchlassen: ein älterer Server ohne diesen Endpunkt
 * (oder eine Proxy-Seite mit Status 200) liefert etwas anderes - dann lieber
 * ein klarer Fehler als ein Absturz beim Rendern.
 */
function asList(value: unknown): OpenPaymentList {
  const candidate = value as Partial<OpenPaymentList> | null | undefined;
  if (!candidate || !Array.isArray(candidate.items) || !candidate.summary || !candidate.paperless) {
    throw new ApiError("Die offenen Zahlungen konnten nicht gelesen werden.");
  }
  return candidate as OpenPaymentList;
}

export async function listOpenPayments(
  token: string,
  householdId: string,
): Promise<OpenPaymentList> {
  return asList(await apiFetch<unknown>("/v1/open-payments", { token, householdId }));
}

export function getOpenPayment(
  token: string,
  householdId: string,
  paymentId: string,
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>(path(paymentId), { token, householdId });
}

export function createOpenPayment(
  token: string,
  householdId: string,
  input: OpenPaymentCreateInput,
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>("/v1/open-payments", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Nur gesetzte Felder werden geändert; null löscht einen Wert. */
export function updateOpenPayment(
  token: string,
  householdId: string,
  paymentId: string,
  input: OpenPaymentUpdateInput,
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>(path(paymentId), {
    token,
    householdId,
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/** Nur für von Hand angelegte Zahlungen; Zahlungen aus Paperless werden erledigt (409). */
export function deleteOpenPayment(
  token: string,
  householdId: string,
  paymentId: string,
): Promise<void> {
  return apiFetch<void>(path(paymentId), { token, householdId, method: "DELETE" });
}

export function reviewOpenPayment(
  token: string,
  householdId: string,
  paymentId: string,
  input: { reviewed: boolean; note: string | null },
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>(path(paymentId, "/review"), {
    token,
    householdId,
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** Mit einer Buchung (transaction_id) oder ohne (paid_on, Vorgabe des Servers: heute). */
export function markOpenPaymentPaid(
  token: string,
  householdId: string,
  paymentId: string,
  input: OpenPaymentPaidInput,
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>(path(paymentId, "/paid"), {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function reopenOpenPayment(
  token: string,
  householdId: string,
  paymentId: string,
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>(path(paymentId, "/reopen"), {
    token,
    householdId,
    method: "POST",
  });
}

export function dismissOpenPayment(
  token: string,
  householdId: string,
  paymentId: string,
  reason: string | null,
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>(path(paymentId, "/dismiss"), {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

export function listPaymentCandidates(
  token: string,
  householdId: string,
  paymentId: string,
): Promise<PaymentCandidate[]> {
  return apiFetch<PaymentCandidate[]>(path(paymentId, "/candidates"), { token, householdId });
}

export function confirmPaymentMatch(
  token: string,
  householdId: string,
  matchId: string,
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>(`/v1/open-payments/matches/${encodeURIComponent(matchId)}/confirm`, {
    token,
    householdId,
    method: "POST",
  });
}

export function rejectPaymentMatch(
  token: string,
  householdId: string,
  matchId: string,
): Promise<OpenPayment> {
  return apiFetch<OpenPayment>(`/v1/open-payments/matches/${encodeURIComponent(matchId)}/reject`, {
    token,
    householdId,
    method: "POST",
  });
}

/** Jetzt nach passenden Buchungen suchen (läuft im Hintergrund). */
export function reconcileOpenPayments(
  token: string,
  householdId: string,
): Promise<{ queued: boolean }> {
  return apiFetch<{ queued: boolean }>("/v1/open-payments/reconcile", {
    token,
    householdId,
    method: "POST",
  });
}
