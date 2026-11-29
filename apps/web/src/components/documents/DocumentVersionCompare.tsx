import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";
import { useFormatDate } from "../../hooks/useProfile";
import {
  DOC_TYPE_LABEL,
  documentDetailQueryKey,
  documentsQueryKey,
  getDocument,
  listDocuments,
  updateDocument,
  type DocumentStatus,
} from "../../lib/documentsApi";
import {
  compareDocumentVersions,
  suggestDocumentVersions,
  type DocumentComparisonSide,
  type DocumentVersionMeta,
} from "../../lib/documentVersionsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentVersionCompare.css";

interface Props {
  documentId: string;
  documentStatus: DocumentStatus;
  supersedesId: string | null;
  onOpenDocument?: (id: string, page: number) => void;
}

export function DocumentVersionCompare(props: Props) {
  if (props.documentStatus !== "ready") return null;
  return <VersionWorkspace key={props.documentId} {...props} />;
}

function VersionWorkspace({ documentId, supersedesId, onOpenDocument }: Props) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const { formatDate } = useFormatDate();
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState(supersedesId ?? "");
  const [olderPage, setOlderPage] = useState(1);
  const [newerPage, setNewerPage] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saved, setSaved] = useState(false);

  const suggestions = useQuery({
    queryKey: [...documentsQueryKey(householdId), "version-suggestions", documentId],
    queryFn: () => suggestDocumentVersions(token, householdId, documentId),
    enabled: enabled && open && !supersedesId,
    retry: false,
    staleTime: 30_000,
  });
  const candidates = Array.isArray(suggestions.data?.candidates) ? suggestions.data.candidates : [];
  const chosenCandidate = candidates.find((item) => item.id === selectedId);
  const otherDocsQuery = useQuery({
    queryKey: [...documentsQueryKey(householdId), "version-search", search],
    queryFn: ({ signal }) =>
      listDocuments(token, householdId, { q: search, status: "ready", limit: 20 }, signal),
    enabled: enabled && open && search.length >= 2,
    retry: false,
  });
  const others = (
    Array.isArray(otherDocsQuery.data?.items) ? otherDocsQuery.data.items : []
  ).filter((doc) => doc.id !== documentId);
  const comparison = useQuery({
    queryKey: [
      ...documentsQueryKey(householdId),
      "version-comparison",
      documentId,
      selectedId,
      olderPage,
      newerPage,
    ],
    queryFn: ({ signal }) =>
      compareDocumentVersions(
        token,
        householdId,
        selectedId,
        documentId,
        olderPage,
        newerPage,
        signal,
      ),
    enabled: enabled && open && !!selectedId && selectedId !== documentId,
    retry: false,
  });
  const result = comparison.data;
  const confirm = useMutation({
    mutationFn: async (olderId: string) => {
      // Ein inzwischen gelinktes Dokument nie versehentlich umhängen. Auch
      // die vorgeschlagene Identität/Datierung vor der Übernahme erneut prüfen.
      const current = await getDocument(token, householdId, documentId);
      if (current.supersedes_id || current.is_superseded) {
        throw new Error("Die Versionskette wurde bereits geändert. Lade das Dokument bitte neu.");
      }
      const fresh = await suggestDocumentVersions(token, householdId, documentId);
      if (!fresh.candidates.some((item) => item.id === olderId)) {
        throw new Error("Der Vorschlag hat sich geändert. Bitte prüfe die Version erneut.");
      }
      return updateDocument(token, householdId, documentId, { supersedes_id: olderId });
    },
    onSuccess: (updated) => {
      setConfirming(false);
      setSaved(true);
      queryClient.setQueryData(documentDetailQueryKey(householdId, documentId), updated);
      void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
    },
  });

  function choose(id: string) {
    setSelectedId(id);
    setOlderPage(1);
    setNewerPage(1);
    setConfirming(false);
    setSaved(false);
    confirm.reset();
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    setSearch(searchInput.trim().slice(0, 200));
  }

  function metaLabel(item: DocumentVersionMeta) {
    return [
      item.title,
      item.document_date && formatDate(item.document_date),
      item.doc_type && DOC_TYPE_LABEL[item.doc_type],
    ]
      .filter(Boolean)
      .join(" · ");
  }

  function pageControls(
    side: DocumentComparisonSide,
    page: number,
    setPage: (page: number) => void,
    label: string,
  ) {
    return (
      <div className="document-version-side">
        <strong>
          {label}: {side.document.title}
        </strong>
        <span className="documents-muted">
          {side.document.document_date
            ? formatDate(side.document.document_date)
            : "Ohne Dokumentdatum"}
        </span>
        <div className="document-version-pages">
          <button
            type="button"
            className="btn-secondary"
            aria-label={`${label} vorherige Seite`}
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            ‹
          </button>
          <span>
            Seite {page} / {side.document.page_count ?? "?"}
          </span>
          <button
            type="button"
            className="btn-secondary"
            aria-label={`${label} nächste Seite`}
            disabled={!side.document.page_count || page >= side.document.page_count}
            onClick={() => setPage(page + 1)}
          >
            ›
          </button>
        </div>
        {onOpenDocument && side.page_available ? (
          <button
            type="button"
            className="documents-link-button"
            onClick={() => onOpenDocument(side.document.id, page)}
          >
            Quelle öffnen
          </button>
        ) : null}
        {!side.page_available ? (
          <span className="documents-muted">Kein Seitentext vorhanden.</span>
        ) : null}
      </div>
    );
  }

  return (
    <section aria-labelledby={headingId} className="document-version-compare">
      <div className="document-version-heading">
        <h3 id={headingId}>Versionen</h3>
        <button
          type="button"
          className="btn-secondary"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            setConfirming(false);
          }}
        >
          {open ? "Schließen" : "Vergleichen"}
        </button>
      </div>
      {open && (
        <div className="document-version-content">
          <p className="documents-muted">
            Nur erkannter Text, kein visueller PDF-Vergleich und keine rechtliche Bewertung. Links
            werden nicht automatisch geändert.
          </p>
          {supersedesId ? (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => choose(supersedesId)}
              disabled={selectedId === supersedesId}
            >
              Verknüpften Vorgänger vergleichen
            </button>
          ) : (
            <>
              <strong>Mögliche Vorgänger</strong>
              {suggestions.isLoading ? (
                <p className="documents-muted" role="status">
                  Vorschläge werden geprüft …
                </p>
              ) : null}
              {suggestions.isError ? (
                <p className="documents-error" role="alert">
                  Versionsvorschläge konnten nicht geladen werden.
                </p>
              ) : null}
              {!suggestions.isLoading && !suggestions.isError && !candidates.length ? (
                <p className="documents-muted">Kein ausreichend belegter älterer Stand gefunden.</p>
              ) : null}
              {candidates.map((item) => (
                <div className="document-version-option" key={item.id}>
                  <div>
                    <strong>{metaLabel(item)}</strong>
                    <p className="documents-muted">
                      {item.reason === "verified_identity"
                        ? "Gleiche belegte Nummer und Anbieter"
                        : "Gleicher gesetzter Titel und Typ"}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={selectedId === item.id}
                    onClick={() => choose(item.id)}
                  >
                    Vergleichen
                  </button>
                </div>
              ))}
            </>
          )}
          <form className="document-version-search" onSubmit={submitSearch}>
            <label htmlFor={`${headingId}-search`}>Andere Version suchen</label>
            <div>
              <input
                id={`${headingId}-search`}
                className="form-input"
                placeholder="Titel oder Inhalt"
                value={searchInput}
                maxLength={200}
                onChange={(event) => setSearchInput(event.target.value)}
              />
              <button
                type="submit"
                className="btn-secondary"
                disabled={searchInput.trim().length < 2}
              >
                Suchen
              </button>
            </div>
          </form>
          {search && otherDocsQuery.isLoading ? (
            <p className="documents-muted" role="status">
              Suche läuft …
            </p>
          ) : null}
          {search && otherDocsQuery.isError ? (
            <p className="documents-error">Suche nicht verfügbar.</p>
          ) : null}
          {search &&
            others.map((item) => (
              <div className="document-version-option" key={item.id}>
                <span>{metaLabel(item)}</span>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={selectedId === item.id}
                  onClick={() => choose(item.id)}
                >
                  Vergleichen
                </button>
              </div>
            ))}
          {search && !otherDocsQuery.isLoading && !otherDocsQuery.isError && others.length === 0 ? (
            <p className="documents-muted">Keine passenden Dokumente.</p>
          ) : null}
          {selectedId && comparison.isLoading ? (
            <p className="documents-muted" role="status">
              Seiten werden verglichen …
            </p>
          ) : null}
          {comparison.isError ? (
            <p className="documents-error" role="alert">
              Diese Version oder ihr Seitentext kann nicht verglichen werden.
            </p>
          ) : null}
          {result && (
            <div className="document-version-result">
              <div className="document-version-grid">
                {pageControls(result.older, olderPage, setOlderPage, "Vergleich")}
                {pageControls(result.newer, newerPage, setNewerPage, "Aktuell")}
              </div>
              {result.older.truncated || result.newer.truncated ? (
                <p className="documents-muted">
                  Ein Seitenausschnitt wurde begrenzt. Der Vergleich ist nicht vollständig.
                </p>
              ) : null}
              {result.same_file_content ? (
                <p>Die Originaldateien besitzen denselben Inhalt.</p>
              ) : null}
              <p className="documents-muted">
                {result.compared_text_identical
                  ? "Keine erkannten Textunterschiede im verglichenen Ausschnitt."
                  : `${result.changes.length} Textänderungsblöcke · ${result.unchanged_lines} unveränderte OCR-Zeilen im Ausschnitt`}
              </p>
              {result.changes.map((change, i) => (
                <div
                  className="document-version-change"
                  key={`${i}:${change.older_start_line}:${change.newer_start_line}`}
                >
                  <span>
                    {change.kind === "changed"
                      ? "Geändert"
                      : change.kind === "removed"
                        ? "Entfernt"
                        : "Hinzugefügt"}
                  </span>
                  <div className="document-version-grid">
                    <div>
                      <small>Vergleich · Zeile {change.older_start_line}</small>
                      <pre>{change.older_lines.join("\n") || "–"}</pre>
                    </div>
                    <div>
                      <small>Aktuell · Zeile {change.newer_start_line}</small>
                      <pre>{change.newer_lines.join("\n") || "–"}</pre>
                    </div>
                  </div>
                </div>
              ))}
              {canEdit &&
                chosenCandidate &&
                !supersedesId &&
                !saved &&
                (confirming ? (
                  <div className="document-version-confirm">
                    <p>
                      „{chosenCandidate.title}“ wirklich als Vorgänger verknüpfen? Keine Datei wird
                      gelöscht.
                    </p>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={confirm.isPending}
                      onClick={() => confirm.mutate(chosenCandidate.id)}
                    >
                      Vorgänger verknüpfen
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={confirm.isPending}
                      onClick={() => setConfirming(false)}
                    >
                      Abbrechen
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setConfirming(true)}
                  >
                    Als Vorgänger übernehmen …
                  </button>
                ))}
              {confirm.isError ? (
                <p className="documents-error" role="alert">
                  {confirm.error instanceof Error
                    ? confirm.error.message
                    : "Verknüpfung nicht gespeichert."}
                </p>
              ) : null}
              {saved ? (
                <p role="status">Vorgänger verknüpft. Beide Originale bleiben erhalten.</p>
              ) : null}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
