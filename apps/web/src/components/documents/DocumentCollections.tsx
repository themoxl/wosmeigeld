import { useEffect, useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { NavIcon } from "../NavIcon";
import {
  DOC_TYPES,
  DOC_TYPE_LABEL,
  addDocumentToCollection,
  createDocumentCollection,
  deleteDocumentCollection,
  documentCollectionsQueryKey,
  documentErrorMessage,
  documentsQueryKey,
  listDocuments,
  updateDocumentCollection,
  type DocType,
  type DocumentCollection,
  type DocumentCollectionCreate,
  type DocumentCollectionKind,
  type DocumentCollectionUpdate,
} from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import { CollectionTheaButton } from "./CollectionTheaButton";
import "./documentCollections.css";

type Editor =
  { mode: "create"; prefill: string } | { mode: "edit"; collection: DocumentCollection };

interface DocumentCollectionsProps {
  collections: DocumentCollection[];
  selectedId: string | null;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onSelect: (collectionId: string | null) => void;
  onDeleted: (collectionId: string) => void;
  newCollectionName: string | null;
  onConsumeNewCollection: () => void;
  existingIds: ReadonlySet<string>;
}

/** Akten sind virtuelle Verzeichnisse. Die Datei selbst bleibt in der DMS-Ablage. */
export function DocumentCollections({
  collections,
  selectedId,
  loading,
  error,
  onRetry,
  onSelect,
  onDeleted,
  newCollectionName,
  onConsumeNewCollection,
  existingIds,
}: DocumentCollectionsProps) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [seenPrefill, setSeenPrefill] = useState<string | null>(null);
  const [pickerId, setPickerId] = useState<string | null>(null);
  const [deleteArmedId, setDeleteArmedId] = useState<string | null>(null);
  const selected = collections.find((collection) => collection.id === selectedId);
  const selectId = useId();

  if (enabled && newCollectionName !== seenPrefill) {
    setSeenPrefill(newCollectionName);
    if (canEdit && newCollectionName !== null)
      setEditor({ mode: "create", prefill: newCollectionName.slice(0, 120) });
  }
  useEffect(() => {
    if (newCollectionName !== null && enabled) onConsumeNewCollection();
  }, [enabled, newCollectionName, onConsumeNewCollection]);

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
  const save = useMutation({
    mutationFn: (command: { editor: Editor; input: DocumentCollectionCreate }) => {
      if (command.editor.mode === "create")
        return createDocumentCollection(token, householdId, command.input);
      const { kind: _kind, ...input } = command.input;
      return updateDocumentCollection(token, householdId, command.editor.collection.id, input);
    },
    onSuccess: (collection, command) => {
      // Die gespeicherte Akte direkt in der Auswahl anbieten, bevor der Refetch endet.
      queryClient.setQueryData<DocumentCollection[]>(
        documentCollectionsQueryKey(householdId),
        (old) =>
          [...(old ?? []).filter((item) => item.id !== collection.id), collection].sort(
            (left, right) => left.name.localeCompare(right.name, "de"),
          ),
      );
      setEditor(null);
      if (command.editor.mode === "create") onSelect(collection.id);
      void invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: (collectionId: string) =>
      deleteDocumentCollection(token, householdId, collectionId),
    onSuccess: (_result, collectionId) => {
      queryClient.setQueryData<DocumentCollection[]>(
        documentCollectionsQueryKey(householdId),
        (old) => old?.filter((item) => item.id !== collectionId) ?? [],
      );
      setDeleteArmedId(null);
      onDeleted(collectionId);
      void invalidate();
    },
  });

  if (!enabled) return null;

  const visibleEditor =
    editor?.mode === "edit" && editor.collection.id !== selectedId ? null : editor;
  const switchCollection = (id: string | null) => {
    setEditor(null);
    setDeleteArmedId(null);
    setPickerId(null);
    save.reset();
    remove.reset();
    onSelect(id);
  };
  const openEditor = (next: Editor) => {
    setPickerId(null);
    setDeleteArmedId(null);
    save.reset();
    setEditor(next);
  };
  const busy = save.isPending || remove.isPending;

  return (
    <section className="documents-collections" aria-label="Dokumentenakten">
      <div className="documents-collections-bar">
        <label className="documents-collection-select" htmlFor={selectId}>
          <span>
            <NavIcon name="folder" className="documents-icon" /> Akten
          </span>
          <select
            id={selectId}
            className="form-input"
            value={selectedId ?? ""}
            onChange={(event) => switchCollection(event.target.value || null)}
            disabled={loading || error || busy}
          >
            <option value="">{loading ? "Akten werden geladen" : "Keine Akte ausgewählt"}</option>
            {selectedId && !selected && <option value={selectedId}>Akte nicht verfügbar</option>}
            {collections.map((collection) => (
              <option key={collection.id} value={collection.id}>
                {collection.name} ({collection.document_count})
                {collection.kind === "smart" ? " · Smart" : ""}
              </option>
            ))}
          </select>
        </label>
        {canEdit && (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy || error}
            onClick={() => openEditor({ mode: "create", prefill: "" })}
          >
            + Neue Akte
          </button>
        )}
        {error && (
          <button type="button" className="documents-link-button" onClick={onRetry}>
            Akten neu laden
          </button>
        )}
        {selected && (
          <div className="documents-collection-actions">
            {canEdit && selected.kind === "manual" && (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                aria-expanded={pickerId === selected.id}
                onClick={() => {
                  setEditor(null);
                  setDeleteArmedId(null);
                  setPickerId((previous) => (previous === selected.id ? null : selected.id));
                }}
              >
                + Dokument hinzufügen
              </button>
            )}
            <CollectionTheaButton collectionId={selected.id} collectionName={selected.name} />
            {canEdit && (
              <>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => openEditor({ mode: "edit", collection: selected })}
                >
                  Akte bearbeiten
                </button>
                <button
                  type="button"
                  className="documents-delete"
                  disabled={busy}
                  onClick={() => {
                    setPickerId(null);
                    setEditor(null);
                    remove.reset();
                    setDeleteArmedId(selected.id);
                  }}
                >
                  Akte löschen
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {selected && (selected.description || selected.kind === "smart") && (
        <p className="documents-collection-description documents-muted">
          {selected.kind === "smart" && (
            <>
              <strong>Intelligente Akte:</strong>{" "}
              {[
                selected.tag && `Tag ${selected.tag}`,
                selected.doc_type && DOC_TYPE_LABEL[selected.doc_type],
                selected.query && `Text „${selected.query}“`,
              ]
                .filter(Boolean)
                .join(" · ")}
              .
            </>
          )}
          {selected.description && <> {selected.description}</>}
        </p>
      )}
      {selected && deleteArmedId === selected.id && (
        <div
          className="documents-collection-confirm"
          role="group"
          aria-label="Akte löschen bestätigen"
        >
          <span>„{selected.name}“ löschen? Die Originaldokumente bleiben erhalten.</span>
          <button
            type="button"
            className="btn-danger"
            disabled={remove.isPending}
            onClick={() => remove.mutate(selected.id)}
          >
            Akte endgültig löschen
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={remove.isPending}
            onClick={() => setDeleteArmedId(null)}
          >
            Abbrechen
          </button>
          {remove.error && (
            <p className="documents-error" role="alert">
              {documentErrorMessage(remove.error)}
            </p>
          )}
        </div>
      )}
      {visibleEditor && canEdit && (
        <CollectionForm
          key={
            visibleEditor.mode === "create"
              ? `new:${visibleEditor.prefill}`
              : visibleEditor.collection.id
          }
          editor={visibleEditor}
          saving={save.isPending}
          error={save.error ? documentErrorMessage(save.error) : null}
          onCancel={() => setEditor(null)}
          onSave={(input) => save.mutate({ editor: visibleEditor, input })}
        />
      )}
      {selected?.kind === "manual" && pickerId === selected.id && canEdit && (
        <CollectionDocumentPicker
          key={selected.id}
          collection={selected}
          existingIds={existingIds}
          onClose={() => setPickerId(null)}
        />
      )}
    </section>
  );
}

function CollectionForm({
  editor,
  saving,
  error,
  onSave,
  onCancel,
}: {
  editor: Editor;
  saving: boolean;
  error: string | null;
  onSave: (input: DocumentCollectionCreate) => void;
  onCancel: () => void;
}) {
  const existing = editor.mode === "edit" ? editor.collection : undefined;
  const [name, setName] = useState(
    existing?.name ?? (editor.mode === "create" ? editor.prefill : ""),
  );
  const [description, setDescription] = useState(existing?.description ?? "");
  const [kind, setKind] = useState<DocumentCollectionKind>(existing?.kind ?? "manual");
  const [tag, setTag] = useState(existing?.tag ?? "");
  const [docType, setDocType] = useState<DocType | "">(existing?.doc_type ?? "");
  const [query, setQuery] = useState(existing?.query ?? "");
  const valid = Boolean(
    name.trim() && (kind === "manual" || tag.trim() || docType || query.trim()),
  );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!valid || saving) return;
    const fields: DocumentCollectionUpdate = {
      description: description.trim() || null,
      tag: kind === "smart" ? tag.trim() || null : null,
      doc_type: kind === "smart" ? docType || null : null,
      query: kind === "smart" ? query.trim() || null : null,
    };
    onSave({ ...fields, name: name.trim(), kind });
  };
  return (
    <form
      className="documents-collection-form"
      onSubmit={submit}
      aria-label={existing ? "Akte bearbeiten" : "Neue Akte anlegen"}
    >
      <strong>{existing ? "Akte bearbeiten" : "Neue Akte"}</strong>
      <div className="documents-collection-fields">
        <label>
          <span>Name der Akte</span>
          <input
            className="form-input"
            required
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="z. B. Hausbau"
          />
        </label>
        <label>
          <span>Beschreibung (optional)</span>
          <input
            className="form-input"
            maxLength={500}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Worum geht es in dieser Akte?"
          />
        </label>
        {!existing && (
          <label>
            <span>Art</span>
            <select
              className="form-input"
              value={kind}
              onChange={(event) => setKind(event.target.value as DocumentCollectionKind)}
            >
              <option value="manual">Eigene Akte</option>
              <option value="smart">Intelligente Akte</option>
            </select>
          </label>
        )}
      </div>
      {kind === "smart" ? (
        <>
          <p className="documents-muted">
            Dokumente erscheinen automatisch, wenn alle gewählten Kriterien zutreffen. Mindestens
            ein Kriterium ist notwendig.
          </p>
          <div className="documents-collection-fields">
            <label>
              <span>Tag</span>
              <input
                className="form-input"
                maxLength={48}
                value={tag}
                onChange={(event) => setTag(event.target.value)}
                placeholder="z. B. Barmenia"
              />
            </label>
            <label>
              <span>Dokumenttyp</span>
              <select
                className="form-input"
                value={docType}
                onChange={(event) => setDocType(event.target.value as DocType | "")}
              >
                <option value="">Alle Typen</option>
                {DOC_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {DOC_TYPE_LABEL[type]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Volltext</span>
              <input
                className="form-input"
                maxLength={200}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="z. B. KfW"
              />
            </label>
          </div>
        </>
      ) : (
        <p className="documents-muted">
          Füge vorhandene Dokumente hinzu oder lade neue in die Akte hoch. Sie können weiterhin in
          anderen Akten liegen.
        </p>
      )}
      {error && (
        <p className="documents-error" role="alert">
          {error}
        </p>
      )}
      <div className="documents-collection-form-actions">
        <button type="submit" className="btn-primary" disabled={!valid || saving}>
          {saving ? "Wird gespeichert …" : existing ? "Änderungen speichern" : "Akte anlegen"}
        </button>
        <button type="button" className="btn-secondary" disabled={saving} onClick={onCancel}>
          Abbrechen
        </button>
      </div>
    </form>
  );
}

/** Das Original aus der Ablage wählen; derselbe Inhalt wird nicht nochmals hochgeladen. */
function CollectionDocumentPicker({
  collection,
  existingIds,
  onClose,
}: {
  collection: DocumentCollection;
  existingIds: ReadonlySet<string>;
  onClose: () => void;
}) {
  const { token, householdId } = useDocumentsContext();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [added, setAdded] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(draft.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [draft]);
  const candidates = useQuery({
    queryKey: [...documentsQueryKey(householdId), "collection-picker", collection.id, search],
    queryFn: ({ signal }) =>
      listDocuments(token, householdId, { q: search || undefined, limit: 15 }, signal),
    retry: false,
    staleTime: 10_000,
  });
  const add = useMutation({
    mutationFn: (documentId: string) =>
      addDocumentToCollection(token, householdId, collection.id, documentId),
    onSuccess: (_result, documentId) => {
      setAdded((previous) => new Set([...previous, documentId]));
      void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
    },
  });
  return (
    <div
      className="documents-collection-picker"
      role="group"
      aria-label="Vorhandene Dokumente hinzufügen"
    >
      <div className="documents-collection-picker-header">
        <label>
          <span>Dokument aus der Ablage suchen</span>
          <input
            className="form-input"
            type="search"
            maxLength={200}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Titel oder Inhalt"
          />
        </label>
        <button type="button" className="btn-secondary" onClick={onClose}>
          Fertig
        </button>
      </div>
      {candidates.isLoading ? (
        <p className="documents-muted">Dokumente werden geladen …</p>
      ) : candidates.isError ? (
        <p className="documents-error" role="alert">
          {documentErrorMessage(candidates.error)}
        </p>
      ) : (
        <ul className="documents-collection-picker-results">
          {(candidates.data?.items ?? []).map((item) => {
            const present = existingIds.has(item.id) || added.has(item.id);
            return (
              <li key={item.id}>
                <span>{item.title}</span>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={present || add.isPending}
                  aria-label={`${item.title} zur Akte hinzufügen`}
                  onClick={() => add.mutate(item.id)}
                >
                  {present ? "In Akte" : "Hinzufügen"}
                </button>
              </li>
            );
          })}
          {!candidates.data?.items?.length && (
            <li className="documents-muted">Keine Dokumente gefunden.</li>
          )}
        </ul>
      )}
      {add.error && (
        <p className="documents-error" role="alert">
          {documentErrorMessage(add.error)}
        </p>
      )}
      {added.size > 0 && (
        <p className="documents-muted" role="status">
          {added.size} {added.size === 1 ? "Dokument hinzugefügt" : "Dokumente hinzugefügt"}.
        </p>
      )}
    </div>
  );
}
