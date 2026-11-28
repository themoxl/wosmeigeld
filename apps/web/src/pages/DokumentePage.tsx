import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { DocumentDetail } from "../components/documents/DocumentDetail";
import { DocumentList } from "../components/documents/DocumentList";
import { DocumentUpload } from "../components/documents/DocumentUpload";
import { useDocumentsContext } from "../components/documents/useDocumentsContext";
import {
  DOC_TYPES,
  DOC_TYPE_LABEL,
  STATUS_LABEL,
  documentErrorMessage,
  documentListQueryKey,
  documentsQueryKey,
  listDocuments,
  reprocessDocument,
  type DocType,
  type DocumentStatus,
} from "../lib/documentsApi";
import "../components/documents/documents.css";

const PAGE_SIZE = 50;

type LinkFilter = "all" | "linked" | "unlinked";

/**
 * Haushalts-DMS (docs/THEA.md 4.5): hochladen, durchsuchen, ansehen,
 * Felder bestaetigen, verknuepfen. Die Auswahl steht in der URL
 * (`/dokumente?document_id=<id>`, Deep-Link aus Thea); ein Wechsel innerhalb
 * der Seite ersetzt den Eintrag, damit "Zurueck" die Seite verlaesst statt
 * durch alle angesehenen Dokumente zu blaettern.
 */
export function DokumentePage() {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedId = searchParams.get("document_id");
  const [openPage, setOpenPage] = useState<number | undefined>(undefined);
  const [searchDraft, setSearchDraft] = useState("");
  const [search, setSearch] = useState("");
  const [docType, setDocType] = useState<DocType | "">("");
  const [status, setStatus] = useState<DocumentStatus | "">("");
  const [linkFilter, setLinkFilter] = useState<LinkFilter>("all");
  const detailRef = useRef<HTMLDivElement>(null);

  // Suche beim Tippen, leicht verzoegert; Enter sucht sofort.
  useEffect(() => {
    const handle = window.setTimeout(() => setSearch(searchDraft.trim()), 300);
    return () => window.clearTimeout(handle);
  }, [searchDraft]);

  const params = useMemo(
    () => ({ q: search || undefined, docType: docType || null, status: status || null }),
    [search, docType, status],
  );
  const listQuery = useInfiniteQuery({
    queryKey: documentListQueryKey(householdId, params),
    queryFn: ({ pageParam }) =>
      listDocuments(token, householdId, { ...params, limit: PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last) =>
      last.offset + last.items.length < last.total ? last.offset + last.items.length : undefined,
    enabled,
    placeholderData: keepPreviousData,
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) =>
        page.items.some((item) => item.status === "pending" || item.status === "processing"),
      )
        ? 3_000
        : false,
  });

  const loaded = useMemo(
    () => listQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [listQuery.data],
  );
  const total = listQuery.data?.pages[0]?.total ?? 0;
  const items = loaded.filter((item) =>
    linkFilter === "all" ? true : linkFilter === "linked" ? item.link_count > 0 : item.link_count === 0,
  );
  const duplicateShas = useMemo(() => {
    const seen = new Map<string, number>();
    for (const item of loaded) seen.set(item.sha256, (seen.get(item.sha256) ?? 0) + 1);
    return new Set([...seen].filter(([, count]) => count > 1).map(([sha]) => sha));
  }, [loaded]);
  const filtered = Boolean(search || docType || status || linkFilter !== "all");

  const reprocess = useMutation({
    mutationFn: (documentId: string) => reprocessDocument(token, householdId, documentId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) }),
  });

  const select = (documentId: string, page?: number) => {
    setOpenPage(page);
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("document_id", documentId);
        return next;
      },
      { replace: true },
    );
  };
  const closeDetail = () => {
    setOpenPage(undefined);
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("document_id");
        return next;
      },
      { replace: true },
    );
  };

  // Auf schmalen Bildschirmen steht das Detail unter der Liste.
  useEffect(() => {
    if (selectedId) detailRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedId]);

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSearch(searchDraft.trim());
  };

  return (
    <section className="page documents-page">
      <header className="page-header documents-page-header">
        <div>
          <span className="documents-eyebrow">HAUSHALT</span>
          <h1 className="page-heading">Dokumente</h1>
          <p className="documents-muted">
            Verträge, Policen, Rechnungen und Bescheide an einem Ort – durchsuchbar, mit Fundstelle
            zu jeder erkannten Angabe.
          </p>
        </div>
      </header>

      {canEdit ? (
        <DocumentUpload onOpenDocument={(documentId) => select(documentId)} />
      ) : (
        <p className="documents-muted">Hochladen und Bearbeiten ist der Bearbeitungsrolle vorbehalten.</p>
      )}

      <div className="documents-toolbar" role="search" aria-label="Dokumente durchsuchen und filtern">
        <form className="documents-search" onSubmit={submitSearch}>
          <label>
            <span className="documents-visually-hidden">Volltextsuche</span>
            <input
              className="form-input"
              type="search"
              value={searchDraft}
              placeholder="Suche in Titel, Dateiname, Notiz und Text"
              onChange={(event) => setSearchDraft(event.target.value)}
            />
          </label>
          <button type="submit" className="btn-secondary">
            Suchen
          </button>
        </form>
        <label className="documents-inline-field">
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
        <label className="documents-inline-field">
          <span>Verknüpfung</span>
          <select
            className="form-input"
            value={linkFilter}
            onChange={(event) => setLinkFilter(event.target.value as LinkFilter)}
          >
            <option value="all">Alle</option>
            <option value="linked">Mit Verknüpfung</option>
            <option value="unlinked">Ohne Verknüpfung</option>
          </select>
        </label>
        <label className="documents-inline-field">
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

      <div
        className={
          selectedId ? "documents-workspace documents-workspace--split" : "documents-workspace"
        }
      >
        <div className="documents-list-panel">
          <p className="documents-count" aria-live="polite">
            {listQuery.isLoading
              ? "Dokumente werden geladen …"
              : search
                ? `${total} Treffer für „${search}“`
                : `${total} ${total === 1 ? "Dokument" : "Dokumente"}`}
            {linkFilter !== "all" && !listQuery.isLoading
              ? ` · ${items.length} davon ${linkFilter === "linked" ? "verknüpft" : "ohne Verknüpfung"}`
              : ""}
          </p>
          {listQuery.error ? (
            <div className="documents-error" role="alert">
              Die Dokumente konnten nicht geladen werden. {documentErrorMessage(listQuery.error)}{" "}
              <button type="button" className="btn-secondary" onClick={() => void listQuery.refetch()}>
                Erneut laden
              </button>
            </div>
          ) : !listQuery.isLoading && items.length === 0 ? (
            <div className="documents-empty">
              <strong>{filtered ? "Keine Treffer" : "Noch keine Dokumente"}</strong>
              <p className="documents-muted">
                {filtered
                  ? "Passe Suche oder Filter an."
                  : "Lade Verträge, Policen, Rechnungen oder Bescheide hoch. Der Text wird gelesen und ist danach durchsuchbar."}
              </p>
            </div>
          ) : (
            <DocumentList
              items={items}
              selectedId={selectedId}
              onSelect={select}
              duplicateShas={duplicateShas}
              canEdit={canEdit}
              onReprocess={(documentId) => reprocess.mutate(documentId)}
              reprocessingId={reprocess.isPending ? (reprocess.variables ?? null) : null}
            />
          )}
          {reprocess.error && (
            <p className="documents-error" role="alert">
              {documentErrorMessage(reprocess.error)}
            </p>
          )}
          {listQuery.hasNextPage && (
            <button
              type="button"
              className="btn-secondary documents-more"
              onClick={() => void listQuery.fetchNextPage()}
              disabled={listQuery.isFetchingNextPage}
            >
              {listQuery.isFetchingNextPage ? "Wird geladen …" : "Weitere laden"}
            </button>
          )}
        </div>

        {selectedId && (
          <div ref={detailRef} className="documents-detail-panel">
            <DocumentDetail
              key={`${selectedId}:${openPage ?? ""}`}
              documentId={selectedId}
              initialPage={openPage}
              onClose={closeDetail}
              onDeleted={closeDetail}
              onOpenDocument={(documentId) => select(documentId)}
            />
          </div>
        )}
      </div>
    </section>
  );
}
