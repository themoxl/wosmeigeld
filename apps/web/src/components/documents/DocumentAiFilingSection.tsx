import { useId } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useFormatDate } from "../../hooks/useProfile";
import { aiReasonInfo } from "../../lib/aiReasons";
import {
  AI_FILING_OUTCOME_LABEL,
  AI_FILING_REASON_LABEL,
  REVERT_MARK_LABEL,
  describeChange,
  documentFilingQueryKey,
  getDocumentFiling,
  requestFiling,
  requestSummary,
  revertDocumentFiling,
  revertSummary,
} from "../../lib/documentAiApi";
import {
  documentErrorMessage,
  documentsQueryKey,
  type DocumentAiFilingOutcome,
} from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentAi.css";

export interface DocumentAiFilingSectionProps {
  documentId: string;
  /** ai_filing des Dokuments; ohne Stand zeigt der Abschnitt nichts. */
  outcome: DocumentAiFilingOutcome | null | undefined;
  /** Schreibrecht für genau dieses Dokument (Haushaltsrolle und can_edit). */
  canEdit: boolean;
  onOpenDocument: (documentId: string) => void;
}

function reasonText(reason: string | null): string | null {
  if (!reason) return null;
  return AI_FILING_REASON_LABEL[reason] ?? aiReasonInfo(reason)?.text ?? null;
}

/**
 * KI-Ablage eines Dokuments: Stand, was die KI geändert hat (Journal), ein
 * Hinweis auf ein mögliches Duplikat und "Rückgängig" für alle noch offenen
 * Änderungen an diesem Dokument.
 */
export function DocumentAiFilingSection({
  documentId,
  outcome,
  canEdit,
  onOpenDocument,
}: DocumentAiFilingSectionProps) {
  const { token, householdId, enabled } = useDocumentsContext();
  const queryClient = useQueryClient();
  const { formatDateTime } = useFormatDate();
  const titleId = useId();
  // Wartet das Dokument noch, gibt es weder Journal noch Hinweise.
  const hasState = Boolean(outcome && outcome !== "requested");
  const stateQuery = useQuery({
    queryKey: documentFilingQueryKey(householdId, documentId),
    queryFn: () => getDocumentFiling(token, householdId, documentId),
    enabled: enabled && hasState,
    retry: false,
  });
  const revert = useMutation({
    mutationFn: () => revertDocumentFiling(token, householdId, documentId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) }),
  });
  const again = useMutation({
    mutationFn: () => requestFiling(token, householdId, { document_ids: [documentId] }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) }),
  });

  if (!outcome) return null;
  // Nach Zurücknehmen oder einem Fehler legt die KI nur auf Anfrage erneut ab.
  const canRequest = outcome === "reverted" || outcome === "failed" || outcome === "skipped";
  const state = hasState ? stateQuery.data : undefined;
  const changes = (state?.changes ?? []).filter((change) => change.kind !== "revert");
  const reason =
    outcome === "skipped" || outcome === "failed" ? reasonText(state?.reason ?? null) : null;
  const duplicateId = state?.possible_duplicate_of ?? null;
  const duplicateTitle = state?.possible_duplicate_title?.trim() || null;

  return (
    <section className="document-ai-filing" aria-labelledby={titleId}>
      <h3 id={titleId}>KI-Ablage</h3>
      <p className="document-ai-filing__head">
        <span className={`documents-chip document-ai-chip document-ai-chip--${outcome}`}>
          {AI_FILING_OUTCOME_LABEL[outcome]}
        </span>
        {state?.checked_at && (
          <span className="documents-muted">{formatDateTime(state.checked_at)}</span>
        )}
      </p>
      {reason && <p className="documents-muted">{reason}</p>}
      {hasState && stateQuery.isLoading && (
        <p role="status" className="documents-muted">
          KI-Änderungen werden geladen …
        </p>
      )}
      {stateQuery.error && (
        <p role="alert" className="documents-error">
          {documentErrorMessage(stateQuery.error)}
        </p>
      )}
      {duplicateId && (
        <p className="documents-notice document-ai-filing__duplicate">
          {duplicateTitle
            ? `Möglicherweise ein Duplikat von „${duplicateTitle}“.`
            : "Möglicherweise ein Duplikat eines Dokuments, das du nicht sehen kannst."}
          {duplicateTitle && (
            <>
              {" "}
              <button
                type="button"
                className="documents-link-button"
                aria-label={`„${duplicateTitle}“ öffnen`}
                onClick={() => onOpenDocument(duplicateId)}
              >
                Öffnen
              </button>
            </>
          )}
        </p>
      )}
      {changes.length > 0 && (
        <ul className="document-ai-changes" aria-label="Änderungen der KI">
          {changes.map((change) => (
            <li
              key={change.id}
              className={change.reverted ? "document-ai-change--reverted" : undefined}
            >
              <span className="document-ai-change__text">{describeChange(change)}</span>
              {change.reverted && (
                <span className="documents-muted"> · {REVERT_MARK_LABEL[change.reverted]}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {state && changes.length === 0 && outcome !== "failed" && (
        <p className="documents-muted">Die KI hat an diesem Dokument nichts geändert.</p>
      )}
      {canEdit && (state?.can_revert || canRequest) && (
        <div className="document-ai-actions">
          {state?.can_revert && (
            <button
              type="button"
              className="btn-secondary"
              title="Nimmt alle noch offenen Änderungen der KI an diesem Dokument zurück. Was du seither selbst geändert hast, bleibt."
              onClick={() => revert.mutate()}
              disabled={revert.isPending}
            >
              {revert.isPending ? "Wird zurückgenommen …" : "Rückgängig"}
            </button>
          )}
          {canRequest && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => again.mutate()}
              disabled={again.isPending}
            >
              {again.isPending ? "Wird angefragt …" : "Erneut ablegen lassen"}
            </button>
          )}
        </div>
      )}
      {again.data && (
        <p role="status" className="documents-muted">
          {requestSummary(again.data)}
        </p>
      )}
      {again.error && (
        <p role="alert" className="documents-error">
          {documentErrorMessage(again.error)}
        </p>
      )}
      {revert.data && (
        <p role="status" className="documents-muted">
          {revertSummary(revert.data)}
        </p>
      )}
      {revert.error && (
        <p role="alert" className="documents-error">
          {documentErrorMessage(revert.error)}
        </p>
      )}
    </section>
  );
}
