import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { DocumentDetail } from "../components/documents/DocumentDetail";
import { DocumentCollections } from "../components/documents/DocumentCollections";
import { DocumentAiCleanupCard } from "../components/documents/DocumentAiCleanupCard";
import { DocumentAiFilingButton } from "../components/documents/DocumentAiFilingButton";
import { DocumentReminderOverview } from "../components/documents/DocumentReminderOverview";
import { DocumentList, type DocumentView } from "../components/documents/DocumentList";
import { DocumentUpload } from "../components/documents/DocumentUpload";
import { useDocumentsContext } from "../components/documents/useDocumentsContext";
import { NavIcon } from "../components/NavIcon";
import { useHouseholdDetailSearchParams } from "../hooks/useHouseholdDetailSearchParams";
import {
  DOC_TYPES,
  DOC_TYPE_LABEL,
  DOCUMENT_REVIEW_BATCH_LIMIT,
  STATUS_LABEL,
  documentDetailQueryKey,
  documentCollectionsQueryKey,
  documentErrorMessage,
  documentListQueryKey,
  documentTagsQueryKey,
  documentSummaryQueryKey,
  documentsQueryKey,
  listDocumentTags,
  listDocumentCollections,
  listDocuments,
  getDocumentSummary,
  reprocessDocument,
  reviewDocuments,
  type DocType,
  type DocumentArea,
  type DocumentLinkState,
  type DocumentReviewChanges,
  type DocumentReviewInput,
  type DocumentReviewState,
  type DocumentSort,
  type DocumentStatus,
  type HouseholdDocumentDetail,
} from "../lib/documentsApi";
import { collectionPathLabel } from "../lib/collectionTree";
import "../components/documents/documents.css";
import "../components/documents/documentsAdvanced.css";

const PAGE_SIZE = 50;
const DocumentAdvancedTools = lazy(() => import("../components/documents/DocumentAdvancedTools"));
const DETAIL_KEYS = [
  "document_id",
  "page",
  "collection_id",
  "new_collection",
  "collection_name",
] as const;
const SORT_OPTIONS: { value: DocumentSort; label: string }[] = [
  { value: "uploaded_desc", label: "Neueste Uploads" },
  { value: "uploaded_asc", label: "Älteste Uploads" },
  { value: "document_date_desc", label: "Dokumentdatum ↓" },
  { value: "document_date_asc", label: "Dokumentdatum ↑" },
  { value: "title_asc", label: "Titel A–Z" },
  { value: "title_desc", label: "Titel Z–A" },
];

type DocumentPosition = { id: string; page?: number };
type DocumentNavigation = DocumentPosition & { previous: DocumentPosition[] };
type QuickView = "all" | "inbox" | "filed" | "unlinked" | "failed" | "duplicates";
type ReviewCommand = {
  input: DocumentReviewInput;
  originId?: string;
  advance?: boolean;
  next?: DocumentPosition;
  scope: string;
  bulk?: boolean;
};

/**
 * Haushalts-DMS (docs/THEA.md 4.5): hochladen, durchsuchen, ansehen,
 * Felder bestaetigen, verknuepfen. Die Auswahl steht in der URL
 * (`/dokumente?document_id=<id>`, Deep-Link aus Thea); ein Wechsel innerhalb
 * der Seite ersetzt den Eintrag, damit "Zurueck" die Seite verlaesst statt
 * durch alle angesehenen Dokumente zu blaettern.
 */
export function DokumentePage() {
  const { householdId } = useDocumentsContext();
  const search = useHouseholdDetailSearchParams(householdId || null, DETAIL_KEYS);
  return <DocumentWorkspace key={householdId} search={search} />;
}

function DocumentWorkspace({
  search: [searchParams, setSearchParams],
}: {
  search: ReturnType<typeof useHouseholdDetailSearchParams>;
}) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const workspaceRef = useRef<HTMLElement>(null);
  const filterId = useId();
  const selectedId = searchParams.get("document_id");
  const pageParam = searchParams.get("page");
  const linkedPage =
    pageParam && /^\d{1,3}$/.test(pageParam) && Number(pageParam) >= 1 && Number(pageParam) <= 500
      ? Number(pageParam)
      : undefined;
  const selectedCollectionId = searchParams.get("collection_id");
  // Eine Akte umfasst standardmaessig ihre Unterakten; subfolders=0 nur die Akte selbst.
  const includeSubfolders = searchParams.get("subfolders") !== "0";
  const newCollectionName =
    searchParams.get("new_collection") === "1" ? (searchParams.get("collection_name") ?? "") : null;
  const selectedIdRef = useRef(selectedId);
  const [navigation, setNavigation] = useState<DocumentNavigation | null>(null);
  const activeDocument = navigation?.id === selectedId ? navigation : null;
  const [searchDraft, setSearchDraft] = useState("");
  const [search, setSearch] = useState("");
  const [docType, setDocType] = useState<DocType | "">("");
  const [status, setStatus] = useState<DocumentStatus | "">("");
  const [linkState, setLinkState] = useState<DocumentLinkState | "">("");
  const [reviewState, setReviewState] = useState<DocumentReviewState | "">("");
  const [sort, setSort] = useState<DocumentSort | "">("");
  const [tag, setTag] = useState("");
  // Allgemeine Dokumente oder Gesundheitsbelege (samt offener Vorschlaege).
  const [area, setArea] = useState<DocumentArea | "">("");
  // Ausgeblendete Duplikate als eigene Ansicht.
  const [duplicatesOnly, setDuplicatesOnly] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsId = useId();
  const [view, setView] = useState<DocumentView>("list");
  const [selectionMode, setSelectionMode] = useState(false);
  const [selection, setSelection] = useState<{ scope: string; ids: string[] }>({
    scope: "",
    ids: [],
  });
  const [reviewFeedback, setReviewFeedback] = useState<string | null>(null);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  // Suche beim Tippen, leicht verzoegert; Enter sucht sofort.
  useEffect(() => {
    const handle = window.setTimeout(() => setSearch(searchDraft.trim()), 300);
    return () => window.clearTimeout(handle);
  }, [searchDraft]);

  const params = useMemo(
    () => ({
      q: search || undefined,
      docType: docType || null,
      status: status || null,
      linkState: linkState || undefined,
      reviewState: reviewState || undefined,
      sort: sort || undefined,
      tag: tag || undefined,
      area: area || undefined,
      collectionId: selectedCollectionId,
      includeSubfolders: selectedCollectionId ? includeSubfolders : undefined,
      duplicates: duplicatesOnly ? ("only" as const) : undefined,
    }),
    [
      search,
      docType,
      status,
      linkState,
      reviewState,
      sort,
      tag,
      area,
      selectedCollectionId,
      includeSubfolders,
      duplicatesOnly,
    ],
  );
  const scope = JSON.stringify(params);
  const scopeRef = useRef(scope);
  useEffect(() => {
    scopeRef.current = scope;
  }, [scope]);
  if (selection.scope !== scope && selection.ids.length) setSelection({ scope, ids: [] });
  const tagsQuery = useQuery({
    queryKey: documentTagsQueryKey(householdId),
    queryFn: () => listDocumentTags(token, householdId),
    enabled,
    retry: false,
    staleTime: 60_000,
  });
  const tags = tagsQuery.data ?? [];
  const summaryQuery = useQuery({
    queryKey: documentSummaryQueryKey(householdId),
    queryFn: () => getDocumentSummary(token, householdId),
    enabled,
    retry: false,
    staleTime: 20_000,
    refetchInterval: (query) => ((query.state.data?.inbox_waiting ?? 0) > 0 ? 5_000 : false),
  });
  // Keine erfundenen Eingangszahlen, falls das arbeitende Backend noch den
  // aelteren API-Stand hat oder die Abfrage nicht verfuegbar ist.
  const summary = typeof summaryQuery.data?.inbox === "number" ? summaryQuery.data : undefined;
  const waitingDocuments = summary?.inbox_waiting;
  const previousWaitingDocuments = useRef(waitingDocuments);
  useEffect(() => {
    if (waitingDocuments === undefined) return;
    const previous = previousWaitingDocuments.current;
    previousWaitingDocuments.current = waitingDocuments;
    // Wenn OCR fertig ist, können erst jetzt Treffer in einer intelligenten Akte
    // sichtbar werden. Auch eine bisher leere Akte erhält dann den neuen Stand.
    if (previous && waitingDocuments === 0)
      void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
  }, [householdId, queryClient, waitingDocuments]);
  const collectionsQuery = useQuery({
    queryKey: documentCollectionsQueryKey(householdId),
    queryFn: () => listDocumentCollections(token, householdId),
    enabled,
    retry: false,
    staleTime: 20_000,
    refetchInterval: (waitingDocuments ?? 0) > 0 ? 3_000 : false,
  });
  const collections = Array.isArray(collectionsQuery.data) ? collectionsQuery.data : [];
  const activeCollection = collections.find((collection) => collection.id === selectedCollectionId);
  const listQuery = useInfiniteQuery({
    queryKey: documentListQueryKey(householdId, params),
    queryFn: ({ pageParam, signal }) =>
      listDocuments(token, householdId, { ...params, limit: PAGE_SIZE, offset: pageParam }, signal),
    initialPageParam: 0,
    getNextPageParam: (last) =>
      last.offset + last.items.length < last.total ? last.offset + last.items.length : undefined,
    enabled,
    staleTime: 10_000,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[3]?.collectionId === selectedCollectionId
        ? keepPreviousData(previous)
        : undefined,
    refetchInterval: (query) =>
      (activeCollection?.kind === "smart" && (waitingDocuments ?? 0) > 0) ||
      query.state.data?.pages.some((page) =>
        page.items.some((item) => item.status === "pending" || item.status === "processing"),
      )
        ? 3_000
        : false,
  });

  const items = useMemo(
    () => listQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [listQuery.data],
  );
  const total = listQuery.data?.pages[0]?.total ?? 0;
  // Nur ohne Unterakten zeigt die Liste genau die direkten Mitglieder der Akte.
  const listShowsDirectMembers = !includeSubfolders || (activeCollection?.child_count ?? 0) === 0;
  const existingCollectionIds = useMemo(
    () =>
      new Set(
        listQuery.isPlaceholderData || !listShowsDirectMembers ? [] : items.map((item) => item.id),
      ),
    [items, listQuery.isPlaceholderData, listShowsDirectMembers],
  );
  const filtersActive = Boolean(search || docType || status || linkState || tag || area);
  const filtered = filtersActive || Boolean(reviewState || selectedCollectionId);
  const extraFilterCount = [docType, linkState, status, tag, area].filter(Boolean).length;
  const quickView = selectedCollectionId
    ? null
    : duplicatesOnly
      ? "duplicates"
      : reviewState ||
        (status === "failed" && !linkState
          ? "failed"
          : linkState === "unlinked" && !status
            ? "unlinked"
            : !status && !linkState
              ? "all"
              : null);
  const selectQuickView = (next: QuickView) => {
    if (selectedCollectionId) {
      setSearchParams(
        (current) => {
          const params = new URLSearchParams(current);
          params.delete("collection_id");
          return params;
        },
        { replace: true },
      );
    }
    setStatus(next === "failed" ? "failed" : "");
    setLinkState(next === "unlinked" ? "unlinked" : "");
    setReviewState(next === "inbox" || next === "filed" ? next : "");
    setDuplicatesOnly(next === "duplicates");
  };
  const setIncludeSubfolders = (include: boolean) =>
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (include) next.delete("subfolders");
        else next.set("subfolders", "0");
        return next;
      },
      { replace: true },
    );
  const resetFilters = () => {
    setSearchDraft("");
    setSearch("");
    setDocType("");
    setStatus("");
    setLinkState("");
    setSort("");
    setTag("");
    setArea("");
  };

  // Akten wechseln ist bewusst unabhängig von den normalen Inbox-Filtern.
  // Das gilt auch, wenn eine Thea-Verlinkung innerhalb der Seite geöffnet wird.
  const [collectionScope, setCollectionScope] = useState(selectedCollectionId);
  if (collectionScope !== selectedCollectionId) {
    setCollectionScope(selectedCollectionId);
    if (selectedCollectionId) {
      resetFilters();
      setReviewState("");
      setDuplicatesOnly(false);
    }
  }
  const selectCollection = (collectionId: string | null) => {
    resetFilters();
    setReviewState("");
    setDuplicatesOnly(false);
    selectedIdRef.current = null;
    setNavigation(null);
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("document_id");
        next.delete("page");
        next.delete("subfolders");
        if (collectionId) next.set("collection_id", collectionId);
        else next.delete("collection_id");
        return next;
      },
      { replace: true },
    );
  };
  const handleCollectionDeleted = (collectionId: string) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (next.get("collection_id") === collectionId) next.delete("collection_id");
        return next;
      },
      { replace: true },
    );
  };
  const consumeNewCollection = useCallback(() => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("new_collection");
        next.delete("collection_name");
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);

  const reprocess = useMutation({
    mutationFn: (documentId: string) => reprocessDocument(token, householdId, documentId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) }),
  });

  const select = (documentId: string, page?: number, previous: DocumentPosition[] = []) => {
    selectedIdRef.current = documentId;
    setNavigation({ id: documentId, page, previous });
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("document_id", documentId);
        if (page !== undefined) next.set("page", String(page));
        else next.delete("page");
        return next;
      },
      { replace: true },
    );
  };
  const closeDetail = () => {
    selectedIdRef.current = null;
    setNavigation(null);
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("document_id");
        next.delete("page");
        return next;
      },
      { replace: true },
    );
  };

  const openRelated = (relatedId: string, sourcePage: number, targetPage?: number) => {
    if (!selectedId || selectedId === relatedId) return;
    select(relatedId, targetPage, [
      ...(activeDocument?.previous ?? []),
      { id: selectedId, page: sourcePage },
    ]);
  };
  const previous = activeDocument?.previous.at(-1);
  const backToDocument =
    previous && activeDocument
      ? () => select(previous.id, previous.page, activeDocument.previous.slice(0, -1))
      : undefined;

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSearch(searchDraft.trim());
  };

  const selectedIndex = items.findIndex((item) => item.id === selectedId);
  const documentsUnavailable = listQuery.isError && !listQuery.data;
  const staleDocuments = listQuery.isError && Boolean(listQuery.data);
  const retryDocuments = () => {
    void Promise.all([listQuery.refetch(), tagsQuery.refetch(), summaryQuery.refetch()]);
  };
  const previousItem = selectedIndex > 0 ? items[selectedIndex - 1] : undefined;
  const nextItem = selectedIndex >= 0 ? items[selectedIndex + 1] : undefined;
  const nextInboxItem =
    selectedIndex >= 0
      ? [...items.slice(selectedIndex + 1), ...items.slice(0, selectedIndex)].find(
          (item) => item.filed_at === null && item.status === "ready",
        )
      : undefined;

  const review = useMutation({
    mutationFn: (command: ReviewCommand) => reviewDocuments(token, householdId, command.input),
    onMutate: () => {
      setReviewFeedback(null);
    },
    onSuccess: (result, command) => {
      // Die Antwort ist der gespeicherte Stand. Nicht auf das Nachladen aller
      // Listenseiten warten, bevor der Nutzer das naechste Dokument sieht.
      for (const item of result.items) {
        queryClient.setQueryData<HouseholdDocumentDetail>(
          documentDetailQueryKey(householdId, item.id),
          (old) => (old ? { ...old, ...item } : old),
        );
      }
      setSelection({ scope: scopeRef.current, ids: [] });
      const count = result.items.length;
      setReviewFeedback(
        `${count} ${count === 1 ? "Dokument" : "Dokumente"} ${command.input.state === "filed" ? "abgelegt" : "in den Eingang verschoben"}.`,
      );
      if (
        command.advance &&
        command.originId &&
        selectedIdRef.current === command.originId &&
        scopeRef.current === command.scope
      ) {
        if (command.next) select(command.next.id, command.next.page);
        else closeDetail();
      }
      void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
    },
    onError: (_error, command) => {
      if (command.input.changes && command.originId) {
        // Bei einem konkurrierenden Bearbeiter keine alten Vorschlaege weiter
        // anbieten; der naechste Versuch verwendet den aktuellen Stand.
        void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
      }
    },
  });

  const batchTarget: DocumentReviewState = reviewState === "filed" ? "inbox" : "filed";
  const eligibleIds = useMemo(
    () =>
      new Set(
        items
          .filter((item) =>
            batchTarget === "filed"
              ? item.filed_at === null && item.status === "ready"
              : Boolean(item.filed_at),
          )
          .map((item) => item.id),
      ),
    [items, batchTarget],
  );
  const selectedIds = new Set(
    selection.scope === scope ? selection.ids.filter((id) => eligibleIds.has(id)) : [],
  );
  const selectionDisabled =
    review.isPending || listQuery.isPlaceholderData || listQuery.isFetching || listQuery.isError;
  const selectLimit = Math.min(eligibleIds.size, DOCUMENT_REVIEW_BATCH_LIMIT);
  const toggleSelection = (id: string, checked: boolean) => {
    if (selectionDisabled || !eligibleIds.has(id)) return;
    setSelection((current) => {
      const next = new Set(
        current.scope === scope ? current.ids.filter((item) => eligibleIds.has(item)) : [],
      );
      if (checked && next.size < DOCUMENT_REVIEW_BATCH_LIMIT) next.add(id);
      else if (!checked) next.delete(id);
      return { scope, ids: [...next] };
    });
  };
  const runBatchReview = () => {
    if (!selectedIds.size || selectionDisabled) return;
    const originId = selectedId && selectedIds.has(selectedId) ? selectedId : undefined;
    const advance = Boolean(originId && (reviewState === "inbox" || reviewState === "filed"));
    review.mutate({
      input: { document_ids: [...selectedIds], state: batchTarget },
      originId,
      advance,
      scope,
      bulk: true,
    });
  };
  const runSingleReview = (state: DocumentReviewState, changes?: DocumentReviewChanges) => {
    if (!selectedId || review.isPending) return;
    const advance =
      (reviewState === "inbox" && state === "filed") ||
      (reviewState === "filed" && state === "inbox");
    review.mutate({
      input: { document_ids: [selectedId], state, ...(changes ? { changes } : {}) },
      originId: selectedId,
      advance,
      scope,
      next:
        advance && state === "filed" && nextInboxItem
          ? { id: nextInboxItem.id, page: nextInboxItem.search_pages?.[0] }
          : undefined,
    });
  };

  const activeFilters = [
    docType && { key: "type", label: DOC_TYPE_LABEL[docType], clear: () => setDocType("") },
    tag && { key: "tag", label: tag, clear: () => setTag("") },
    area && {
      key: "area",
      label: area === "health" ? "Gesundheitsbelege" : "Allgemeine Dokumente",
      clear: () => setArea(""),
    },
    status &&
      quickView !== "failed" && {
        key: "status",
        label: STATUS_LABEL[status],
        clear: () => setStatus(""),
      },
    linkState &&
      quickView !== "unlinked" && {
        key: "link",
        label: linkState === "linked" ? "Mit Verknüpfung" : "Ohne Verknüpfung",
        clear: () => setLinkState(""),
      },
  ];

  return (
    <section className="page documents-page" ref={workspaceRef}>
      <header className="page-header documents-page-header">
        <h1 className="page-heading">Dokumente</h1>
        <form
          className="documents-search"
          role="search"
          aria-label="Dokumente durchsuchen"
          onSubmit={submitSearch}
        >
          <label>
            <span className="documents-visually-hidden">Volltextsuche</span>
            <input
              className="form-input"
              type="search"
              value={searchDraft}
              placeholder="Titel, Inhalt oder Tag suchen …"
              onChange={(event) => setSearchDraft(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="documents-search-submit"
            aria-label="Suchen"
            title="Suchen"
          >
            <NavIcon name="search" className="documents-icon" />
          </button>
        </form>
        {canEdit ? (
          <DocumentUpload
            workspaceDropTarget={workspaceRef}
            collection={
              activeCollection?.kind === "manual"
                ? { id: activeCollection.id, name: collectionPathLabel(activeCollection) }
                : undefined
            }
            onOpenDocument={(documentId) => select(documentId)}
          />
        ) : (
          <span
            className="documents-chip"
            title="Hochladen und Bearbeiten ist der Bearbeitungsrolle vorbehalten"
          >
            Nur lesen
          </span>
        )}
      </header>

      <div className="documents-toolbar">
        <nav className="documents-quick-views" aria-label="Dokumentansichten">
          <button
            type="button"
            aria-pressed={quickView === "inbox"}
            disabled={!summary}
            title={
              summary
                ? `${summary.inbox} Dokumente im Posteingang`
                : "Posteingang wird geladen oder ist nicht verfügbar"
            }
            onClick={() => selectQuickView("inbox")}
          >
            <NavIcon name="inbox" className="documents-icon" /> Posteingang
            {summary && (
              <span className="documents-view-count" aria-hidden="true">
                {summary.inbox}
              </span>
            )}
          </button>
          <button
            type="button"
            aria-pressed={quickView === "all"}
            onClick={() => selectQuickView("all")}
          >
            <NavIcon name="folder" className="documents-icon" /> Alle
          </button>
          <button
            type="button"
            aria-pressed={quickView === "filed"}
            disabled={!summary}
            onClick={() => selectQuickView("filed")}
            title="Bereits abgelegte Dokumente"
          >
            <span className="documents-checked-icon" aria-hidden="true">
              ✓
            </span>{" "}
            Abgelegt
          </button>
          <button
            type="button"
            aria-pressed={quickView === "unlinked"}
            onClick={() => selectQuickView("unlinked")}
            title="Dokumente ohne Verknüpfung zu einem Haushaltsobjekt"
          >
            <NavIcon name="file-text" className="documents-icon" /> Ohne Zuordnung
          </button>
          <button
            type="button"
            aria-pressed={quickView === "failed"}
            onClick={() => selectQuickView("failed")}
          >
            <span className="documents-alert-icon" aria-hidden="true">
              !
            </span>{" "}
            Fehler
            {Boolean(summary?.failed) && (
              <span className="documents-view-count documents-view-count--error" aria-hidden="true">
                {summary?.failed}
              </span>
            )}
          </button>
          {Boolean(summary?.duplicates) && (
            <button
              type="button"
              aria-pressed={quickView === "duplicates"}
              onClick={() => selectQuickView("duplicates")}
              title="Ausgeblendete Duplikate (gleicher Inhalt wie ein anderes Dokument)"
            >
              <NavIcon name="file-text" className="documents-icon" /> Duplikate
              <span className="documents-view-count" aria-hidden="true">
                {summary?.duplicates}
              </span>
            </button>
          )}
        </nav>
        <div className="documents-toolbar-controls">
          {summary && canEdit && (
            <button
              type="button"
              className="btn-secondary documents-selection-toggle"
              aria-pressed={selectionMode}
              disabled={review.isPending}
              onClick={() => {
                setSelectionMode((current) => !current);
                setSelection({ scope, ids: [] });
              }}
            >
              <span className="documents-checked-icon" aria-hidden="true">
                ✓
              </span>{" "}
              Auswahl
            </button>
          )}
          <button
            type="button"
            className="btn-secondary documents-filter-toggle"
            aria-expanded={filtersOpen}
            aria-controls={filterId}
            onClick={() => setFiltersOpen((open) => !open)}
          >
            <NavIcon name="sliders" className="documents-icon" /> Filter
            {extraFilterCount > 0 && (
              <span className="documents-filter-badge">{extraFilterCount}</span>
            )}
          </button>
          <label className="documents-sort-field">
            <span className="documents-visually-hidden">Sortieren</span>
            <select
              className="form-input"
              value={sort}
              onChange={(event) => setSort(event.target.value as DocumentSort | "")}
              title="Sortieren"
            >
              <option value="">{search ? "Relevanz" : "Neueste zuerst"}</option>
              {SORT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <div className="documents-view-switch" role="group" aria-label="Darstellung">
            <button
              type="button"
              aria-label="Listenansicht"
              title="Liste"
              aria-pressed={view === "list"}
              onClick={() => setView("list")}
            >
              <NavIcon name="list" className="documents-icon" />
            </button>
            <button
              type="button"
              aria-label="Vorschauansicht"
              title="Vorschau"
              aria-pressed={view === "grid"}
              onClick={() => setView("grid")}
            >
              <NavIcon name="dashboard" className="documents-icon" />
            </button>
          </div>
        </div>
      </div>
      <DocumentCollections
        collections={collections}
        selectedId={selectedCollectionId}
        loading={collectionsQuery.isLoading}
        error={collectionsQuery.isError}
        onRetry={() => void collectionsQuery.refetch()}
        onSelect={selectCollection}
        onDeleted={handleCollectionDeleted}
        newCollectionName={newCollectionName}
        onConsumeNewCollection={consumeNewCollection}
        existingIds={existingCollectionIds}
        includeSubfolders={includeSubfolders}
        onIncludeSubfoldersChange={setIncludeSubfolders}
      />
      {!selectedCollectionId && <DocumentAiCleanupCard documentCount={summary?.total} />}
      <div className="documents-advanced-toolbar">
        <button
          type="button"
          className="btn-secondary"
          aria-expanded={toolsOpen}
          aria-controls={toolsId}
          onClick={() => setToolsOpen((open) => !open)}
        >
          <NavIcon name="sparkles" className="documents-icon" /> Wissen & Werkzeuge
        </button>
        <DocumentAiFilingButton onOpenDocument={(documentId) => select(documentId)} />
        <DocumentReminderOverview onOpenDocument={(id, page) => select(id, page)} />
      </div>
      {toolsOpen && (
        <div
          id={toolsId}
          className="documents-advanced-tools"
          aria-label="Wissen und Dokumentwerkzeuge"
        >
          <Suspense
            fallback={
              <p className="documents-muted" role="status">
                Werkzeuge werden geladen …
              </p>
            }
          >
            <DocumentAdvancedTools
              collection={activeCollection}
              onOpenDocument={(id, page) => select(id, page)}
            />
          </Suspense>
        </div>
      )}
      {filtersOpen && (
        <div className="documents-more-filters" id={filterId} aria-label="Dokumentfilter">
          <div className="documents-more-filters__fields">
            <label className="documents-filter-field">
              <span>Typ</span>
              <select
                className="form-input"
                value={docType}
                onChange={(event) => setDocType(event.target.value as DocType | "")}
              >
                <option value="">Alle Typen</option>
                {DOC_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {DOC_TYPE_LABEL[type]}
                  </option>
                ))}
              </select>
            </label>
            <label className="documents-filter-field">
              <span>Tag</span>
              <select
                className="form-input"
                value={tag}
                onChange={(event) => setTag(event.target.value)}
                disabled={!tag && tags.length === 0}
              >
                <option value="">{tagsQuery.isLoading ? "Tags laden …" : "Alle Tags"}</option>
                {tag && !tags.includes(tag) && <option value={tag}>{tag}</option>}
                {tags.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="documents-filter-field">
              <span>Bereich</span>
              <select
                className="form-input"
                value={area}
                onChange={(event) => setArea(event.target.value as DocumentArea | "")}
              >
                <option value="">Alle Dokumente</option>
                <option value="general">Allgemeine Dokumente</option>
                <option value="health">
                  Gesundheitsbelege
                  {summary?.health_suggested ? ` (${summary.health_suggested} Vorschläge)` : ""}
                </option>
              </select>
            </label>
            <label className="documents-filter-field">
              <span>Verknüpfung</span>
              <select
                className="form-input"
                value={linkState}
                onChange={(event) => setLinkState(event.target.value as DocumentLinkState | "")}
              >
                <option value="">Alle</option>
                <option value="linked">Mit Verknüpfung</option>
                <option value="unlinked">Ohne Verknüpfung</option>
              </select>
            </label>
            <label className="documents-filter-field">
              <span>Status</span>
              <select
                className="form-input"
                value={status}
                onChange={(event) => setStatus(event.target.value as DocumentStatus | "")}
              >
                <option value="">Alle</option>
                {(Object.keys(STATUS_LABEL) as DocumentStatus[]).map((value) => (
                  <option key={value} value={value}>
                    {STATUS_LABEL[value]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {tagsQuery.isError && !listQuery.isError && (
            <p className="documents-muted documents-tag-notice" role="status">
              Tags sind momentan nicht verfügbar.{" "}
              <button
                type="button"
                className="documents-link-button"
                onClick={() => void tagsQuery.refetch()}
              >
                Tags neu laden
              </button>
            </p>
          )}
        </div>
      )}

      <div className="documents-workspace">
        <div
          className="documents-list-panel"
          aria-busy={listQuery.isPlaceholderData || listQuery.isLoading}
        >
          <div className="documents-results-bar">
            {!documentsUnavailable && enabled && (
              <div className="documents-result-info">
                <p className="documents-count" aria-live="polite">
                  {listQuery.isLoading
                    ? "Dokumente werden geladen …"
                    : listQuery.isPlaceholderData
                      ? "Ansicht wird aktualisiert …"
                      : search
                        ? `${total} Treffer für „${search}“`
                        : `${total} ${total === 1 ? "Dokument" : "Dokumente"}`}
                  {staleDocuments && " · letzter Stand"}
                </p>
                {reviewState === "inbox" && summary && !filtersActive && summary.inbox > 0 && (
                  <span className="documents-inbox-summary">
                    {[
                      summary.inbox_ready ? `${summary.inbox_ready} bereit` : "",
                      summary.inbox_waiting ? `${summary.inbox_waiting} in Verarbeitung` : "",
                      summary.inbox_failed ? `${summary.inbox_failed} mit Fehler` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                )}
              </div>
            )}
            <div className="documents-active-filters">
              {activeFilters.map(
                (filter) =>
                  filter && (
                    <button
                      type="button"
                      key={filter.key}
                      className="documents-active-filter"
                      aria-label={`Filter ${filter.label} entfernen`}
                      onClick={filter.clear}
                    >
                      {filter.label}
                      <span aria-hidden="true">×</span>
                    </button>
                  ),
              )}
              {(filtersActive || sort || searchDraft.trim()) && (
                <button
                  type="button"
                  className="documents-link-button documents-filter-reset"
                  onClick={resetFilters}
                >
                  Filter zurücksetzen
                </button>
              )}
            </div>
          </div>
          {selectionMode && summary && canEdit && !documentsUnavailable && (
            <div className="documents-bulk-bar" role="group" aria-label="Mehrfachauswahl">
              <button
                type="button"
                className="btn-secondary"
                disabled={selectionDisabled || selectLimit === 0}
                onClick={() =>
                  setSelection({
                    scope,
                    ids:
                      selectedIds.size === selectLimit
                        ? []
                        : [...eligibleIds].slice(0, DOCUMENT_REVIEW_BATCH_LIMIT),
                  })
                }
              >
                {selectedIds.size === selectLimit && selectLimit > 0
                  ? "Auswahl leeren"
                  : batchTarget === "filed"
                    ? `Bereite auswählen (${selectLimit})`
                    : `Geladene auswählen (${selectLimit})`}
              </button>
              <span className="documents-muted" aria-live="polite">
                {selectedIds.size} ausgewählt
                {eligibleIds.size > DOCUMENT_REVIEW_BATCH_LIMIT &&
                  ` · max. ${DOCUMENT_REVIEW_BATCH_LIMIT} je Aktion`}
              </span>
              <button
                type="button"
                className="btn-primary"
                disabled={!selectedIds.size || selectionDisabled}
                title={
                  batchTarget === "filed"
                    ? "Sammelablage ohne individuelle Ablagevorschläge"
                    : undefined
                }
                onClick={runBatchReview}
              >
                {review.isPending
                  ? "Wird gespeichert …"
                  : batchTarget === "filed"
                    ? `${selectedIds.size} ablegen`
                    : `${selectedIds.size} in Eingang verschieben`}
              </button>
              <button
                type="button"
                className="documents-link-button"
                disabled={review.isPending}
                onClick={() => {
                  setSelectionMode(false);
                  setSelection({ scope, ids: [] });
                }}
              >
                Auswahl beenden
              </button>
            </div>
          )}
          {reviewFeedback && (
            <div className="documents-review-feedback" role="status">
              <span aria-hidden="true">✓</span>
              {reviewFeedback}
              <button
                type="button"
                aria-label="Meldung schließen"
                onClick={() => setReviewFeedback(null)}
              >
                ×
              </button>
            </div>
          )}
          {review.error && review.variables?.bulk && (
            <p className="documents-error" role="alert">
              {documentErrorMessage(review.error)}
            </p>
          )}
          {summaryQuery.isError && !summary && !listQuery.isError && (
            <p className="documents-muted documents-tag-notice" role="status">
              Der Posteingang ist momentan nicht verfügbar.{" "}
              <button
                type="button"
                className="documents-link-button"
                onClick={() => void summaryQuery.refetch()}
              >
                Neu laden
              </button>
            </p>
          )}
          {listQuery.isError && (
            <div className="documents-state documents-state--error" role="alert">
              <span className="documents-state-icon" aria-hidden="true">
                <NavIcon name="folder" className="documents-icon" />
              </span>
              <div className="documents-state-copy">
                <strong>
                  {staleDocuments
                    ? "Dokumente konnten nicht aktualisiert werden"
                    : "Dokumente momentan nicht verfügbar"}
                </strong>
                <p>
                  {staleDocuments
                    ? "Der letzte geladene Stand bleibt sichtbar."
                    : "Die Verbindung zur Dokumentenablage konnte nicht hergestellt werden."}
                </p>
                <details className="documents-state-details">
                  <summary>Technische Details</summary>
                  <p>{documentErrorMessage(listQuery.error)}</p>
                </details>
              </div>
              <button
                type="button"
                className="btn-secondary"
                onClick={retryDocuments}
                disabled={listQuery.isFetching || tagsQuery.isFetching}
              >
                Erneut laden
              </button>
            </div>
          )}
          {!enabled ? (
            <div className="documents-state documents-empty">
              <strong>Wähle einen Haushalt aus.</strong>
            </div>
          ) : documentsUnavailable ? null : listQuery.isLoading ? (
            <div className="documents-loading" aria-hidden="true">
              {[0, 1, 2].map((row) => (
                <div key={row} className="documents-loading-row">
                  <span />
                  <span />
                </div>
              ))}
            </div>
          ) : !listQuery.isPlaceholderData && items.length === 0 ? (
            <div className="documents-state documents-empty">
              <span className="documents-state-icon" aria-hidden="true">
                <NavIcon name={filtered ? "search" : "file-text"} className="documents-icon" />
              </span>
              <div className="documents-state-copy">
                <strong>
                  {activeCollection && !filtersActive && !reviewState
                    ? "Diese Akte ist noch leer"
                    : !filtersActive && reviewState === "inbox"
                      ? "Posteingang leer"
                      : !filtersActive && reviewState === "filed"
                        ? "Noch keine abgelegten Dokumente"
                        : filtered
                          ? "Keine Treffer"
                          : "Noch keine Dokumente"}
                </strong>
                <p>
                  {activeCollection && !filtersActive && !reviewState
                    ? activeCollection.kind === "manual"
                      ? canEdit
                        ? "Füge vorhandene Dokumente hinzu oder lade neue hoch."
                        : "Hier erscheinen zugeordnete Dokumente."
                      : "Passende Dokumente erscheinen automatisch."
                    : !filtersActive && reviewState === "inbox"
                      ? "Neue Dokumente landen hier."
                      : !filtersActive && reviewState === "filed"
                        ? "Geprüfte Dokumente aus dem Posteingang erscheinen hier."
                        : filtered
                          ? "Passe Suche oder Filter an."
                          : canEdit
                            ? "Dateien hier ablegen oder oben hochladen."
                            : "Hier erscheint die Dokumentenablage des Haushalts."}
                </p>
              </div>
            </div>
          ) : (
            <DocumentList
              items={items}
              selectedId={selectedId}
              onSelect={select}
              view={view}
              canEdit={canEdit}
              onReprocess={(documentId) => reprocess.mutate(documentId)}
              reprocessingId={reprocess.isPending ? (reprocess.variables ?? null) : null}
              showInboxStatus={Boolean(summary) && reviewState !== "inbox"}
              selection={
                selectionMode && summary && canEdit
                  ? {
                      selectedIds,
                      eligibleIds,
                      onToggle: toggleSelection,
                      disabled: selectionDisabled,
                      limitReached: selectedIds.size >= DOCUMENT_REVIEW_BATCH_LIMIT,
                    }
                  : undefined
              }
            />
          )}
          {reprocess.error && (
            <p className="documents-error" role="alert">
              {documentErrorMessage(reprocess.error)}
            </p>
          )}
          {listQuery.hasNextPage && !listQuery.isPlaceholderData && (
            <button
              type="button"
              className="btn-secondary documents-more"
              onClick={() => void listQuery.fetchNextPage()}
              disabled={listQuery.isFetching || review.isPending}
            >
              {listQuery.isFetchingNextPage ? "Wird geladen …" : "Weitere laden"}
            </button>
          )}
        </div>
      </div>
      {selectedId && (
        <DocumentDetail
          key={`${selectedId}:${linkedPage ?? ""}`}
          documentId={selectedId}
          initialPage={linkedPage}
          onClose={closeDetail}
          onBack={backToDocument}
          onDeleted={closeDetail}
          onOpenDocument={openRelated}
          reviewAction={
            summary && canEdit
              ? {
                  pending: review.isPending,
                  error:
                    review.error &&
                    !review.variables?.bulk &&
                    review.variables?.originId === selectedId
                      ? documentErrorMessage(review.error)
                      : null,
                  continueAfter:
                    reviewState === "inbox" &&
                    Boolean(nextInboxItem) &&
                    !listQuery.isPlaceholderData,
                  onReview: runSingleReview,
                }
              : undefined
          }
          collectionNavigation={
            selectedIndex >= 0 && !listQuery.isPlaceholderData
              ? {
                  position: selectedIndex + 1,
                  count: items.length,
                  hasMore: listQuery.hasNextPage,
                  onPrevious: previousItem
                    ? () => select(previousItem.id, previousItem.search_pages?.[0])
                    : undefined,
                  onNext: nextItem
                    ? () => select(nextItem.id, nextItem.search_pages?.[0])
                    : undefined,
                }
              : undefined
          }
        />
      )}
    </section>
  );
}
