import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { NavIcon } from "../NavIcon";
import { useDocumentCollections } from "../../hooks/useDocumentCollections";
import { buildCollectionTree, collectionPathLabel, flattenTree } from "../../lib/collectionTree";
import {
  addDocumentToCollection,
  documentCollectionsQueryKey,
  documentErrorMessage,
  documentsQueryKey,
  listDocumentCollections,
  removeDocumentFromCollection,
  type DocumentCollection,
} from "../../lib/documentsApi";
import { reimbursementDocumentsQueryKey } from "../../lib/reimbursementsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentCollections.css";

interface DocumentCollectionMembershipProps {
  documentId: string;
  /** Person des Gesundheitsbelegs; null/undefined = allgemeines Dokument. */
  healthPersonId?: string | null;
  /** false: nur lesbar (z. B. Gesundheitsbeleg ohne Verwaltungsfreigabe). */
  canEditDocument?: boolean;
}

function markerText(collection: DocumentCollection): string {
  const parts: string[] = [];
  if (collection.health_person_id)
    parts.push(`privat · ${collection.health_person_name ?? "Person"}`);
  if (collection.origin === "ai") parts.push("KI");
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** Zugehörigkeiten ändern, ohne die Originaldatei anzufassen. Eine private
 *  Akte nimmt nur Belege ihrer Person auf; ein allgemeines Dokument wird beim
 *  Einordnen dieser Person zugeordnet (und in Erstattungen geführt). */
export function DocumentCollectionMembership({
  documentId,
  healthPersonId = null,
  canEditDocument = true,
}: DocumentCollectionMembershipProps) {
  const { token, householdId, enabled, canEdit: canEditHousehold } = useDocumentsContext();
  const canEdit = canEditHousehold && canEditDocument;
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState("");
  const titleId = useId();
  const all = useDocumentCollections({ enabled: canEdit });
  const memberships = useQuery({
    queryKey: documentCollectionsQueryKey(householdId, documentId),
    queryFn: () => listDocumentCollections(token, householdId, documentId),
    enabled,
    retry: false,
    staleTime: 20_000,
  });
  const edit = useMutation({
    mutationFn: ({
      collectionId,
      action,
      assignPerson,
    }: {
      collectionId: string;
      action: "add" | "remove";
      assignPerson?: boolean;
    }) =>
      action === "add"
        ? addDocumentToCollection(token, householdId, collectionId, documentId, { assignPerson })
        : removeDocumentFromCollection(token, householdId, collectionId, documentId),
    onSuccess: async () => {
      setChoice("");
      // Erstattungen zeigt die Akten seiner Belege (Filter, Zahlen); eine
      // Quellakte oder eine Personenzuordnung kann ausserdem Belege bringen.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) }),
        queryClient.invalidateQueries({ queryKey: reimbursementDocumentsQueryKey(householdId) }),
      ]);
    },
  });
  if (!Array.isArray(memberships.data)) return null;
  const memberIds = new Set(memberships.data.map((collection) => collection.id));
  const available = flattenTree(buildCollectionTree(all.collections))
    .map((node) => node.collection)
    .filter(
      (collection) =>
        collection.kind === "manual" &&
        !memberIds.has(collection.id) &&
        // Private Akten nur für Belege derselben Person oder allgemeine Dokumente
        // (die beim Einordnen der Person zugeordnet werden).
        (!collection.health_person_id ||
          !healthPersonId ||
          collection.health_person_id === healthPersonId),
    );
  if (!canEdit && memberships.data.length === 0) return null;
  const selectedCollection = available.find((collection) => collection.id === choice);
  const assignsPerson = Boolean(selectedCollection?.health_person_id && !healthPersonId);
  return (
    <section aria-labelledby={titleId}>
      <h3 id={titleId}>Akten</h3>
      {memberships.data.length ? (
        <ul className="documents-collection-membership">
          {memberships.data.map((collection) => {
            const label = collectionPathLabel(collection);
            return (
              <li key={collection.id}>
                <Link
                  to={`/dokumente?collection_id=${encodeURIComponent(collection.id)}`}
                  title={collection.kind === "smart" ? "Intelligente Akte öffnen" : "Akte öffnen"}
                >
                  <NavIcon
                    name={
                      collection.health_person_id
                        ? "lock"
                        : collection.kind === "smart"
                          ? "sparkles"
                          : "folder"
                    }
                    className="documents-icon"
                  />
                  {label}
                  {collection.health_person_id && (
                    <span className="documents-collection-marker">
                      privat · {collection.health_person_name ?? "Person"}
                    </span>
                  )}
                  {collection.origin === "ai" && (
                    <span
                      className="documents-collection-marker documents-collection-marker--ai"
                      title="Von der KI angelegt"
                    >
                      KI
                    </span>
                  )}
                </Link>
                {canEdit && collection.kind === "manual" && (
                  <button
                    type="button"
                    disabled={edit.isPending}
                    aria-label={`Aus Akte ${label} entfernen`}
                    title="Nur die Zuordnung entfernen, nicht das Dokument"
                    onClick={() => edit.mutate({ action: "remove", collectionId: collection.id })}
                  >
                    ×
                  </button>
                )}
              </li>
            );
          })}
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
              value={selectedCollection ? choice : ""}
              onChange={(event) => setChoice(event.target.value)}
            >
              <option value="">Akte auswählen</option>
              {available.map((collection) => (
                <option key={collection.id} value={collection.id}>
                  {collectionPathLabel(collection)}
                  {markerText(collection)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn-secondary"
            disabled={!selectedCollection || edit.isPending}
            onClick={() =>
              selectedCollection &&
              edit.mutate({
                action: "add",
                collectionId: selectedCollection.id,
                assignPerson: assignsPerson,
              })
            }
          >
            {assignsPerson ? "Zuordnen und Person übernehmen" : "Zuordnen"}
          </button>
          {assignsPerson && selectedCollection && (
            <p className="documents-muted documents-collection-membership-note">
              Die Akte ist privat für {selectedCollection.health_person_name ?? "eine Person"}. Das
              Dokument wird dabei dieser Person zugeordnet und in Erstattungen geführt.
            </p>
          )}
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
