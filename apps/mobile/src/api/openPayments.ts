/**
 * Datenschicht der offenen Zahlungen auf Mobile.
 *
 * Offene Zahlungen sind Rechnungen und Mahnungen aus Paperless (von der KI
 * gelesen) oder von Hand erfasste Zahlungen, die der Haushalt noch bezahlen
 * muss - oder Lastschriften, die abgebucht werden. Die Fälligkeitsgruppen
 * (`due_state`) und Summen rechnet der Server, damit Web und App sie nicht
 * unterschiedlich nachbauen.
 *
 * Angebunden ist, was man unterwegs erledigt: nachsehen, IBAN und
 * Verwendungszweck kopieren, abhaken, einen Buchungsvorschlag bestätigen oder
 * ablehnen, als bezahlt oder erledigt markieren. Felder korrigieren und
 * Zahlungen von Hand anlegen bleiben im Web - dort steht das Dokument neben
 * dem Formular.
 *
 * Keiner der Abfrageschlüssel steht in PERSISTED_QUERY_KEYS
 * (./queryClient.ts): IBAN, Beträge und Rechnungsnummern sollen nicht im
 * unverschlüsselten Lesecache auf der Platte liegen.
 */

import { authorizedFetch } from "./client";
import type {
  OpenPayment,
  OpenPaymentCandidate,
  OpenPaymentList,
  OpenPaymentPaidInput,
  OpenPaymentReconcileResult,
  OpenPaymentReviewInput,
  PaperlessSyncRequested,
} from "./types";

const BASE = "/v1/open-payments";

function paymentPath(paymentId: string, suffix = ""): string {
  return `${BASE}/${encodeURIComponent(paymentId)}${suffix}`;
}

function matchPath(matchId: string, action: "confirm" | "reject"): string {
  return `${BASE}/matches/${encodeURIComponent(matchId)}/${action}`;
}

/** Offene Zahlungen nach Dringlichkeit, die erledigten der letzten 180 Tage, Summen und Paperless-Stand. */
export function listOpenPayments(
  accessToken: string,
  householdId: string,
  signal?: AbortSignal,
): Promise<OpenPaymentList> {
  return authorizedFetch<OpenPaymentList>(BASE, { accessToken, householdId, signal });
}

/** Eine einzelne Zahlung - auch eine, die älter ist als die 180 Tage der Liste. */
export function getOpenPayment(
  accessToken: string,
  householdId: string,
  paymentId: string,
  signal?: AbortSignal,
): Promise<OpenPayment> {
  return authorizedFetch<OpenPayment>(paymentPath(paymentId), {
    accessToken,
    householdId,
    signal,
  });
}

/** Haken "geprüft" setzen oder entfernen, mit Vermerk. Ändert sonst nichts. */
export function reviewOpenPayment(
  accessToken: string,
  householdId: string,
  paymentId: string,
  input: OpenPaymentReviewInput,
): Promise<OpenPayment> {
  return authorizedFetch<OpenPayment>(paymentPath(paymentId, "/review"), {
    accessToken,
    householdId,
    method: "PUT",
    body: { reviewed: input.reviewed, note: input.note ?? null },
  });
}

/** Als bezahlt markieren - mit der Buchung, die es war, oder ohne (`paid_on`). */
export function markOpenPaymentPaid(
  accessToken: string,
  householdId: string,
  paymentId: string,
  input: OpenPaymentPaidInput,
): Promise<OpenPayment> {
  return authorizedFetch<OpenPayment>(paymentPath(paymentId, "/paid"), {
    accessToken,
    householdId,
    method: "POST",
    body: input,
  });
}

/** Abbuchungen zur Auswahl von Hand, beste zuerst. */
export function listOpenPaymentCandidates(
  accessToken: string,
  householdId: string,
  paymentId: string,
  signal?: AbortSignal,
): Promise<OpenPaymentCandidate[]> {
  return authorizedFetch<OpenPaymentCandidate[]>(paymentPath(paymentId, "/candidates"), {
    accessToken,
    householdId,
    signal,
  });
}

/** Vorschlag des Abgleichs bestätigen: die Zahlung ist bezahlt. */
export function confirmOpenPaymentMatch(
  accessToken: string,
  householdId: string,
  matchId: string,
): Promise<OpenPayment> {
  return authorizedFetch<OpenPayment>(matchPath(matchId, "confirm"), {
    accessToken,
    householdId,
    method: "POST",
  });
}

/** "Diese Buchung war es nicht" - wird für diese Zahlung nie wieder vorgeschlagen. */
export function rejectOpenPaymentMatch(
  accessToken: string,
  householdId: string,
  matchId: string,
): Promise<OpenPayment> {
  return authorizedFetch<OpenPayment>(matchPath(matchId, "reject"), {
    accessToken,
    householdId,
    method: "POST",
  });
}

/** Erledigt ohne Zahlung: storniert, Gutschrift, doppelt, falsch erkannt. */
export function dismissOpenPayment(
  accessToken: string,
  householdId: string,
  paymentId: string,
  reason: string | null,
): Promise<OpenPayment> {
  return authorizedFetch<OpenPayment>(paymentPath(paymentId, "/dismiss"), {
    accessToken,
    householdId,
    method: "POST",
    body: { reason },
  });
}

/** Wieder offen: bezahlt oder erledigt war ein Irrtum. */
export function reopenOpenPayment(
  accessToken: string,
  householdId: string,
  paymentId: string,
): Promise<OpenPayment> {
  return authorizedFetch<OpenPayment>(paymentPath(paymentId, "/reopen"), {
    accessToken,
    householdId,
    method: "POST",
  });
}

/** Jetzt nach passenden Buchungen suchen (läuft im Worker). */
export function reconcileOpenPayments(
  accessToken: string,
  householdId: string,
): Promise<OpenPaymentReconcileResult> {
  return authorizedFetch<OpenPaymentReconcileResult>(`${BASE}/reconcile`, {
    accessToken,
    householdId,
    method: "POST",
  });
}

/** "Jetzt abrufen": neue Dokumente aus Paperless holen und prüfen (sonst alle fünf Minuten). */
export function requestPaperlessSync(
  accessToken: string,
  householdId: string,
): Promise<PaperlessSyncRequested> {
  return authorizedFetch<PaperlessSyncRequested>("/v1/paperless/sync", {
    accessToken,
    householdId,
    method: "POST",
  });
}
