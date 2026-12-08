import { useMutation, useQueryClient } from "@tanstack/react-query";
import { markNotDuplicate } from "../../lib/documentAiApi";
import {
  documentErrorMessage,
  documentsQueryKey,
  type HouseholdDocument,
} from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentAi.css";

export interface DocumentDuplicateBannerProps {
  document: Pick<HouseholdDocument, "id" | "duplicate_of_id" | "duplicate_of_title">;
  /** Schreibrecht für genau dieses Dokument (Haushaltsrolle und can_edit). */
  canEdit: boolean;
  onOpenDocument: (documentId: string) => void;
}

/**
 * Hinweis auf ein als Duplikat markiertes (in Listen ausgeblendetes)
 * Dokument: Original öffnen oder die Markierung mit "Kein Duplikat"
 * zurücknehmen - das Paar wird danach nie wieder markiert.
 */
export function DocumentDuplicateBanner({
  document,
  canEdit,
  onOpenDocument,
}: DocumentDuplicateBannerProps) {
  const { token, householdId } = useDocumentsContext();
  const queryClient = useQueryClient();
  const notDuplicate = useMutation({
    mutationFn: () => markNotDuplicate(token, householdId, document.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) }),
  });

  const originalId = document.duplicate_of_id ?? null;
  if (!originalId) {
    return notDuplicate.isSuccess ? (
      <p className="documents-notice" role="status">
        Kein Duplikat: Das Dokument erscheint wieder in den Listen und wird mit diesem Original
        nicht mehr als Duplikat markiert.
      </p>
    ) : null;
  }
  const title = document.duplicate_of_title?.trim() || null;

  return (
    <div className="documents-notice document-duplicate-banner" role="note">
      <p>
        <strong>
          {title
            ? `Duplikat von „${title}“`
            : "Duplikat eines Dokuments, das du nicht sehen kannst"}
        </strong>{" "}
        <span className="documents-muted">In Listen ausgeblendet.</span>
      </p>
      {(title || canEdit) && (
        <div className="document-ai-actions">
          {title && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => onOpenDocument(originalId)}
            >
              Original öffnen
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              className="btn-secondary"
              title="Markierung zurücknehmen: Das Dokument erscheint wieder in den Listen."
              onClick={() => notDuplicate.mutate()}
              disabled={notDuplicate.isPending}
            >
              {notDuplicate.isPending ? "Wird gespeichert …" : "Kein Duplikat"}
            </button>
          )}
        </div>
      )}
      {notDuplicate.error && (
        <p role="alert" className="documents-error">
          {documentErrorMessage(notDuplicate.error)}
        </p>
      )}
    </div>
  );
}
