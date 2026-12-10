import { useCallback } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  confirmOpenPaymentMatch,
  dismissOpenPayment,
  getOpenPayment,
  listOpenPaymentCandidates,
  listOpenPayments,
  markOpenPaymentPaid,
  reconcileOpenPayments,
  rejectOpenPaymentMatch,
  reopenOpenPayment,
  requestPaperlessSync,
  reviewOpenPayment,
} from "../api/openPayments";
import type {
  OpenPayment,
  OpenPaymentCandidate,
  OpenPaymentList,
  OpenPaymentPaidInput,
} from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";

/**
 * Offene Zahlungen auf Mobile: Liste, Einzelzahlung, Kandidaten und die
 * Aktionen. Jede Aktion legt die Antwort des Servers sofort in die Liste (der
 * Haken springt ohne Warten um) und laedt die Liste danach trotzdem neu, weil
 * Summen und Gruppen am Server haengen - dieselbe Bauart wie im Web
 * (apps/web/src/components/openPayments/useOpenPaymentActions.ts).
 *
 * Keiner dieser Schluessel ist persistiert (siehe ../api/openPayments.ts).
 */

interface OpenPaymentContext {
  accessToken: string;
  householdId: string;
  enabled: boolean;
  /** Rolle laut Haushaltsliste - nur Rueckfall, wenn die Liste (mit `can_edit`) fehlt. */
  roleCanEdit: boolean;
}

function useOpenPaymentContext(): OpenPaymentContext {
  const { accessToken } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  const role = selectedHousehold?.role ?? null;
  return {
    accessToken: accessToken ?? "",
    householdId: selectedHouseholdId ?? "",
    enabled: Boolean(accessToken && selectedHouseholdId),
    roleCanEdit: role === "owner" || role === "editor",
  };
}

export const openPaymentsKey = (householdId: string) => ["open-payments", householdId] as const;
const openPaymentKey = (householdId: string, paymentId: string) =>
  ["open-payment", householdId, paymentId] as const;
const candidatesKey = (householdId: string, paymentId: string) =>
  ["open-payment-candidates", householdId, paymentId] as const;

/**
 * Die ganze Liste samt Summen und Paperless-Stand.
 *
 * `refetchInterval` nutzt der Bildschirm nach "Jetzt abrufen" bzw. "Buchungen
 * suchen": beides laeuft im Hintergrund-Worker, die Ergebnisse kommen also
 * erst Sekunden spaeter.
 */
export function useOpenPayments(options: { refetchInterval?: number | false } = {}) {
  const { accessToken, householdId, enabled } = useOpenPaymentContext();
  return useQuery<OpenPaymentList>({
    queryKey: openPaymentsKey(householdId),
    queryFn: ({ signal }) => listOpenPayments(accessToken, householdId, signal),
    enabled,
    refetchInterval: options.refetchInterval ?? false,
  });
}

/**
 * Eine Zahlung fuer die Detailseite.
 *
 * Zuerst aus der Liste (sofort da, wenn man aus der Liste kommt, und mit
 * `can_edit`), sonst einzeln vom Server - etwa eine erledigte Zahlung, die
 * aelter ist als die 180 Tage der Liste, oder ein Push, der vor dem ersten
 * Laden der Liste angetippt wurde.
 */
export function useOpenPayment(paymentId: string | null) {
  const { accessToken, householdId, enabled, roleCanEdit } = useOpenPaymentContext();
  const list = useOpenPayments();
  const fromList = paymentId
    ? (list.data?.items.find((payment) => payment.id === paymentId) ?? null)
    : null;
  const single = useQuery<OpenPayment>({
    queryKey: openPaymentKey(householdId, paymentId ?? ""),
    queryFn: ({ signal }) => getOpenPayment(accessToken, householdId, paymentId as string, signal),
    enabled: enabled && Boolean(paymentId) && fromList === null && (list.isSuccess || list.isError),
  });

  const payment = fromList ?? single.data ?? null;
  const isLoading = !payment && (list.isLoading || single.isLoading);
  const error = payment ? null : (single.error ?? list.error);

  return {
    payment,
    payments: list.data?.items ?? [],
    canEdit: list.data?.can_edit ?? roleCanEdit,
    isLoading,
    error,
    isRefreshing: list.isFetching || single.isFetching,
    refetch: () => {
      void list.refetch();
      if (!fromList && paymentId) void single.refetch();
    },
  };
}

/** Abbuchungen zur Auswahl beim "Als bezahlt markieren" - erst geladen, wenn der Dialog offen ist. */
export function useOpenPaymentCandidates(paymentId: string, active: boolean) {
  const { accessToken, householdId, enabled } = useOpenPaymentContext();
  return useQuery<OpenPaymentCandidate[]>({
    queryKey: candidatesKey(householdId, paymentId),
    queryFn: ({ signal }) => listOpenPaymentCandidates(accessToken, householdId, paymentId, signal),
    enabled: enabled && active,
  });
}

/** Legt eine Serverantwort in Liste und Einzelabfrage und laedt danach neu. */
function useStorePayment() {
  const queryClient = useQueryClient();
  const { householdId } = useOpenPaymentContext();
  return useCallback(
    (payment: OpenPayment) => {
      queryClient.setQueryData<OpenPaymentList>(openPaymentsKey(householdId), (old) =>
        old
          ? {
              ...old,
              items: old.items.map((item) => (item.id === payment.id ? payment : item)),
            }
          : old,
      );
      queryClient.setQueryData(openPaymentKey(householdId, payment.id), payment);
      void queryClient.invalidateQueries({ queryKey: openPaymentsKey(householdId) });
      void queryClient.invalidateQueries({ queryKey: candidatesKey(householdId, payment.id) });
    },
    [queryClient, householdId],
  );
}

/** Haken "geprüft" setzen oder entfernen, mit Vermerk (PUT .../review). */
export function useReviewOpenPayment() {
  const { accessToken, householdId } = useOpenPaymentContext();
  const store = useStorePayment();
  return useMutation<
    OpenPayment,
    Error,
    { paymentId: string; reviewed: boolean; note: string | null }
  >({
    mutationFn: ({ paymentId, reviewed, note }) =>
      reviewOpenPayment(accessToken, householdId, paymentId, { reviewed, note }),
    onSuccess: store,
  });
}

/** Als bezahlt markieren - mit gewaehlter Buchung oder ohne (POST .../paid). */
export function useMarkOpenPaymentPaid() {
  const { accessToken, householdId } = useOpenPaymentContext();
  const store = useStorePayment();
  return useMutation<OpenPayment, Error, { paymentId: string; input: OpenPaymentPaidInput }>({
    mutationFn: ({ paymentId, input }) =>
      markOpenPaymentPaid(accessToken, householdId, paymentId, input),
    onSuccess: store,
  });
}

/**
 * Buchungsvorschlag bestaetigen. `paymentId` faehrt nur mit, damit die Liste
 * genau die eine Zeile als beschaeftigt zeigen kann.
 */
export function useConfirmOpenPaymentMatch() {
  const { accessToken, householdId } = useOpenPaymentContext();
  const store = useStorePayment();
  return useMutation<OpenPayment, Error, { matchId: string; paymentId: string }>({
    mutationFn: ({ matchId }) => confirmOpenPaymentMatch(accessToken, householdId, matchId),
    onSuccess: store,
  });
}

/** "Nicht diese": Vorschlag ablehnen - er kommt fuer diese Zahlung nicht wieder. */
export function useRejectOpenPaymentMatch() {
  const { accessToken, householdId } = useOpenPaymentContext();
  const store = useStorePayment();
  return useMutation<OpenPayment, Error, { matchId: string; paymentId: string }>({
    mutationFn: ({ matchId }) => rejectOpenPaymentMatch(accessToken, householdId, matchId),
    onSuccess: store,
  });
}

/** "Erledigt – muss nicht bezahlt werden", mit optionalem Grund. */
export function useDismissOpenPayment() {
  const { accessToken, householdId } = useOpenPaymentContext();
  const store = useStorePayment();
  return useMutation<OpenPayment, Error, { paymentId: string; reason: string | null }>({
    mutationFn: ({ paymentId, reason }) =>
      dismissOpenPayment(accessToken, householdId, paymentId, reason),
    onSuccess: store,
  });
}

/** Bezahlt oder erledigt war ein Irrtum: wieder offen. */
export function useReopenOpenPayment() {
  const { accessToken, householdId } = useOpenPaymentContext();
  const store = useStorePayment();
  return useMutation<OpenPayment, Error, { paymentId: string }>({
    mutationFn: ({ paymentId }) => reopenOpenPayment(accessToken, householdId, paymentId),
    onSuccess: store,
  });
}

function useInvalidateList() {
  const queryClient = useQueryClient();
  const { householdId } = useOpenPaymentContext();
  return useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: openPaymentsKey(householdId) });
  }, [queryClient, householdId]);
}

/** "Jetzt abrufen": Paperless sofort statt erst in fuenf Minuten abfragen. */
export function useRequestPaperlessSync() {
  const { accessToken, householdId } = useOpenPaymentContext();
  const invalidate = useInvalidateList();
  return useMutation({
    mutationFn: () => requestPaperlessSync(accessToken, householdId),
    onSuccess: invalidate,
  });
}

/** "Buchungen suchen": den Abgleich mit den Buchungen jetzt anstossen. */
export function useReconcileOpenPayments() {
  const { accessToken, householdId } = useOpenPaymentContext();
  const invalidate = useInvalidateList();
  return useMutation({
    mutationFn: () => reconcileOpenPayments(accessToken, householdId),
    onSuccess: invalidate,
  });
}
