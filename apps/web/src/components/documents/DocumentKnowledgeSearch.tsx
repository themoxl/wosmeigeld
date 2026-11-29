import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  clearDocumentPassages,
  documentEmbeddingStatus,
  findPassages,
  indexDocumentPassages,
  passageErrorMessage,
  type PassageMode,
} from "../../lib/documentPassagesApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentKnowledgeSearch.css";

interface DocumentKnowledgeSearchProps {
  collectionId?: string | null;
  onOpenDocument: (id: string, page?: number) => void;
}

/** Seitenbezogene Quellen, keine generierte Antwort und keine externen Webtreffer. */
export function DocumentKnowledgeSearch({
  collectionId = null,
  onOpenDocument,
}: DocumentKnowledgeSearchProps) {
  const { householdId, token, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<PassageMode>("lexical");
  const [resetScope, setResetScope] = useState<string | null>(null);
  const currentScope = `${householdId}:${collectionId ?? ""}`;
  const [request, setRequest] = useState<{
    householdId: string;
    collectionId: string | null;
    q: string;
    mode: PassageMode;
    offset: number;
  } | null>(null);
  // Alte Treffer dürfen nie unter einer neu gewählten Akte/einem neuen
  // Haushalt gezeigt werden, auch wenn die Anfrage noch nicht fertig war.
  const active =
    request?.householdId === householdId && request.collectionId === collectionId ? request : null;
  const statusKey = ["document-embedding-status", householdId, collectionId] as const;
  const embedding = useQuery({
    queryKey: statusKey,
    queryFn: ({ signal }) => documentEmbeddingStatus(token, householdId, collectionId, signal),
    enabled,
    retry: false,
    staleTime: 15_000,
  });
  const search = useQuery({
    queryKey: ["document-passages", householdId, collectionId, active],
    queryFn: ({ signal }) =>
      findPassages(
        token,
        householdId,
        active!.q,
        collectionId,
        active!.mode,
        active!.offset,
        signal,
      ),
    enabled: enabled && active !== null,
    retry: false,
  });
  const index = useMutation({
    mutationFn: (scope: { householdId: string; collectionId: string | null }) =>
      indexDocumentPassages(token, scope.householdId, scope.collectionId),
    onSuccess: (_data, scope) => {
      void queryClient.invalidateQueries({
        queryKey: ["document-embedding-status", scope.householdId, scope.collectionId],
      });
      void queryClient.invalidateQueries({ queryKey: ["document-passages", scope.householdId] });
    },
  });
  const indexScopeMatches =
    index.variables?.householdId === householdId && index.variables?.collectionId === collectionId;
  const status = embedding.data;
  const clear = useMutation({
    mutationFn: (scope: { householdId: string; collectionId: string | null }) =>
      clearDocumentPassages(token, scope.householdId, scope.collectionId),
    onSuccess: (_data, scope) => {
      setResetScope(null);
      void queryClient.invalidateQueries({
        queryKey: ["document-embedding-status", scope.householdId, scope.collectionId],
      });
      void queryClient.invalidateQueries({ queryKey: ["document-passages", scope.householdId] });
    },
  });
  const resetScopeMatches =
    clear.variables?.householdId === householdId && clear.variables?.collectionId === collectionId;
  const effectiveMode = status?.configured ? mode : "lexical";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const q = draft.trim();
    if (!q || !enabled) return;
    if (active?.q === q && active.mode === effectiveMode && active.offset === 0) {
      void search.refetch();
    } else {
      setRequest({ householdId, collectionId, q, mode: effectiveMode, offset: 0 });
    }
  }

  const result = active ? search.data : undefined;
  return (
    <section className="knowledge-search" aria-label="Wissenssuche">
      <h3>Wissenssuche</h3>
      <p className="muted-text">
        Durchsuche die gelesenen Seiten {collectionId ? "dieser Akte" : "aller Haushaltsdokumente"}
        nach konkreten Textstellen. Jeder Treffer öffnet die passende Seite im Original.
      </p>
      <form className="knowledge-search-form" onSubmit={submit}>
        <label>
          Suchbegriffe
          <input
            className="form-input"
            placeholder="z. B. Tilgungszuschuss"
            value={draft}
            maxLength={300}
            required
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        {status?.configured && (
          <label>
            Suchmodus
            <select
              className="form-input"
              value={mode}
              onChange={(event) => setMode(event.target.value as PassageMode)}
            >
              <option value="lexical">Volltext</option>
              <option value="hybrid">Volltext + lokale Semantik</option>
            </select>
          </label>
        )}
        <button className="btn-primary" type="submit" disabled={!draft.trim() || !enabled}>
          Suchen
        </button>
      </form>
      {status?.configured && (
        <div className="knowledge-search-index">
          <span>
            Lokaler Index: {status.indexed_pages} von {status.eligible_pages} Seiten
            {status.oversized_pages > 0
              ? ` · ${status.oversized_pages} sehr lange Seiten nur im Volltext`
              : ""}
          </span>
          {canEdit && status.indexed_pages < status.eligible_pages && (
            <button
              className="btn-secondary"
              type="button"
              disabled={index.isPending || clear.isPending}
              onClick={() => index.mutate({ householdId, collectionId })}
            >
              {index.isPending ? "Wird lokal indexiert …" : "Nächste 4 Seiten indexieren"}
            </button>
          )}
          {canEdit && status.indexed_pages > 0 && resetScope !== currentScope && (
            <button
              className="btn-secondary"
              type="button"
              disabled={index.isPending || clear.isPending}
              onClick={() => setResetScope(currentScope)}
            >
              Index zurücksetzen
            </button>
          )}
          {canEdit && resetScope === currentScope && (
            <>
              <span>Nur die Suchvektoren entfernen? Originale und Volltext bleiben erhalten.</span>
              <button
                className="btn-secondary"
                type="button"
                disabled={clear.isPending || index.isPending}
                onClick={() => clear.mutate({ householdId, collectionId })}
              >
                {clear.isPending ? "Wird zurückgesetzt …" : "Ja, Index zurücksetzen"}
              </button>
              <button
                className="btn-secondary"
                type="button"
                disabled={clear.isPending}
                onClick={() => setResetScope(null)}
              >
                Abbrechen
              </button>
            </>
          )}
          <small>
            Nur auf ausdrücklichen Klick gehen Textausschnitte zum konfigurierten lokalen
            Embedding-Dienst. Keine Cloud-Verarbeitung für den Index.
          </small>
          {indexScopeMatches && index.isSuccess && (
            <small role="status">{index.data.indexed_pages} Seiten indexiert.</small>
          )}
          {indexScopeMatches && index.isError && (
            <small role="alert">{passageErrorMessage(index.error)}</small>
          )}
          {resetScopeMatches && clear.isError && (
            <small role="alert">{passageErrorMessage(clear.error)}</small>
          )}
        </div>
      )}
      {status && !status.configured && (
        <small className="muted-text">
          Lokale Semantik ist nicht eingerichtet. Die Volltextsuche funktioniert ohne KI-Modell.
        </small>
      )}
      {active && search.isFetching && <p role="status">Fundstellen werden gesucht …</p>}
      {active && search.isError && <p role="alert">{passageErrorMessage(search.error)}</p>}
      {result && !search.isFetching && (
        <>
          {result.mode === "hybrid" && (
            <p className="muted-text" role="status">
              {result.semantic_status === "used"
                ? "Begrenzte Top-Treffer aus Volltext und lokalem Index."
                : "Semantische Suche derzeit nicht verfügbar; es werden Volltexttreffer gezeigt."}
              {result.scan_capped ? " Der Vektorscan ist aufgrund der Bestandsgröße begrenzt." : ""}
            </p>
          )}
          {!result.items.length && <p>Keine passenden Textstellen gefunden.</p>}
          <ul className="knowledge-search-results">
            {result.items.map((item) => (
              <li key={`${item.document_id}:${item.page}`}>
                <div className="knowledge-search-hit-header">
                  <strong>{item.title}</strong>
                  <small>
                    Seite {item.page} ·{" "}
                    {item.source === "lexical"
                      ? "Volltext"
                      : item.source === "semantic"
                        ? "Semantik"
                        : "Beide"}
                    {item.is_superseded ? " · frühere Version" : ""}
                    {item.document_date ? ` · ${item.document_date}` : ""}
                  </small>
                </div>
                <p>{item.snippet}</p>
                <button
                  className="btn-secondary"
                  type="button"
                  onClick={() => onOpenDocument(item.document_id, item.page)}
                >
                  Original öffnen · S. {item.page}
                </button>
              </li>
            ))}
          </ul>
          {active && result.mode === "lexical" && (active.offset > 0 || result.has_more) && (
            <div className="knowledge-search-paging">
              <button
                className="btn-secondary"
                type="button"
                disabled={active.offset === 0}
                onClick={() => setRequest({ ...active, offset: Math.max(0, active.offset - 12) })}
              >
                Zurück
              </button>
              <button
                className="btn-secondary"
                type="button"
                disabled={!result.has_more || active.offset + 12 > 2000}
                onClick={() => setRequest({ ...active, offset: active.offset + 12 })}
              >
                Weitere Treffer
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
