import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { NavIcon } from "../NavIcon";
import {
  addDocumentToCollection,
  documentCollectionsQueryKey,
  documentErrorMessage,
  documentsQueryKey,
  listDocumentCollections,
  removeDocumentFromCollection,
} from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentCollections.css";

/** Zugehörigkeiten ändern, ohne die Originaldatei anzufassen. */
export function DocumentCollectionMembership({ documentId }: { documentId: string }) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState("");
  const titleId = useId();
  const all = useQuery({
    queryKey: documentCollectionsQueryKey(householdId),
    queryFn: () => listDocumentCollections(token, householdId),
    enabled: enabled && canEdit,
    retry: false,
    staleTime: 20_000,
  });
  const memberships = useQuery({
    queryKey: documentCollectionsQueryKey(householdId, documentId),
    queryFn: () => listDocumentCollections(token, householdId, documentId),
    enabled,
    retry: false,
    staleTime: 20_000,
  });
  const edit = useMutation({
    mutationFn: ({ collectionId, action }: { collectionId: string; action: "add" | "remove" }) =>
      action === "add"
        ? addDocumentToCollection(token, householdId, collectionId, documentId)
        : removeDocumentFromCollection(token, householdId, collectionId, documentId),
    onSuccess: async () => {
      setChoice("");
      await queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
    },
  });
  if (!Array.isArray(memberships.data)) return null;
  const memberIds = new Set(memberships.data.map((collection) => collection.id));
  const available = (Array.isArray(all.data) ? all.data : []).filter(
    (collection) => collection.kind === "manual" && !memberIds.has(collection.id),
  );
  if (!canEdit && memberships.data.length === 0) return null;
  const selected = available.some((collection) => collection.id === choice) ? choice : "";
  return (
    <section aria-labelledby={titleId}>
      <h3 id={titleId}>Akten</h3>
      {memberships.data.length ? (
        <ul className="documents-collection-membership">
          {memberships.data.map((collection) => (
            <li key={collection.id}>
              <Link
                to={`/dokumente?collection_id=${encodeURIComponent(collection.id)}`}
                title={collection.kind === "smart" ? "Intelligente Akte öffnen" : "Akte öffnen"}
              >
                <NavIcon
                  name={collection.kind === "smart" ? "sparkles" : "folder"}
                  className="documents-icon"
                />
                {collection.name}
              </Link>
              {canEdit && collection.kind === "manual" && (
                <button
                  type="button"
                  disabled={edit.isPending}
                  aria-label={`Aus Akte ${collection.name} entfernen`}
                  title="Nur die Zuordnung entfernen, nicht das Dokument"
                  onClick={() => edit.mutate({ action: "remove", collectionId: collection.id })}
                >
                  ×
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="documents-muted">Noch keiner Akte zugeordnet.</p>
      )}
      {canEdit && available.length > 0 && (
        <div className="documents-collection-membership-add">
          <label>
            <span className="documents-visually-hidden">Akte auswählen</span>
            <select
              className="form-input"
              disabled={edit.isPending}
              value={selected}
              onChange={(event) => setChoice(event.target.value)}
            >
              <option value="">Akte auswählen</option>
              {available.map((collection) => (
                <option key={collection.id} value={collection.id}>
                  {collection.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn-secondary"
            disabled={!selected || edit.isPending}
            onClick={() => edit.mutate({ action: "add", collectionId: selected })}
          >
            Zuordnen
          </button>
        </div>
      )}
      {edit.error && (
        <p className="documents-error" role="alert">
          {documentErrorMessage(edit.error)}
        </p>
      )}
    </section>
  );
}
