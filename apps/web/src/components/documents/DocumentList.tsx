import { useEffect, useRef, useState } from "react";
import { useFormatDate } from "../../hooks/useProfile";
import { NavIcon } from "../NavIcon";
import {
  DOC_TYPE_LABEL,
  PROCESSING_ERROR_LABEL,
  STATUS_LABEL,
  fetchDocumentPage,
  type HouseholdDocumentListItem,
} from "../../lib/documentsApi";
import { HealthChip } from "./HealthChip";
import { useDocumentsContext } from "./useDocumentsContext";

export type DocumentView = "list" | "grid";

// Die Galerie darf weder den Server mit 50 Render-Auftraegen fluten noch die
// gerade geoeffnete Originalseite ausbremsen. Maximal vier kleine Vorschauen
// gleichzeitig; beim Wechsel der Ansicht werden wartende Auftraege entfernt.
const thumbnailQueue: (() => void)[] = [];
let activeThumbnails = 0;

function pumpThumbnails() {
  while (activeThumbnails < 4 && thumbnailQueue.length > 0) thumbnailQueue.shift()?.();
}

function queuedThumbnail(load: () => Promise<Blob>, signal: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      const index = thumbnailQueue.indexOf(start);
      if (index >= 0) {
        thumbnailQueue.splice(index, 1);
        reject(signal.reason);
      }
    };
    const start = () => {
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      activeThumbnails += 1;
      void Promise.resolve()
        .then(load)
        .then(resolve, reject)
        .finally(() => {
          activeThumbnails -= 1;
          pumpThumbnails();
        });
    };
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    thumbnailQueue.push(start);
    signal.addEventListener("abort", cancel, { once: true });
    pumpThumbnails();
  });
}

/**
 * Treffer-Ausschnitt der Volltextsuche. Der Server markiert Treffer mit «…» -
 * als Text, nicht als Markup. Hier werden genau diese Stellen hervorgehoben;
 * nichts davon geht als HTML in die Seite.
 */
export function SearchSnippet({ text }: { text: string }) {
  const parts = text.split(/«([^»]*)»/g);
  return (
    <span className="documents-snippet">
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <mark key={index} className="documents-hit">
            {part}
          </mark>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </span>
  );
}

export function DocumentStatusChip({ status }: { status: HouseholdDocumentListItem["status"] }) {
  return (
    <span className={`documents-status documents-status--${status}`} data-status={status}>
      {STATUS_LABEL[status]}
    </span>
  );
}

/** Nur in der Vorschauansicht und erst im Sichtbereich laden. Das Original
 * wird weiterhin über den authentifizierten Seitenendpunkt gelesen. */
function DocumentThumbnail({ item }: { item: HouseholdDocumentListItem }) {
  const { token, householdId, enabled } = useDocumentsContext();
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [source, setSource] = useState<string | null>(null);

  useEffect(() => {
    const node = ref.current;
    if (!node || visible || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible || !enabled) return;
    const controller = new AbortController();
    let cancelled = false;
    let url: string | null = null;
    void queuedThumbnail(
      () =>
        fetchDocumentPage(token, householdId, item.id, 1, {
          maxEdge: 384,
          signal: controller.signal,
        }),
      controller.signal,
    )
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setSource(url);
      })
      .catch(() => {
        // Eine nicht verfügbare Vorschau macht das Dokument nicht unbenutzbar.
        if (!cancelled) setSource(null);
      });
    return () => {
      cancelled = true;
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [enabled, householdId, item.id, token, visible]);

  return (
    <span ref={ref} className="documents-thumbnail" aria-hidden="true">
      {source ? (
        <img src={source} alt="" draggable={false} />
      ) : (
        <NavIcon name="file-text" className="documents-thumbnail-icon" />
      )}
      <span className="documents-thumbnail-format">
        {item.mime_type === "application/pdf" ? "PDF" : "IMG"}
      </span>
    </span>
  );
}

export interface DocumentListProps {
  items: HouseholdDocumentListItem[];
  selectedId: string | null;
  onSelect: (documentId: string, page?: number) => void;
  view: DocumentView;
  canEdit: boolean;
  onReprocess: (documentId: string) => void;
  reprocessingId: string | null;
  showInboxStatus?: boolean;
  selection?: {
    selectedIds: ReadonlySet<string>;
    eligibleIds: ReadonlySet<string>;
    disabled: boolean;
    limitReached: boolean;
    onToggle: (id: string, checked: boolean) => void;
  };
}

export function DocumentList({
  items,
  selectedId,
  onSelect,
  view,
  canEdit,
  onReprocess,
  reprocessingId,
  showInboxStatus = false,
  selection,
}: DocumentListProps) {
  const { formatDate } = useFormatDate();
  return (
    <div
      className={`documents-list-shell documents-list-shell--${view}${selection ? " documents-list-shell--selecting" : ""}`}
    >
      {view === "list" && (
        <div className="documents-list-column-headings" aria-hidden="true">
          <span className="documents-list-heading-title">Dokument</span>
          <span>Typ</span>
          <span>Datum</span>
          <span>Tags</span>
          <span>Hinweise</span>
        </div>
      )}
      <ul className={`documents-list documents-list--${view}`}>
        {items.map((item) => {
          const selected = item.id === selectedId;
          const hitPages = item.search_pages ?? [];
          const tags = item.tags ?? [];
          const secondary = [
            item.page_count ? `${item.page_count} S.` : "",
            item.link_count
              ? `${item.link_count} ${item.link_count === 1 ? "Verknüpfung" : "Verknüpfungen"}`
              : "",
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <li
              key={item.id}
              className={`documents-list-item${selection ? " documents-list-item--selecting" : ""}${selection?.selectedIds.has(item.id) ? " documents-list-item--checked" : ""}`}
            >
              {selection && (
                <label
                  className="documents-row-selection"
                  title={
                    selection.eligibleIds.has(item.id)
                      ? "Dokument auswählen"
                      : "Dieses Dokument kann für diese Aktion nicht ausgewählt werden"
                  }
                >
                  <input
                    type="checkbox"
                    aria-label={`„${item.title}“ auswählen`}
                    checked={selection.selectedIds.has(item.id)}
                    disabled={
                      selection.disabled ||
                      !selection.eligibleIds.has(item.id) ||
                      (selection.limitReached && !selection.selectedIds.has(item.id))
                    }
                    onChange={(event) => selection.onToggle(item.id, event.target.checked)}
                  />
                </label>
              )}
              <button
                type="button"
                className={selected ? "documents-row documents-row--selected" : "documents-row"}
                aria-current={selected ? "true" : undefined}
                onClick={() => onSelect(item.id, hitPages[0])}
              >
                {view === "grid" ? (
                  <DocumentThumbnail item={item} />
                ) : (
                  <span className="documents-row-symbol" aria-hidden="true">
                    <NavIcon name="file-text" className="documents-icon" />
                    <span>{item.mime_type === "application/pdf" ? "PDF" : "IMG"}</span>
                  </span>
                )}
                <span className="documents-row-copy">
                  <span className="documents-row-title">{item.title}</span>
                  <span className="documents-row-meta documents-row-description">
                    <span className="documents-row-type">
                      {item.doc_type ? DOC_TYPE_LABEL[item.doc_type] : "Typ noch offen"}
                    </span>
                    <span
                      className={`documents-row-date${item.document_date ? "" : " documents-row-date--missing"}`}
                      title={!item.document_date ? "Dokumentdatum nicht erkannt" : undefined}
                    >
                      {item.document_date ? formatDate(item.document_date) : "—"}
                    </span>
                    {secondary && <span className="documents-row-secondary">{secondary}</span>}
                  </span>
                  {tags.length > 0 && (
                    <span className="documents-tags documents-row-tags">
                      {tags.slice(0, 3).map((tag) => (
                        <span key={tag} className="documents-tag">
                          {tag}
                        </span>
                      ))}
                      {tags.length > 3 && (
                        <span
                          className="documents-tag"
                          aria-label={`${tags.length - 3} weitere Tags`}
                        >
                          +{tags.length - 3}
                        </span>
                      )}
                    </span>
                  )}
                  {(item.search_snippet ||
                    hitPages.length > 0 ||
                    (item.status === "failed" && item.error)) && (
                    <span className="documents-row-context">
                      {item.search_snippet && <SearchSnippet text={item.search_snippet} />}
                      {hitPages.length > 0 && (
                        <span className="documents-row-meta">
                          Treffer auf {hitPages.length === 1 ? "Seite" : "Seiten"}{" "}
                          {hitPages.join(", ")}
                        </span>
                      )}
                      {item.status === "failed" && item.error && (
                        <span className="documents-row-error">
                          {PROCESSING_ERROR_LABEL[item.error] ?? item.error}
                        </span>
                      )}
                    </span>
                  )}
                </span>
                <span className="documents-row-badges">
                  {item.status === "ready" ? (
                    showInboxStatus && item.filed_at === null ? (
                      <span
                        className="documents-status documents-status--inbox"
                        title="Noch nicht abgelegt"
                      >
                        Eingang
                      </span>
                    ) : (
                      <span className="documents-visually-hidden">{STATUS_LABEL.ready}</span>
                    )
                  ) : (
                    <DocumentStatusChip status={item.status} />
                  )}
                  {item.duplicate_of_id && (
                    <span
                      className="documents-chip"
                      title={
                        item.duplicate_of_title
                          ? `Duplikat von „${item.duplicate_of_title}“`
                          : "Duplikat eines anderen Dokuments"
                      }
                    >
                      Duplikat
                    </span>
                  )}
                  {item.ai_filing === "applied" && (
                    <span
                      className="documents-chip documents-chip--ai"
                      title="Von der KI bearbeitet"
                    >
                      KI
                    </span>
                  )}
                  {item.is_superseded && <span className="documents-chip">Abgelöst</span>}
                  <HealthChip document={item} />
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
    </div>
  );
}
