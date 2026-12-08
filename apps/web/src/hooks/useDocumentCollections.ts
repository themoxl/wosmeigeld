import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import {
  documentCollectionsQueryKey,
  listDocumentCollections,
  type DocumentCollection,
} from "../lib/documentsApi";

/**
 * Alle sichtbaren Akten des Haushalts (eine Abfrage für Dokumente und
 * Erstattungen). Der Server filtert private Akten per RLS.
 */
export function useDocumentCollections(
  options: { enabled?: boolean; refetchInterval?: number | false } = {},
) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const householdId = selectedHouseholdId ?? "";
  const query = useQuery<DocumentCollection[]>({
    queryKey: documentCollectionsQueryKey(householdId),
    queryFn: () => listDocumentCollections(accessToken ?? "", householdId),
    enabled: Boolean(accessToken && selectedHouseholdId) && (options.enabled ?? true),
    retry: false,
    staleTime: 20_000,
    refetchInterval: options.refetchInterval ?? false,
  });
  const collections = Array.isArray(query.data) ? query.data : [];
  return { ...query, collections };
}
