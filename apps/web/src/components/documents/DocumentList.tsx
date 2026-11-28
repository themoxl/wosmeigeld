import { useFormatDate } from "../../hooks/useProfile";
import {
  DOC_TYPE_LABEL,
  PROCESSING_ERROR_LABEL,
  STATUS_LABEL,
  type HouseholdDocumentListItem,
} from "../../lib/documentsApi";

/**
 * Treffer-Ausschnitt der Volltextsuche. Der Server markiert Treffer mit «…» -
 * als Text, nicht als Markup. Hier werden genau diese Stellen hervorgehoben;
 * nichts davon geht als HTML in die Seite.
 */
export function SearchSnippet({ text }: { text: string }) {
  const parts = text.split(/«([^»]*)»/g);
  return (
    <p className="documents-snippet">
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <mark key={index} className="documents-hit">
            {part}
          </mark>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </p>
  );
}

export function DocumentStatusChip({
  status,
}: {
  status: HouseholdDocumentListItem["status"];
}) {
  return (
    <span className={`documents-status documents-status--${status}`} data-status={status}>
      {STATUS_LABEL[status]}
    </span>
  );
}

function sizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 }).format(bytes / 1024 / 1024)} MB`;
  }
  return `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 }).format(Math.max(1, bytes / 1024))} KB`;
}

export interface DocumentListProps {
  items: HouseholdDocumentListItem[];
  selectedId: string | null;
  onSelect: (documentId: string, page?: number) => void;
  /** Mehrfach vorhandener Inhalt (sha256) innerhalb der geladenen Liste. */
  duplicateShas: ReadonlySet<string>;
  canEdit: boolean;
  onReprocess: (documentId: string) => void;
  reprocessingId: string | null;
}

export function DocumentList({
  items,
  selectedId,
  onSelect,
  duplicateShas,
  canEdit,
  onReprocess,
  reprocessingId,
}: DocumentListProps) {
  const { formatDate } = useFormatDate();
  return (
    <ul className="documents-list">
      {items.map((item) => {
        const selected = item.id === selectedId;
        const hitPages = item.search_pages ?? [];
        return (
          <li key={item.id} className="documents-list-item">
            <button
              type="button"
              className={selected ? "documents-row documents-row--selected" : "documents-row"}
              aria-current={selected ? "true" : undefined}
              onClick={() => onSelect(item.id, hitPages[0])}
            >
              <span className="documents-row-symbol" aria-hidden="true">
                {item.mime_type === "application/pdf" ? "PDF" : "IMG"}
              </span>
              <span className="documents-row-copy">
                <span className="documents-row-title">{item.title}</span>
                <span className="documents-row-meta">
                  {item.doc_type ? DOC_TYPE_LABEL[item.doc_type] : "Typ noch offen"}
                  {item.document_date ? ` · ${formatDate(item.document_date)}` : ""}
                  {item.page_count ? ` · ${item.page_count} S.` : ""}
                  {` · ${sizeLabel(item.size_bytes)}`}
                  {item.link_count > 0
                    ? ` · ${item.link_count} ${item.link_count === 1 ? "Verknüpfung" : "Verknüpfungen"}`
                    : ""}
                </span>
                {item.search_snippet && <SearchSnippet text={item.search_snippet} />}
                {hitPages.length > 0 && (
                  <span className="documents-row-meta">
                    Treffer auf {hitPages.length === 1 ? "Seite" : "Seiten"} {hitPages.join(", ")}
                  </span>
                )}
                {item.status === "failed" && item.error && (
                  <span className="documents-row-error">
                    {PROCESSING_ERROR_LABEL[item.error] ?? item.error}
                  </span>
                )}
              </span>
              <span className="documents-row-badges">
                <DocumentStatusChip status={item.status} />
                {duplicateShas.has(item.sha256) && (
                  <span className="documents-chip" title="Gleicher Inhalt liegt mehrfach vor">
                    Dublette
                  </span>
                )}
                {item.is_superseded && <span className="documents-chip">Abgelöst</span>}
              </span>
            </button>
            {canEdit && item.status === "failed" && (
              <button
                type="button"
                className="btn-secondary documents-row-action"
                onClick={() => onReprocess(item.id)}
                disabled={reprocessingId === item.id}
                aria-label={`„${item.title}“ neu verarbeiten`}
              >
                {reprocessingId === item.id ? "Wird eingereiht …" : "Neu verarbeiten"}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
