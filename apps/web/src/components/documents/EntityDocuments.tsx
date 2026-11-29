import { useEffect, useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { useFormatDate } from "../../hooks/useProfile";
import { contractDocumentChecksQueryKey } from "../../lib/contractDocumentCheck";
import {
  DOC_TYPE_LABEL,
  createDocumentLink,
  documentErrorMessage,
  documentsQueryKey,
  entityDocumentsQueryKey,
  listDocuments,
  type EntityType,
} from "../../lib/documentsApi";
import { DocumentStatusChip } from "./DocumentList";
import { DocumentUpload } from "./DocumentUpload";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documents.css";

export interface EntityDocumentsProps {
  entityType: EntityType;
  entityId: string;
  /** Anzeigename des Objekts fuer Beschriftungen ("Vertrag Streaming"). */
  entityLabel: string;
  /** Ueberschriftenebene im umgebenden Dialog. */
  headingLevel?: 3 | 4;
}

/**
 * Abschnitt "Dokumente" an einem Objekt (Vertrag, Police): verknuepfte
 * Dokumente listen und oeffnen, eine Datei hochladen und gleich verknuepfen,
 * ein vorhandenes Dokument verknuepfen. Loesen und Bearbeiten geschehen auf
 * der Dokumente-Seite - dort steht die Verknuepfung samt ihrer Rolle.
 */
export function EntityDocuments({
  entityType,
  entityId,
  entityLabel,
  headingLevel = 3,
}: EntityDocumentsProps) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { formatDate } = useFormatDate();
  const baseId = useId();
  const Heading = headingLevel === 3 ? "h3" : "h4";
  const [linking, setLinking] = useState(false);
  const [searchDraft, setSearchDraft] = useState("");
  const [search, setSearch] = useState("");

  useEffect(() => {
    const handle = window.setTimeout(() => setSearch(searchDraft.trim()), 300);
    return () => window.clearTimeout(handle);
  }, [searchDraft]);

  const linkedQuery = useQuery({
    queryKey: entityDocumentsQueryKey(householdId, entityType, entityId),
    queryFn: () => listDocuments(token, householdId, { entityType, entityId, limit: 50 }),
    enabled,
    refetchInterval: (query) =>
      query.state.data?.items?.some(
        (item) => item.status === "pending" || item.status === "processing",
      )
        ? 3_000
        : false,
  });
  const linked = linkedQuery.data?.items ?? [];
  const linkedIds = new Set(linked.map((item) => item.id));

  const candidatesQuery = useQuery({
    queryKey: [...documentsQueryKey(householdId), "link-candidates", search],
    queryFn: () => listDocuments(token, householdId, { q: search || undefined, limit: 10 }),
    enabled: enabled && linking,
  });
  const candidates = (candidatesQuery.data?.items ?? []).filter((item) => !linkedIds.has(item.id));

  const link = useMutation({
    mutationFn: (documentId: string) =>
      createDocumentLink(token, householdId, documentId, {
        entity_type: entityType,
        entity_id: entityId,
      }),
    onSuccess: () => invalidateAfterChange(),
  });

  // Neue Unterlagen aendern auch die Vertragspruefung.
  function invalidateAfterChange() {
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) }),
      queryClient.invalidateQueries({ queryKey: contractDocumentChecksQueryKey(householdId) }),
    ]);
  }

  const open = (documentId: string) =>
    navigate(`/dokumente?document_id=${encodeURIComponent(documentId)}`);

  return (
    <section className="entity-documents" aria-labelledby={`${baseId}-title`}>
      <Heading id={`${baseId}-title`} className="entity-documents-title">
        Dokumente
      </Heading>
      {linkedQuery.isLoading ? (
        <p className="documents-muted" role="status">
          Dokumente werden geladen …
        </p>
      ) : linkedQuery.error ? (
        <p className="documents-error" role="alert">
          {documentErrorMessage(linkedQuery.error)}
        </p>
      ) : linked.length === 0 ? (
        <p className="documents-muted">Mit {entityLabel} ist noch kein Dokument verknüpft.</p>
      ) : (
        <ul className="entity-documents-list">
          {linked.map((item) => (
            <li key={item.id}>
              <Link to={`/dokumente?document_id=${encodeURIComponent(item.id)}`}>{item.title}</Link>
              <span className="documents-muted">
                {item.doc_type ? DOC_TYPE_LABEL[item.doc_type] : "Typ noch offen"}
                {item.document_date ? ` · ${formatDate(item.document_date)}` : ""}
              </span>
              <DocumentStatusChip status={item.status} />
            </li>
          ))}
        </ul>
      )}

      {canEdit && (
        <div className="entity-documents-actions">
          <DocumentUpload
            compact
            entity={{ type: entityType, id: entityId, label: entityLabel }}
            onOpenDocument={open}
            onUploaded={() => void invalidateAfterChange()}
          />
          {linking ? (
            <div
              className="entity-documents-link"
              role="group"
              aria-label="Vorhandenes Dokument verknüpfen"
            >
              <label className="documents-field-input">
                <span>Vorhandenes Dokument suchen</span>
                <input
                  className="form-input"
                  type="search"
                  value={searchDraft}
                  placeholder="Titel, Dateiname oder Text"
                  onChange={(event) => setSearchDraft(event.target.value)}
                />
              </label>
              {candidatesQuery.isLoading ? (
                <p className="documents-muted" role="status">
                  Suche läuft …
                </p>
              ) : candidates.length === 0 ? (
                <p className="documents-muted">Kein passendes Dokument gefunden.</p>
              ) : (
                <ul className="entity-documents-candidates">
                  {candidates.map((item) => (
                    <li key={item.id}>
                      <span>
                        {item.title}
                        <span className="documents-muted">
                          {" "}
                          · {item.doc_type ? DOC_TYPE_LABEL[item.doc_type] : "Typ offen"}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={link.isPending}
                        onClick={() => link.mutate(item.id)}
                        aria-label={`„${item.title}“ mit ${entityLabel} verknüpfen`}
                      >
                        Verknüpfen
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {link.error && (
                <p className="documents-error" role="alert">
                  {documentErrorMessage(link.error)}
                </p>
              )}
              <button type="button" className="btn-secondary" onClick={() => setLinking(false)}>
                Fertig
              </button>
            </div>
          ) : (
            <button type="button" className="btn-secondary" onClick={() => setLinking(true)}>
              Vorhandenes Dokument verknüpfen
            </button>
          )}
        </div>
      )}
    </section>
  );
}
