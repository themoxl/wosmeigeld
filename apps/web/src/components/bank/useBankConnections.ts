import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import {
  createBankConnection,
  deleteBankConnection,
  getBankOverview,
  listMappingProfiles,
  requestBankRun,
  updateBankAccountLink,
  updateBankConnection,
} from "../../lib/api";
import type {
  BankAccountLinkUpdateInput,
  BankConnection,
  BankConnectionCreateInput,
  BankConnectionUpdateInput,
  BankFetchRun,
  BankOverview,
  BankRunKind,
  ImportMappingProfile,
} from "../../lib/types";

/**
 * Gespeicherte Spaltenprofile, die fuer einen CSV-Abruf (finanzblick) taugen.
 * Derselbe Schluessel wie im Importzentrum: ein dort gespeichertes Profil
 * steht hier ohne Neuladen zur Auswahl.
 */
export function useCsvMappingProfiles(enabled: boolean) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const query = useQuery({
    queryKey: ["mapping-profiles", selectedHouseholdId],
    queryFn: () => listMappingProfiles(accessToken as string, selectedHouseholdId as string),
    enabled: enabled && Boolean(accessToken && selectedHouseholdId),
  });
  const profiles: ImportMappingProfile[] = (query.data ?? []).filter(
    (profile) => profile.bank_format === "csv_generic",
  );
  return { profiles, isLoading: query.isLoading };
}

/** Gemeinsamer Schluessel: Einstellungen und Importzentrum teilen sich die Abfrage. */
export function bankOverviewKey(householdId: string | null) {
  return ["bank-connections", householdId] as const;
}

/**
 * Nur eine echte Uebersicht durchlassen. Ein aelterer Server ohne diesen
 * Endpunkt (oder eine Proxy-Seite mit Status 200) liefert etwas anderes - die
 * Importseite soll dann einfach nichts zeigen, statt beim Rendern zu brechen.
 */
function asOverview(value: unknown): BankOverview | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<BankOverview>;
  if (typeof candidate.available !== "boolean" || !Array.isArray(candidate.connections)) {
    return null;
  }
  return candidate as BankOverview;
}

function activeRunIds(overview: BankOverview | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const connection of overview?.connections ?? []) {
    if (connection.latest_run?.is_active) ids.add(connection.latest_run.id);
  }
  return ids;
}

/**
 * Uebersicht aller Bankverbindungen. Solange ein Durchlauf laeuft (auch beim
 * Warten auf die Freigabe in der Banking-App), wird alle 2 s nachgefragt -
 * sonst gar nicht.
 *
 * Endet ein Durchlauf, wird die Importliste neu geladen: ein Abruf legt
 * gewoehnliche Importlaeufe (source 'bank_sync') an, die dort zur Pruefung
 * erscheinen sollen, ohne dass jemand die Seite neu laedt.
 */
export function useBankOverview({ quiet = false }: { quiet?: boolean } = {}) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: bankOverviewKey(selectedHouseholdId),
    queryFn: async () =>
      asOverview(await getBankOverview(accessToken as string, selectedHouseholdId as string)),
    enabled: Boolean(accessToken && selectedHouseholdId),
    refetchInterval: (current) => (activeRunIds(current.state.data).size > 0 ? 2000 : false),
    // Auf der Importseite ist die Karte Beiwerk: ein Fehler blendet sie aus,
    // statt wiederholt nachzufragen.
    ...(quiet ? { retry: false } : {}),
  });

  const seenActive = useRef<Set<string> | null>(null);
  const data = query.data;
  useEffect(() => {
    if (data === undefined) return;
    const now = activeRunIds(data);
    const before = seenActive.current;
    seenActive.current = now;
    if (before && [...before].some((id) => !now.has(id))) {
      void queryClient.invalidateQueries({ queryKey: ["imports", selectedHouseholdId] });
    }
  }, [data, queryClient, selectedHouseholdId]);

  return query;
}

// ---------------------------------------------------------------------------
// Cache: Antworten von PATCH/POST sofort in die Uebersicht legen. Der neue
// Schritt (bzw. der eben gestartete Durchlauf samt Polling) erscheint so ohne
// Warten auf den naechsten Abruf; frisch geladen wird trotzdem.
// ---------------------------------------------------------------------------

function patchOverview(
  queryClient: QueryClient,
  householdId: string | null,
  change: (overview: BankOverview) => BankOverview,
) {
  const key = bankOverviewKey(householdId);
  queryClient.setQueryData<BankOverview | null>(key, (old) => (old ? change(old) : old));
  void queryClient.invalidateQueries({ queryKey: key });
}

function storeConnection(
  queryClient: QueryClient,
  householdId: string | null,
  connection: BankConnection,
) {
  patchOverview(queryClient, householdId, (overview) => {
    const known = overview.connections.some((item) => item.id === connection.id);
    return {
      ...overview,
      connections: known
        ? overview.connections.map((item) => (item.id === connection.id ? connection : item))
        : [...overview.connections, connection],
    };
  });
}

function storeRun(queryClient: QueryClient, householdId: string | null, run: BankFetchRun) {
  patchOverview(queryClient, householdId, (overview) => ({
    ...overview,
    connections: overview.connections.map((item) =>
      item.id === run.connection_id ? { ...item, latest_run: run } : item,
    ),
  }));
}

function useBankScope() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const queryClient = useQueryClient();
  return {
    token: accessToken as string,
    householdId: selectedHouseholdId as string,
    queryClient,
  };
}

// ---------------------------------------------------------------------------
// Mutationen
// ---------------------------------------------------------------------------

export function useCreateBankConnection() {
  const { token, householdId, queryClient } = useBankScope();
  return useMutation({
    mutationFn: (input: BankConnectionCreateInput) =>
      createBankConnection(token, householdId, input),
    onSuccess: (connection) => storeConnection(queryClient, householdId, connection),
  });
}

export function useUpdateBankConnection(connectionId: string) {
  const { token, householdId, queryClient } = useBankScope();
  return useMutation({
    mutationFn: (input: BankConnectionUpdateInput) =>
      updateBankConnection(token, householdId, connectionId, input),
    onSuccess: (connection) => storeConnection(queryClient, householdId, connection),
  });
}

export function useDeleteBankConnection(connectionId: string) {
  const { token, householdId, queryClient } = useBankScope();
  return useMutation({
    mutationFn: () => deleteBankConnection(token, householdId, connectionId),
    onSuccess: () =>
      patchOverview(queryClient, householdId, (overview) => ({
        ...overview,
        connections: overview.connections.filter((item) => item.id !== connectionId),
      })),
  });
}

export function useUpdateBankAccountLink(connectionId: string) {
  const { token, householdId, queryClient } = useBankScope();
  return useMutation({
    mutationFn: ({ linkId, input }: { linkId: string; input: BankAccountLinkUpdateInput }) =>
      updateBankAccountLink(token, householdId, connectionId, linkId, input),
    onSuccess: (connection) => storeConnection(queryClient, householdId, connection),
  });
}

export function useRequestBankRun(connectionId: string) {
  const { token, householdId, queryClient } = useBankScope();
  return useMutation({
    mutationFn: (kind: BankRunKind) => requestBankRun(token, householdId, connectionId, kind),
    onSuccess: (run) => storeRun(queryClient, householdId, run),
    // 409 heisst meist "laeuft schon" - dann soll der laufende Durchlauf
    // erscheinen, nicht nur die Meldung.
    onError: () => void queryClient.invalidateQueries({ queryKey: bankOverviewKey(householdId) }),
  });
}

/**
 * Umsatzabruf mit Kontenauswahl: `null` holt alle zum Abruf eingerichteten
 * Konten, eine Liste nur diese Bankkonten (Link-IDs).
 */
export function useRequestBankFetch(connectionId: string) {
  const { token, householdId, queryClient } = useBankScope();
  return useMutation({
    mutationFn: (accountLinkIds: string[] | null) =>
      requestBankRun(token, householdId, connectionId, "fetch", accountLinkIds),
    onSuccess: (run) => storeRun(queryClient, householdId, run),
    // Wie oben; nach einem 409 wegen veralteter Auswahl zeigt die neu geladene
    // Uebersicht zugleich, welche Konten es noch gibt.
    onError: () => void queryClient.invalidateQueries({ queryKey: bankOverviewKey(householdId) }),
  });
}
