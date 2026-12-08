import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  DOCUMENT_QUERY_KEY,
  getDocument,
  getDocumentExtraction,
  getDocumentPageImage,
  getDocumentPageText,
  listDocumentCollections,
  listDocuments,
  type DocumentEntity,
} from "../api/documents";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";

export function useHouseholdDocumentContext() {
  const { accessToken, session } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  return {
    accessToken: accessToken ?? "",
    householdId: selectedHouseholdId ?? "",
    userId: session?.user.id ?? "",
    enabled: Boolean(accessToken && selectedHouseholdId),
    canEdit: selectedHousehold?.role === "owner" || selectedHousehold?.role === "editor",
  };
}

/** Eigene, NICHT persistierte Query-Familie. Bei Abmeldung/Haushaltswechsel
 * gibt es keine Wiederverwendung von Dokumentinhalt eines anderen Nutzers. */
export function documentQueryPrefix(context: { userId: string; householdId: string }) {
  return [DOCUMENT_QUERY_KEY, context.userId, context.householdId] as const;
}

type DocumentContext = ReturnType<typeof useHouseholdDocumentContext>;

export function useDocumentCollections(context: DocumentContext, online: boolean) {
  return useQuery({
    queryKey: [...documentQueryPrefix(context), "collections"],
    queryFn: ({ signal }) => listDocumentCollections(context, signal),
    enabled: context.enabled && online,
    gcTime: 0,
  });
}

/** Die Akten, in denen ein Dokument liegt (manuell oder per Regel). */
export function useCollectionsOfDocument(context: DocumentContext, id: string, enabled: boolean) {
  return useQuery({
    queryKey: [...documentQueryPrefix(context), "collections", "document", id],
    queryFn: ({ signal }) => listDocumentCollections(context, signal, { documentId: id }),
    enabled: context.enabled && enabled && !!id,
    gcTime: 0,
  });
}

export function useDocumentList(
  context: DocumentContext,
  filters: { query: string; collectionId: string | null; entity?: DocumentEntity },
  online: boolean,
) {
  return useInfiniteQuery({
    queryKey: [
      ...documentQueryPrefix(context),
      "list",
      filters.query,
      filters.collectionId,
      filters.entity,
    ],
    queryFn: ({ pageParam, signal }) =>
      listDocuments(context, {
        query: filters.query,
        collectionId: filters.collectionId ?? undefined,
        entity: filters.entity,
        offset: pageParam,
        signal,
      }),
    initialPageParam: 0,
    getNextPageParam: (last) => {
      const next = last.offset + last.items.length;
      return last.items.length > 0 && next < last.total ? next : undefined;
    },
    enabled: context.enabled && online,
    gcTime: 0,
    staleTime: 10_000,
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) =>
        page.items.some((doc) => doc.status === "pending" || doc.status === "processing"),
      )
        ? 5_000
        : false,
  });
}

export function useDocumentDetail(context: DocumentContext, id: string, online: boolean) {
  return useQuery({
    queryKey: [...documentQueryPrefix(context), "detail", id],
    queryFn: ({ signal }) => getDocument(context, id, signal),
    enabled: context.enabled && online && !!id,
    gcTime: 0,
    staleTime: 10_000,
    refetchInterval: (query) =>
      query.state.data?.status === "pending" || query.state.data?.status === "processing"
        ? 5_000
        : false,
  });
}

export function useDocumentPageText(
  context: DocumentContext,
  id: string,
  page: number,
  enabled: boolean,
) {
  return useQuery({
    queryKey: [...documentQueryPrefix(context), "page-text", id, page],
    queryFn: ({ signal }) => getDocumentPageText(context, id, page, signal),
    enabled: context.enabled && enabled && !!id,
    gcTime: 0,
  });
}

export function useDocumentPageImage(
  context: DocumentContext,
  id: string,
  page: number,
  enabled: boolean,
) {
  return useQuery({
    queryKey: [...documentQueryPrefix(context), "page-image", id, page],
    queryFn: ({ signal }) => getDocumentPageImage(context, id, page, signal),
    enabled: context.enabled && enabled && !!id,
    gcTime: 0,
  });
}

export function useDocumentExtraction(context: DocumentContext, id: string, enabled: boolean) {
  return useQuery({
    queryKey: [...documentQueryPrefix(context), "extraction", id],
    queryFn: ({ signal }) => getDocumentExtraction(context, id, signal),
    enabled: context.enabled && enabled && !!id,
    gcTime: 0,
  });
}
