import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Modal } from "../Modal";
import { CollectionTree } from "../documents/CollectionTree";
import { useDocumentsContext } from "../documents/useDocumentsContext";
import { buildCollectionTree, flattenTree } from "../../lib/collectionTree";
import {
  documentCollectionsQueryKey,
  documentErrorMessage,
  setReimbursementSources,
  type DocumentCollection,
} from "../../lib/documentsApi";
import { reimbursementDocumentsQueryKey } from "../../lib/reimbursementsApi";
import "./reimbursementCollections.css";

export interface ReimbursementSourcesDialogProps {
  /** Alle sichtbaren Akten; anhaken lassen sich nur manuelle. */
  collections: readonly DocumentCollection[];
  onClose: () => void;
  /** Nach dem Speichern (die Abfragen sind dann schon neu angestoßen). */
  onSaved?: () => void;
}

const isManual = (collection: DocumentCollection) => collection.kind === "manual";

function sourceIds(collections: readonly DocumentCollection[]): Set<string> {
  return new Set(
    collections
      .filter((item) => isManual(item) && item.reimbursement_source)
      .map((item) => item.id),
  );
}

/**
 * „Akten für Erstattungen“: legt alle Quellakten in einem Schritt fest. Was in
 * einer Quellakte oder ihren Unterakten liegt, führt der Server automatisch
 * als Erstattungsbeleg.
 */
export function ReimbursementSourcesDialog({
  collections,
  onClose,
  onSaved,
}: ReimbursementSourcesDialogProps) {
  const { token, householdId } = useDocumentsContext();
  const queryClient = useQueryClient();
  const initial = useMemo(() => sourceIds(collections), [collections]);
  const [checked, setChecked] = useState<ReadonlySet<string>>(initial);
  // Reihenfolge wie im Baum, damit der Server eine stabile Liste bekommt.
  const ordered = useMemo(
    () => flattenTree(buildCollectionTree(collections)).map((node) => node.collection),
    [collections],
  );
  const changed = checked.size !== initial.size || [...checked].some((id) => !initial.has(id));
  const hasManual = collections.some(isManual);

  const save = useMutation({
    mutationFn: (ids: string[]) => setReimbursementSources(token, householdId, ids),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: documentCollectionsQueryKey(householdId) }),
        queryClient.invalidateQueries({ queryKey: reimbursementDocumentsQueryKey(householdId) }),
      ]);
      onSaved?.();
      onClose();
    },
  });

  const toggle = (id: string) =>
    setChecked((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <Modal title="Akten für Erstattungen" onClose={onClose}>
      <p className="reimbursement-sources-dialog-intro">
        Belege in diesen Akten und ihren Unterakten erscheinen automatisch in Erstattungen.
      </p>
      <div className="reimbursement-sources-dialog-tree">
        <CollectionTree
          mode="check"
          label="Quellakten für Erstattungen"
          collections={collections}
          checkedIds={checked}
          onToggle={toggle}
          isCheckable={isManual}
          emptyText="Noch keine Akten. Lege sie unter Dokumente an."
        />
      </div>
      {hasManual && collections.some((item) => !isManual(item)) && (
        <p className="reimbursement-sources-dialog-note">
          Intelligente Akten lassen sich nicht als Quelle wählen.
        </p>
      )}
      {save.error && (
        <p className="reimbursement-sources-dialog-error" role="alert">
          {documentErrorMessage(save.error)}
        </p>
      )}
      <div className="modal-actions">
        <button type="button" className="btn-secondary" onClick={onClose} disabled={save.isPending}>
          Abbrechen
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={!changed || save.isPending}
          onClick={() =>
            save.mutate(ordered.filter((item) => checked.has(item.id)).map((item) => item.id))
          }
        >
          {save.isPending ? "Wird gespeichert …" : "Speichern"}
        </button>
      </div>
    </Modal>
  );
}
