import { useCallback, useEffect, useId, useRef, useState } from "react";
import { DetailPanel } from "../DetailPanel";
import { NavIcon } from "../NavIcon";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useFormatDate } from "../../hooks/useProfile";
import {
  CONTRACT_FIELD_KEYS,
  CONTRACT_FIELD_LABEL,
  DOC_TYPE_LABEL,
  DOC_TYPE_SOURCE_LABEL,
  FIELD_DOC_TYPES,
  PROCESSING_ERROR_LABEL,
  confirmDocumentExtraction,
  createDocumentLink,
  deleteDocument,
  deleteDocumentLink,
  documentDetailQueryKey,
  documentErrorMessage,
  documentExtractionQueryKey,
  documentsQueryKey,
  fetchDocumentFile,
  fetchDocumentPage,
  getDocument,
  getDocumentExtraction,
  getDocumentPageText,
  isNotFoundError,
  reprocessDocument,
  updateDocument,
  type ContractFieldKey,
  type ContractFields,
  type DocTypeSource,
  type DocumentFieldEvidence,
  type DocumentTitleSource,
  type EntityType,
  type HouseholdDocumentUpdate,
} from "../../lib/documentsApi";
import { DocumentFields } from "./DocumentFields";
import { DocumentAiFilingSection } from "./DocumentAiFilingSection";
import { DocumentCollectionMembership } from "./DocumentCollectionMembership";
import { DocumentDuplicateBanner } from "./DocumentDuplicateBanner";
import { DocumentLinks } from "./DocumentLinks";
import { DocumentStatusChip } from "./DocumentList";
import { DocumentMetadataForm } from "./DocumentMetadataForm";
import { DocumentReviewPanel, type DocumentReviewAction } from "./DocumentReviewPanel";
import { DocumentAutomation } from "./DocumentAutomation";
import { DocumentHealthSection } from "./DocumentHealthSection";
import { DocumentHistory } from "./DocumentHistory";
import { DocumentRemindersPanel } from "./DocumentRemindersPanel";
import { DocumentVersionCompare } from "./DocumentVersionCompare";
import { PageEvidenceViewer, type EvidenceHighlight } from "./PageEvidenceViewer";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documents.css";

const TITLE_SOURCE_LABEL: Record<DocumentTitleSource, string> = {
  model: "von der KI",
  user: "von dir festgelegt",
  file: "aus dem Dateinamen",
};

function sourceBadge(source: DocTypeSource) {
  return (
    <span className="documents-source-label" title={DOC_TYPE_SOURCE_LABEL[source]}>
      {source === "model" ? "KI" : source === "rule" ? "Auto" : "Manuell"}
    </span>
  );
}

function sizeLabel(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 }).format(bytes / 1024 / 1024)} MB`
    : `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 }).format(Math.max(1, bytes / 1024))} KB`;
}

export interface DocumentDetailProps {
  documentId: string;
  /** Erste Seite beim Oeffnen, z. B. die erste Trefferseite einer Suche. */
  initialPage?: number;
  onClose: () => void;
  onBack?: () => void;
  onDeleted: () => void;
  onOpenDocument: (documentId: string, sourcePage: number, targetPage?: number) => void;
  collectionNavigation?: {
    position: number;
    count: number;
    hasMore?: boolean;
    onPrevious?: () => void;
    onNext?: () => void;
  };
  reviewAction?: DocumentReviewAction;
}

/**
 * Detail eines Haushaltsdokuments: Seitenbild mit den Fundstellen der
 * erkannten Felder, daneben Details, Felder (korrigieren und bestaetigen) und
 * Verknuepfungen. Laedt selbst - die Seite reicht nur die ID durch.
 */
export function DocumentDetail({
  documentId,
  initialPage,
  onClose,
  onBack,
  onDeleted,
  onOpenDocument,
  collectionNavigation,
  reviewAction,
}: DocumentDetailProps) {
  const { token, householdId, enabled, canEdit: householdCanEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const { formatDate, formatDateTime } = useFormatDate();
  const baseId = useId();
  const viewerRef = useRef<HTMLElement>(null);
  const editDetailsRef = useRef<HTMLButtonElement>(null);
  const suggestDetailsRef = useRef<HTMLButtonElement>(null);
  const restoreEditFocus = useRef<"edit" | "suggest" | null>(null);
  const [page, setPage] = useState(initialPage ?? 1);
  const [activeField, setActiveField] = useState<ContractFieldKey | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [metadataMode, setMetadataMode] = useState<"edit" | "suggest" | null>(null);
  const editingDetails = metadataMode !== null;
  const [showText, setShowText] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    if (!editingDetails && restoreEditFocus.current) {
      const target = restoreEditFocus.current === "suggest" ? suggestDetailsRef : editDetailsRef;
      restoreEditFocus.current = null;
      target.current?.focus();
    }
  }, [editingDetails]);

  const closeDetailsEditor = () => {
    restoreEditFocus.current = metadataMode;
    setMetadataMode(null);
  };

  const detailQuery = useQuery({
    queryKey: documentDetailQueryKey(householdId, documentId),
    queryFn: () => getDocument(token, householdId, documentId),
    enabled,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.status === "pending" || query.state.data?.status === "processing"
        ? 3_000
        : false,
  });
  const doc = detailQuery.data ?? null;
  const ready = doc?.status === "ready";
  // Gesundheitsbelege aendert nur, wer die Person verwalten darf (can_edit
  // aus der API); sonst bleibt das Dokument lesbar ohne Aktionsschaltflaechen.
  const canEdit = householdCanEdit && doc?.can_edit !== false;
  // Die DMS-KI und Thea lesen Gesundheitsbelege unter RLS mit (KI-Vorschlag,
  // Akten). Ein offener Vorschlag bleibt gesperrt, bis der Mensch im Eingang
  // entschieden hat.
  const openHealthSuggestion = Boolean(doc?.health_suggested);
  // Automatik-Regeln gelten serverseitig nur fuer allgemeine Dokumente.
  const healthDocument = Boolean(doc?.health_person_id || doc?.health_suggested);
  const extractionQuery = useQuery({
    queryKey: documentExtractionQueryKey(householdId, documentId),
    queryFn: () => getDocumentExtraction(token, householdId, documentId),
    enabled: enabled && (doc?.status === "ready" || doc?.status === "failed"),
    retry: false,
  });
  const textQuery = useQuery({
    queryKey: [...documentsQueryKey(householdId), "text", documentId, page],
    queryFn: () => getDocumentPageText(token, householdId, documentId, page),
    enabled: enabled && showText && ready,
    retry: false,
  });

  const loadPage = useCallback(
    (pageNumber: number) => fetchDocumentPage(token, householdId, documentId, pageNumber),
    [token, householdId, documentId],
  );

  const invalidateAll = () =>
    queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });

  const reprocess = useMutation({
    mutationFn: () => reprocessDocument(token, householdId, documentId),
    onSuccess: (updated) => {
      queryClient.setQueryData(documentDetailQueryKey(householdId, documentId), updated);
      void invalidateAll();
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteDocument(token, householdId, documentId),
    onSuccess: () => {
      onDeleted();
      queryClient.removeQueries({ queryKey: documentDetailQueryKey(householdId, documentId) });
      void invalidateAll();
    },
  });
  const update = useMutation({
    mutationFn: (input: HouseholdDocumentUpdate) =>
      updateDocument(token, householdId, documentId, input),
    onSuccess: (updated) => {
      queryClient.setQueryData(documentDetailQueryKey(householdId, documentId), updated);
      closeDetailsEditor();
      void invalidateAll();
    },
  });
  const confirm = useMutation({
    mutationFn: (fields: ContractFields) =>
      confirmDocumentExtraction(token, householdId, documentId, { fields }),
    onSuccess: (extraction) => {
      queryClient.setQueryData(documentExtractionQueryKey(householdId, documentId), extraction);
      void invalidateAll();
    },
  });
  const addLink = useMutation({
    mutationFn: (input: { entity_type: EntityType; entity_id: string; role: string | null }) =>
      createDocumentLink(token, householdId, documentId, input),
    onSuccess: () => invalidateAll(),
  });
  const removeLink = useMutation({
    mutationFn: (linkId: string) => deleteDocumentLink(token, householdId, documentId, linkId),
    onSuccess: () => invalidateAll(),
  });

  const panelProps = {
    size: "wide" as const,
    title: doc?.title ?? "Dokument",
    subtitle: doc?.original_filename,
    onClose,
    onBack,
    backLabel: "Zurück zum vorherigen Dokument",
    className: "household-document-panel",
  };
  if (detailQuery.isLoading) {
    return (
      <DetailPanel {...panelProps}>
        <p className="documents-muted" role="status">
          Dokument wird geladen …
        </p>
      </DetailPanel>
    );
  }
  if (!doc) {
    return (
      <DetailPanel {...panelProps}>
        <p role="status">
          {isNotFoundError(detailQuery.error)
            ? "Das Dokument wurde nicht gefunden. Vielleicht wurde es gelöscht oder gehört zu einem anderen Haushalt."
            : `Das Dokument konnte nicht geladen werden. ${documentErrorMessage(detailQuery.error)}`}
        </p>
      </DetailPanel>
    );
  }

  const extraction = extractionQuery.data ?? null;
  // Gleiche Datei (sha256). Das Original eines markierten Duplikats nennt
  // schon das Banner darueber - kein zweiter Hinweis auf dasselbe Dokument.
  const sameFileCopies = doc.duplicates.filter((duplicate) => duplicate.id !== doc.duplicate_of_id);
  const evidence = extraction?.field_evidence ?? {};
  const fieldsApply = doc.doc_type ? FIELD_DOC_TYPES.has(doc.doc_type) : false;
  const confirmed = extraction?.status === "confirmed";
  const pageCount = Math.max(doc.page_count ?? 1, 1);
  const pagesMeta = evidence._pages as { page_number: number; rotation?: number }[] | undefined;
  const rotation =
    pagesMeta?.find((entry) => entry.page_number === page)?.rotation ??
    doc.pages.find((entry) => entry.page_number === page)?.rotation ??
    0;
  // Alle Fundstellen der erkannten Felder auf dieser Seite; das gewaehlte Feld
  // wird betont. KI-Vorschlag gestrichelt, Bestaetigtes durchgezogen.
  const pageLocations = fieldsApply
    ? CONTRACT_FIELD_KEYS.flatMap((key) => {
        const entry = evidence[key] as DocumentFieldEvidence | undefined;
        return (entry?.locations ?? [])
          .map((location, index) => ({ key, entry, location, index }))
          .filter(({ location }) => location.page_number === page);
      })
    : [];
  const highlights: EvidenceHighlight[] = pageLocations.map(({ key, entry, location, index }) => ({
    key: `${key}-${index}`,
    box: location.box,
    label: `Fundstelle: ${CONTRACT_FIELD_LABEL[key]}`,
    tone: confirmed || entry?.source === "user" ? "confirmed" : "ai",
    active: activeField === key,
  }));
  const approximate = pageLocations.some(({ location }) => location.method?.startsWith("vision"));

  const locate = (field: ContractFieldKey) => {
    const location = (evidence[field] as DocumentFieldEvidence | undefined)?.locations?.[0];
    if (!location) return;
    setPage(location.page_number);
    setActiveField(field);
    viewerRef.current?.focus({ preventScroll: true });
    viewerRef.current?.scrollIntoView?.({ block: "nearest" });
  };

  const download = async () => {
    setDownloadError(null);
    try {
      const blob = await fetchDocumentFile(token, householdId, documentId, "attachment");
      const url = URL.createObjectURL(blob);
      const anchor = window.document.createElement("a");
      anchor.href = url;
      anchor.download = doc.original_filename;
      window.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (failure) {
      setDownloadError(documentErrorMessage(failure));
    }
  };

  return (
    <DetailPanel {...panelProps}>
      {collectionNavigation && (
        <nav className="documents-detail-navigation" aria-label="Dokument wechseln">
          <button
            type="button"
            className="btn-secondary"
            aria-label="Vorheriges Dokument"
            title="Vorheriges Dokument"
            onClick={collectionNavigation.onPrevious}
            disabled={editingDetails || !collectionNavigation.onPrevious}
          >
            <span aria-hidden="true">‹</span>
          </button>
          <span>
            Dokument {collectionNavigation.position} von {collectionNavigation.count}
            {collectionNavigation.hasMore ? " geladen" : ""}
          </span>
          <button
            type="button"
            className="btn-secondary"
            aria-label="Nächstes Dokument"
            title="Nächstes Dokument"
            onClick={collectionNavigation.onNext}
            disabled={editingDetails || !collectionNavigation.onNext}
          >
            <span aria-hidden="true">›</span>
          </button>
        </nav>
      )}
      {reviewAction && (
        <DocumentReviewPanel
          key={`${doc.id}:${doc.updated_at}`}
          doc={doc}
          action={reviewAction}
          editing={editingDetails}
        />
      )}
      <DocumentHealthSection doc={doc} canEdit={canEdit} />
      <div className="documents-detail-tools" aria-label="Dokumentwerkzeuge">
        <DocumentRemindersPanel
          documentId={doc.id}
          documentStatus={doc.status}
          onOpenPage={(next) => {
            setPage(next);
            setActiveField(null);
          }}
        />
        {!healthDocument && <DocumentAutomation documentId={doc.id} />}
        <DocumentVersionCompare
          documentId={doc.id}
          documentStatus={doc.status}
          supersedesId={doc.supersedes_id}
          onOpenDocument={(id, targetPage) => {
            if (id === doc.id) {
              setPage(targetPage);
              setActiveField(null);
            } else {
              onOpenDocument(id, page, targetPage);
            }
          }}
        />
        <DocumentHistory documentId={doc.id} />
      </div>
      <div className="documents-detail-status">
        <DocumentStatusChip status={doc.status} />
        {doc.status === "failed" && doc.error && (
          <span className="documents-error-text">
            {PROCESSING_ERROR_LABEL[doc.error] ?? doc.error} Herunterladen, Verknüpfen und Neu
            verarbeiten bleiben möglich.
          </span>
        )}
        {(doc.status === "pending" || doc.status === "processing") && (
          <span className="documents-muted">Text, Typ und Felder erscheinen nach dem Lesen.</span>
        )}
        {canEdit && doc.status !== "processing" && doc.status !== "pending" && (
          <button
            type="button"
            className="btn-secondary"
            onClick={() => reprocess.mutate()}
            disabled={reprocess.isPending}
          >
            {reprocess.isPending ? "Wird eingereiht …" : "Neu verarbeiten"}
          </button>
        )}
      </div>
      {reprocess.error && (
        <p className="documents-error" role="alert">
          {documentErrorMessage(reprocess.error)}
        </p>
      )}

      <DocumentDuplicateBanner
        key={doc.id}
        document={doc}
        canEdit={canEdit}
        onOpenDocument={(id) => onOpenDocument(id, page)}
      />
      {sameFileCopies.length > 0 && (
        <div className="documents-notice" role="note">
          {doc.duplicate_of_id
            ? "Gleiche Datei liegt außerdem vor:"
            : "Dieselbe Datei liegt noch einmal vor:"}{" "}
          {sameFileCopies.map((duplicate, index) => (
            <span key={duplicate.id}>
              {index > 0 ? ", " : ""}
              <button
                type="button"
                className="documents-link-button"
                onClick={() => onOpenDocument(duplicate.id, page)}
              >
                „{duplicate.title}“
              </button>{" "}
              vom {formatDate(duplicate.created_at)}
            </span>
          ))}
          .
        </div>
      )}
      {doc.superseded_by.length > 0 && (
        <div className="documents-notice" role="note">
          Abgelöst durch{" "}
          {doc.superseded_by.map((newer, index) => (
            <span key={newer.id}>
              {index > 0 ? ", " : ""}
              <button
                type="button"
                className="documents-link-button"
                onClick={() => onOpenDocument(newer.id, page)}
              >
                „{newer.title}“
              </button>
            </span>
          ))}
          .
        </div>
      )}

      <div className="documents-detail-actions">
        {canEdit && !editingDetails && (
          <button
            ref={editDetailsRef}
            type="button"
            className="btn-secondary documents-edit-metadata"
            onClick={() => {
              update.reset();
              setMetadataMode("edit");
            }}
          >
            Metadaten bearbeiten
          </button>
        )}
        {canEdit && ready && !editingDetails && !openHealthSuggestion && (
          <button
            ref={suggestDetailsRef}
            type="button"
            className="btn-secondary documents-suggest-metadata"
            aria-label="KI-Vorschlag für Metadaten"
            title="Titel, Typ, Datum und Tags aus dem Dokument vorschlagen"
            onClick={() => {
              update.reset();
              setMetadataMode("suggest");
            }}
          >
            <NavIcon name="sparkles" className="documents-icon" /> KI-Vorschlag
          </button>
        )}
        <button type="button" className="btn-secondary" onClick={() => void download()}>
          Herunterladen
        </button>
        {canEdit &&
          (deleteArmed ? (
            <span className="documents-danger" role="group" aria-label="Löschen bestätigen">
              <strong>Wirklich löschen?</strong>
              <span className="documents-muted">Seiten, Verknüpfungen und Auslese gehen mit.</span>
              <button
                type="button"
                className="btn-danger"
                onClick={() => remove.mutate()}
                disabled={remove.isPending}
              >
                {remove.isPending ? "Wird gelöscht …" : "Ja, endgültig löschen"}
              </button>
              <button type="button" className="btn-secondary" onClick={() => setDeleteArmed(false)}>
                Abbrechen
              </button>
            </span>
          ) : (
            <button type="button" className="documents-delete" onClick={() => setDeleteArmed(true)}>
              Löschen
            </button>
          ))}
      </div>
      {(downloadError || remove.error) && (
        <p className="documents-error" role="alert">
          {downloadError ?? documentErrorMessage(remove.error)}
        </p>
      )}

      <div className="documents-detail-body">
        <section
          ref={viewerRef}
          tabIndex={-1}
          className="documents-viewer"
          aria-label="Seitenansicht"
        >
          <PageEvidenceViewer
            pageCount={pageCount}
            page={Math.min(page, pageCount)}
            onPage={(next) => {
              setPage(next);
              setActiveField(null);
            }}
            loadPage={loadPage}
            rotation={rotation}
            highlights={highlights}
            approximate={approximate}
            allowZoom
            imageAlt={`Seite ${page} von „${doc.title}“`}
            navLabel="Seiten des Dokuments"
          />
          {ready && (
            <div className="documents-page-text">
              <button
                type="button"
                className="documents-link-button"
                aria-expanded={showText}
                onClick={() => setShowText((open) => !open)}
              >
                {showText ? "Gelesenen Text ausblenden" : "Gelesenen Text dieser Seite zeigen"}
              </button>
              {showText &&
                (textQuery.isLoading ? (
                  <p className="documents-muted" role="status">
                    Text wird geladen …
                  </p>
                ) : textQuery.error ? (
                  <p className="documents-error" role="alert">
                    {documentErrorMessage(textQuery.error)}
                  </p>
                ) : (
                  <pre className="documents-text" tabIndex={0}>
                    {textQuery.data?.text?.trim() || "Auf dieser Seite wurde kein Text gelesen."}
                  </pre>
                ))}
            </div>
          )}
        </section>

        <aside className="documents-sidebar" aria-label="Angaben zum Dokument">
          <section aria-labelledby={`${baseId}-details`}>
            <h3 id={`${baseId}-details`}>Metadaten</h3>
            {canEdit && editingDetails ? (
              <DocumentMetadataForm
                doc={doc}
                initialSuggestion={metadataMode === "suggest"}
                pending={update.isPending}
                error={update.error ? documentErrorMessage(update.error) : null}
                onSave={(input) => update.mutate(input)}
                onCancel={closeDetailsEditor}
              />
            ) : (
              <>
                <dl className="documents-facts">
                  {doc.title_source && (
                    <div>
                      <dt>Titel</dt>
                      <dd>{TITLE_SOURCE_LABEL[doc.title_source]}</dd>
                    </div>
                  )}
                  <div>
                    <dt>Typ</dt>
                    <dd>
                      {doc.doc_type ? DOC_TYPE_LABEL[doc.doc_type] : "noch offen"}
                      {doc.doc_type_source && sourceBadge(doc.doc_type_source)}
                    </dd>
                  </div>
                  <div>
                    <dt>Datum</dt>
                    <dd>
                      {doc.document_date ? formatDate(doc.document_date) : "nicht erkannt"}
                      {doc.document_date &&
                        doc.document_date_source &&
                        sourceBadge(doc.document_date_source)}
                    </dd>
                  </div>
                  {doc.tags?.length > 0 && (
                    <div>
                      <dt>Tags</dt>
                      <dd>
                        <ul className="documents-tags">
                          {doc.tags.map((tag) => (
                            <li key={tag} className="documents-tag">
                              {tag}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </div>
                  )}
                  {doc.notes && (
                    <div>
                      <dt>Notiz</dt>
                      <dd className="documents-notes">{doc.notes}</dd>
                    </div>
                  )}
                </dl>
                <details className="documents-file-facts">
                  <summary>Datei-Informationen</summary>
                  <dl className="documents-facts">
                    <div>
                      <dt>Umfang</dt>
                      <dd>
                        {doc.page_count
                          ? `${doc.page_count} ${doc.page_count === 1 ? "Seite" : "Seiten"} · `
                          : ""}
                        {sizeLabel(doc.size_bytes)}
                      </dd>
                    </div>
                    <div>
                      <dt>Hochgeladen</dt>
                      <dd>{formatDateTime(doc.created_at)}</dd>
                    </div>
                    {doc.processed_at && (
                      <div>
                        <dt>Gelesen</dt>
                        <dd>{formatDateTime(doc.processed_at)}</dd>
                      </div>
                    )}
                  </dl>
                </details>
              </>
            )}
          </section>

          <DocumentAiFilingSection
            key={doc.id}
            documentId={doc.id}
            outcome={doc.ai_filing}
            canEdit={canEdit}
            onOpenDocument={(id) => onOpenDocument(id, page)}
          />

          <section aria-labelledby={`${baseId}-fields`}>
            <h3 id={`${baseId}-fields`}>Erkannte Felder</h3>
            <DocumentFields
              key={`${extraction?.id ?? "none"}:${extraction?.confirmed_at ?? ""}`}
              docType={doc.doc_type}
              documentReady={ready}
              extraction={extraction}
              extractionLoading={extractionQuery.isLoading}
              canEdit={canEdit}
              pending={confirm.isPending}
              error={confirm.error ? documentErrorMessage(confirm.error) : null}
              activeField={activeField}
              onLocate={locate}
              onConfirm={(fields) => confirm.mutate(fields)}
            />
          </section>

          {!openHealthSuggestion && (
            <DocumentCollectionMembership
              documentId={documentId}
              healthPersonId={doc.health_person_id}
              canEditDocument={doc.can_edit !== false}
            />
          )}
          <section aria-labelledby={`${baseId}-links`}>
            <h3 id={`${baseId}-links`}>Verknüpfungen</h3>
            <DocumentLinks
              links={doc.links}
              canEdit={canEdit}
              pending={addLink.isPending || removeLink.isPending}
              error={
                addLink.error
                  ? documentErrorMessage(addLink.error)
                  : removeLink.error
                    ? documentErrorMessage(removeLink.error)
                    : null
              }
              onAdd={(input) => addLink.mutate(input)}
              onRemove={(linkId) => removeLink.mutate(linkId)}
            />
          </section>
        </aside>
      </div>
    </DetailPanel>
  );
}
