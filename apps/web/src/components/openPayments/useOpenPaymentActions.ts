import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import {
  confirmPaymentMatch,
  createOpenPayment,
  deleteOpenPayment,
  dismissOpenPayment,
  markOpenPaymentPaid,
  openPaymentsKey,
  reconcileOpenPayments,
  rejectPaymentMatch,
  reopenOpenPayment,
  reviewOpenPayment,
  updateOpenPayment,
  type OpenPayment,
  type OpenPaymentCreateInput,
  type OpenPaymentList,
  type OpenPaymentPaidInput,
  type OpenPaymentUpdateInput,
} from "../../lib/openPaymentsApi";
import {
  createPaymentFromDocument,
  paperlessDocumentsKey,
  recheckPaperlessDocument,
  requestPaperlessSync,
} from "../../lib/paperlessApi";

/**
 * Alle Änderungen an offenen Zahlungen, gebunden an Anmeldung und Haushalt.
 * Jede Antwort des Servers wird sofort in die Liste gelegt (das Häkchen
 * springt ohne Warten um); danach wird die Liste trotzdem neu geladen, weil
 * Summen und Gruppen am Server hängen.
 */
export function useOpenPaymentActions() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const queryClient = useQueryClient();
  const token = accessToken as string;
  const householdId = selectedHouseholdId as string;
  const listKey = openPaymentsKey(householdId);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: listKey });
    void queryClient.invalidateQueries({ queryKey: paperlessDocumentsKey(householdId) });
  };

  const store = (payment: OpenPayment) => {
    queryClient.setQueryData<OpenPaymentList>(listKey, (old) =>
      old
        ? {
            ...old,
            items: old.items.map((item) => (item.id === payment.id ? payment : item)),
          }
        : old,
    );
    refresh();
    return payment;
  };

  return {
    refresh,
    review: (paymentId: string, reviewed: boolean, note: string | null) =>
      reviewOpenPayment(token, householdId, paymentId, { reviewed, note }).then(store),
    update: (paymentId: string, input: OpenPaymentUpdateInput) =>
      updateOpenPayment(token, householdId, paymentId, input).then(store),
    create: async (input: OpenPaymentCreateInput) => {
      const created = await createOpenPayment(token, householdId, input);
      refresh();
      return created;
    },
    remove: async (paymentId: string) => {
      await deleteOpenPayment(token, householdId, paymentId);
      refresh();
    },
    markPaid: (paymentId: string, input: OpenPaymentPaidInput) =>
      markOpenPaymentPaid(token, householdId, paymentId, input).then(store),
    reopen: (paymentId: string) => reopenOpenPayment(token, householdId, paymentId).then(store),
    dismiss: (paymentId: string, reason: string | null) =>
      dismissOpenPayment(token, householdId, paymentId, reason).then(store),
    confirmMatch: (matchId: string) => confirmPaymentMatch(token, householdId, matchId).then(store),
    rejectMatch: (matchId: string) => rejectPaymentMatch(token, householdId, matchId).then(store),
    reconcile: async () => {
      await reconcileOpenPayments(token, householdId);
      refresh();
    },
    sync: async () => {
      await requestPaperlessSync(token, householdId);
      refresh();
    },
    recheckDocument: async (documentId: string) => {
      await recheckPaperlessDocument(token, householdId, documentId);
      refresh();
    },
    paymentFromDocument: async (documentId: string) => {
      const created = await createPaymentFromDocument(token, householdId, documentId);
      refresh();
      return created;
    },
  };
}

export type OpenPaymentActions = ReturnType<typeof useOpenPaymentActions>;
