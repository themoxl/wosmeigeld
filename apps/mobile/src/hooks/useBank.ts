import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { getBankOverview, requestBankFetch } from "../api/client";
import type { BankFetchRun, BankOverview } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";

export const BANK_RUN_POLL_MS = 2000;

/** IDs der Durchlaeufe, die gerade laufen (Warteschlange, Bankverkehr, TAN). */
function activeRunIds(overview: BankOverview | undefined): Set<string> {
  const ids = new Set<string>();
  for (const connection of overview?.connections ?? []) {
    if (connection.latest_run?.is_active) ids.add(connection.latest_run.id);
  }
  return ids;
}

/**
 * Bankverbindungen samt letztem Abruf (GET /v1/bank-connections).
 *
 * Fragt alle 2 s nach, solange irgendein Abruf laeuft, sonst gar nicht. Ohne
 * Wiederholung bei Fehlern: ist der Bankabruf auf dem Server nicht
 * eingerichtet, soll der Importbildschirm nicht mehrfach anklopfen.
 *
 * Endet ein Abruf, wird die Importliste neu geladen - dort steht dann der
 * neue Import (Quelle "bank_sync") zur Pruefung.
 */
export function useBankOverview() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: ["bankOverview", selectedHouseholdId],
    queryFn: ({ signal }) =>
      getBankOverview(accessToken as string, selectedHouseholdId as string, signal),
    enabled: !!accessToken && !!selectedHouseholdId,
    retry: false,
    refetchInterval: (q) => (activeRunIds(q.state.data).size > 0 ? BANK_RUN_POLL_MS : false),
  });

  const previouslyActive = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!query.data) return;
    const nowActive = activeRunIds(query.data);
    const finished = [...previouslyActive.current].some((id) => !nowActive.has(id));
    previouslyActive.current = nowActive;
    if (finished) {
      void queryClient.invalidateQueries({ queryKey: ["importRuns", selectedHouseholdId] });
    }
  }, [query.data, queryClient, selectedHouseholdId]);

  return query;
}

/** Owner und Editor duerfen einen Abruf anstossen, Leser nicht. */
export function useCanRequestBankFetch(): boolean {
  const { selectedHousehold } = useHousehold();
  const role = selectedHousehold?.role ?? null;
  return role === "owner" || role === "editor";
}

export type BankFetchRequest = {
  connectionId: string;
  /** Nur diese Bankkonten; ohne Angabe alle, die zum Abruf eingerichtet sind. */
  accountLinkIds?: string[] | null;
};

/** Startet einen Umsatzabruf fuer eine Verbindung (POST .../runs, kind "fetch"). */
export function useRequestBankFetch() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const queryClient = useQueryClient();

  return useMutation<BankFetchRun, Error, BankFetchRequest>({
    mutationFn: ({ connectionId, accountLinkIds }) =>
      requestBankFetch(
        accessToken as string,
        selectedHouseholdId as string,
        connectionId,
        accountLinkIds,
      ),
    onSuccess: (run) => {
      // Den neuen Durchlauf sofort zeigen, damit Knopf und Status nicht bis
      // zur naechsten Antwort auf dem alten Stand stehen.
      queryClient.setQueryData<BankOverview>(["bankOverview", selectedHouseholdId], (old) =>
        old
          ? {
              ...old,
              connections: old.connections.map((connection) =>
                connection.id === run.connection_id
                  ? { ...connection, latest_run: run }
                  : connection,
              ),
            }
          : old,
      );
      void queryClient.invalidateQueries({ queryKey: ["bankOverview", selectedHouseholdId] });
    },
    // Eine Absage (409) heisst meist: es laeuft schon ein Abruf, oder ein
    // gewaehltes Konto ist inzwischen nicht mehr eingerichtet. Die frische
    // Uebersicht zeigt beides - sonst kaeme dieselbe Absage immer wieder.
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: ["bankOverview", selectedHouseholdId] });
    },
  });
}
