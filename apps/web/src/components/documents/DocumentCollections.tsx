import { useEffect, useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { NavIcon } from "../NavIcon";
import { useStoredState } from "../../hooks/useStoredState";
import {
  collectionDepth,
  collectionPathLabel,
  descendantIds,
  parentOptions,
} from "../../lib/collectionTree";
import {
  COLLECTION_MAX_DEPTH,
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
import { listReimbursementPeople } from "../../lib/reimbursementsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import { CollectionTheaButton } from "./CollectionTheaButton";
import { CollectionTree } from "./CollectionTree";
import "./documentCollections.css";

type Editor =
  | { mode: "create"; prefill: string; parentId: string | null }
  | { mode: "edit"; collection: DocumentCollection };

const ALL_ITEM = "__alle__";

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
  /** Unterakten in die Liste einbeziehen (Standard). */
  includeSubfolders: boolean;
  onIncludeSubfoldersChange: (include: boolean) => void;
}

/** Akten sind virtuelle Verzeichnisse und bilden einen Baum. Die Datei selbst
 *  bleibt in der DMS-Ablage; eine Akte kann in mehreren Akten liegen. */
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
  includeSubfolders,
  onIncludeSubfoldersChange,
}: DocumentCollectionsProps) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [seenPrefill, setSeenPrefill] = useState<string | null>(null);
  const [pickerId, setPickerId] = useState<string | null>(null);
  const [deleteArmedId, setDeleteArmedId] = useState<string | null>(null);
  const [treeOpen, setTreeOpen] = useStoredState("dokumente.aktenbaum.offen", true);
  const [treeFilter, setTreeFilter] = useState("");
  const selected = collections.find((collection) => collection.id === selectedId);
  const treeId = useId();

  if (enabled && newCollectionName !== seenPrefill) {
    setSeenPrefill(newCollectionName);
    if (canEdit && newCollectionName !== null)
      setEditor({ mode: "create", prefill: newCollectionName.slice(0, 120), parentId: null });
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
      const { kind: _kind, health_person_id: _person, ...input } = command.input;
      return updateDocumentCollection(token, householdId, command.editor.collection.id, input);
    },
    onSuccess: (collection, command) => {
      // Die gespeicherte Akte direkt im Baum anbieten, bevor der Refetch endet.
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
    mutationFn: ({ collectionId, recursive }: { collectionId: string; recursive: boolean }) =>
      deleteDocumentCollection(token, householdId, collectionId, { recursive }),
    onSuccess: (_result, { collectionId, recursive }) => {
      queryClient.setQueryData<DocumentCollection[]>(
        documentCollectionsQueryKey(householdId),
        (old) => {
          const gone = recursive ? descendantIds(old ?? [], collectionId) : new Set([collectionId]);
          // Ohne Unterakten haengt der Server die Unterakten eine Ebene hoeher;
          // die Pfade kommen mit dem Neuladen.
          const grandparent = old?.find((item) => item.id === collectionId)?.parent_id ?? null;
          return (
            old
              ?.filter((item) => !gone.has(item.id))
              .map((item) =>
                item.parent_id && gone.has(item.parent_id)
                  ? { ...item, parent_id: recursive ? null : grandparent }
                  : item,
              ) ?? []
          );
        },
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
  const ancestors = selected?.path ?? [];
  const childCount = selected?.child_count ?? 0;
  const canNest = selected?.kind === "manual" && collectionDepth(selected) < COLLECTION_MAX_DEPTH;

  return (
    <section className="documents-collections" aria-label="Dokumentenakten">
      <div className="documents-collections-bar">
        <button
          type="button"
          className="btn-secondary documents-collection-tree-toggle"
          aria-expanded={treeOpen}
          aria-controls={treeId}
          onClick={() => setTreeOpen(!treeOpen)}
        >
          <NavIcon name="folder" className="documents-icon" /> Akten
          {collections.length > 0 && (
            <span className="documents-view-count" aria-hidden="true">
              {collections.length}
            </span>
          )}
        </button>
        <nav className="documents-collection-breadcrumb" aria-label="Aktenpfad">
          <button
            type="button"
            className="documents-link-button"
            aria-current={selectedId ? undefined : "page"}
            disabled={busy}
            onClick={() => switchCollection(null)}
          >
            Alle Dokumente
          </button>
          {selectedId && !selected && !loading && (
            <>
              <span aria-hidden="true">›</span>
              <span className="documents-muted">Akte nicht verfügbar</span>
            </>
          )}
          {ancestors.map((item) => (
            <span key={item.id} className="documents-collection-crumb">
              <span aria-hidden="true">›</span>
              <button
                type="button"
                className="documents-link-button"
                disabled={busy}
                onClick={() => switchCollection(item.id)}
              >
                {item.name}
              </button>
            </span>
          ))}
          {selected && (
            <span className="documents-collection-crumb">
              <span aria-hidden="true">›</span>
              <strong aria-current="page">{selected.name}</strong>
              {selected.health_person_id && (
                <span className="documents-collection-marker" title="Private Akte">
                  <NavIcon name="lock" className="documents-icon" /> privat ·{" "}
                  {selected.health_person_name ?? "Person"}
                </span>
              )}
              {selected.origin === "ai" && (
                <span
                  className="documents-collection-marker documents-collection-marker--ai"
                  title="Von der KI angelegt"
                >
                  KI
                </span>
              )}
              {selected.reimbursement_source && (
                <span className="documents-collection-marker" title="Quelle für Erstattungen">
                  Erstattungen
                </span>
              )}
            </span>
          )}
        </nav>
        {canEdit && (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy || error}
            onClick={() => openEditor({ mode: "create", prefill: "", parentId: null })}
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
            {canEdit && canNest && (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => openEditor({ mode: "create", prefill: "", parentId: selected.id })}
              >
                + Unterakte
              </button>
            )}
            <CollectionTheaButton
              collectionId={selected.id}
              collectionName={collectionPathLabel(selected)}
            />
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
      {treeOpen && (
        <div id={treeId} className="documents-collection-tree-panel">
          {collections.length > 8 && (
            <label className="documents-collection-tree-filter">
              <span className="documents-visually-hidden">Akten filtern</span>
              <input
                className="form-input"
                type="search"
                value={treeFilter}
                maxLength={120}
                placeholder="Akte suchen …"
                onChange={(event) => setTreeFilter(event.target.value)}
              />
            </label>
          )}
          {loading ? (
            <p className="documents-muted" role="status">
              Akten werden geladen …
            </p>
          ) : (
            <CollectionTree
              mode="navigate"
              label="Akten"
              collections={collections}
              filter={treeFilter}
              selectedId={selectedId ?? ALL_ITEM}
              extraItems={[{ id: ALL_ITEM, label: "Alle Dokumente" }]}
              emptyText="Noch keine Akten."
              onSelect={(id) => switchCollection(id === ALL_ITEM ? null : id)}
            />
          )}
        </div>
      )}
      {selected && selected.kind === "manual" && childCount > 0 && (
        <label className="documents-collection-subfolders">
          <input
            type="checkbox"
            checked={includeSubfolders}
            onChange={(event) => onIncludeSubfoldersChange(event.target.checked)}
          />{" "}
          Unterakten einbeziehen ({childCount})
        </label>
      )}
      {selected && (selected.description || selected.kind === "smart") && (
        <p className="documents-collection-description documents-muted">
          {selected.kind === "smart" && (
            <>
              <strong>Intelligente Akte:</strong>{" "}
              {[
                selected.tag && `Tag ${selected.tag}`,
                selected.doc_type && DOC_TYPE_LABEL[selected.doc_type],
                selected.query && `Text „${selected.query}“`,
                selected.payer_name && `Kostenträger ${selected.payer_name}`,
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
          <span>
            „{selected.name}“ löschen? Die Originaldokumente bleiben erhalten.
            {childCount > 0 &&
              ` Die Akte hat ${childCount} ${childCount === 1 ? "Unterakte" : "Unterakten"}; „Nur diese Akte löschen“ hängt sie eine Ebene höher.`}
            {selected.reimbursement_source &&
              " Sie ist eine Quelle für Erstattungen; vorhandene Belege bleiben dort."}
          </span>
          {childCount > 0 ? (
            <>
              <button
                type="button"
                className="btn-danger"
                disabled={remove.isPending}
                onClick={() => remove.mutate({ collectionId: selected.id, recursive: true })}
              >
                Mit Unterakten löschen
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={remove.isPending}
                onClick={() => remove.mutate({ collectionId: selected.id, recursive: false })}
              >
                Nur diese Akte löschen
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn-danger"
              disabled={remove.isPending}
              onClick={() => remove.mutate({ collectionId: selected.id, recursive: false })}
            >
              Akte endgültig löschen
            </button>
          )}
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
              ? `new:${visibleEditor.prefill}:${visibleEditor.parentId ?? ""}`
              : visibleEditor.collection.id
          }
          editor={visibleEditor}
          collections={collections}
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
  collections,
  saving,
  error,
  onSave,
  onCancel,
}: {
  editor: Editor;
  collections: DocumentCollection[];
  saving: boolean;
  error: string | null;
  onSave: (input: DocumentCollectionCreate) => void;
  onCancel: () => void;
}) {
  const { token, householdId, enabled } = useDocumentsContext();
  const existing = editor.mode === "edit" ? editor.collection : undefined;
  const [name, setName] = useState(
    existing?.name ?? (editor.mode === "create" ? editor.prefill : ""),
  );
  const [description, setDescription] = useState(existing?.description ?? "");
  const [kind, setKind] = useState<DocumentCollectionKind>(existing?.kind ?? "manual");
  const [tag, setTag] = useState(existing?.tag ?? "");
  const [docType, setDocType] = useState<DocType | "">(existing?.doc_type ?? "");
  const [query, setQuery] = useState(existing?.query ?? "");
  const [payer, setPayer] = useState(existing?.payer_name ?? "");
  const [parentId, setParentId] = useState<string>(
    existing?.parent_id ?? (editor.mode === "create" ? (editor.parentId ?? "") : ""),
  );
  const [personId, setPersonId] = useState<string>("");
  const [source, setSource] = useState(existing?.reimbursement_source ?? false);
  const parent = collections.find((item) => item.id === parentId);
  // Unterakten erben die Person einer privaten Elternakte.
  const inheritedPerson = parent?.health_person_id ?? null;
  const effectivePerson = existing
    ? (existing.health_person_id ?? null)
    : (inheritedPerson ?? (personId || null));
  const peopleQuery = useQuery({
    queryKey: ["reimbursement-people", householdId],
    queryFn: () => listReimbursementPeople(token, householdId),
    enabled: enabled && !existing,
    staleTime: 60_000,
    retry: false,
  });
  const people = (peopleQuery.data ?? []).filter(
    (person) => person.is_active && person.can_manage !== false,
  );
  const parents = parentOptions(collections, existing, effectivePerson);
  const valid = Boolean(
    name.trim() &&
    (kind === "manual" || tag.trim() || docType || query.trim() || payer.trim()) &&
    (!payer.trim() || effectivePerson),
  );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!valid || saving) return;
    const smart = kind === "smart";
    const fields: DocumentCollectionUpdate = {
      description: description.trim() || null,
      tag: smart ? tag.trim() || null : null,
      doc_type: smart ? docType || null : null,
      query: smart ? query.trim() || null : null,
      payer_name: smart && effectivePerson ? payer.trim() || null : null,
      parent_id: parentId || null,
      reimbursement_source: !smart && source,
    };
    const input: DocumentCollectionCreate = { ...fields, name: name.trim(), kind };
    if (!existing && !inheritedPerson && personId) input.health_person_id = personId;
    onSave(input);
  };
  return (
    <form
      className="documents-collection-form"
      onSubmit={submit}
      aria-label={existing ? "Akte bearbeiten" : "Neue Akte anlegen"}
    >
      <strong>{existing ? "Akte bearbeiten" : parent ? "Neue Unterakte" : "Neue Akte"}</strong>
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
        <label>
          <span>Übergeordnete Akte</span>
          <select
            className="form-input"
            value={parentId}
            onChange={(event) => setParentId(event.target.value)}
          >
            <option value="">Oberste Ebene</option>
            {parentId && !parents.some((node) => node.collection.id === parentId) && parent && (
              <option value={parent.id}>{collectionPathLabel(parent)}</option>
            )}
            {parents.map(({ collection }) => (
              <option key={collection.id} value={collection.id}>
                {collectionPathLabel(collection)}
                {collection.health_person_id
                  ? ` (privat · ${collection.health_person_name ?? "Person"})`
                  : ""}
              </option>
            ))}
          </select>
        </label>
        {!existing && (
          <label>
            <span>Sichtbarkeit</span>
            <select
              className="form-input"
              value={inheritedPerson ?? personId}
              disabled={Boolean(inheritedPerson)}
              onChange={(event) => setPersonId(event.target.value)}
            >
              <option value="">Für alle im Haushalt</option>
              {inheritedPerson && !people.some((person) => person.id === inheritedPerson) && (
                <option value={inheritedPerson}>
                  Privat für {parent?.health_person_name ?? "Person"}
                </option>
              )}
              {people.map((person) => (
                <option key={person.id} value={person.id}>
                  Privat für {person.display_name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {!existing && effectivePerson && (
        <p className="documents-muted">
          Private Akten sieht nur, wer die Gesundheitsfreigabe für diese Person hat. Sie nehmen nur
          Belege dieser Person auf
          {inheritedPerson ? "; die Sichtbarkeit kommt von der übergeordneten Akte" : ""}.
        </p>
      )}
      {existing?.health_person_id && (
        <p className="documents-muted">
          Privat für {existing.health_person_name ?? "eine Person"}. Die Sichtbarkeit lässt sich
          nachträglich nicht ändern.
        </p>
      )}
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
                placeholder="z. B. Versicherung"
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
            {effectivePerson && (
              <label>
                <span>Kostenträger</span>
                <input
                  className="form-input"
                  maxLength={160}
                  value={payer}
                  onChange={(event) => setPayer(event.target.value)}
                  placeholder="z. B. Musterkasse"
                />
              </label>
            )}
          </div>
        </>
      ) : (
        <>
          <p className="documents-muted">
            Füge vorhandene Dokumente hinzu oder lade neue in die Akte hoch. Sie können weiterhin in
            anderen Akten liegen.
          </p>
          <label className="documents-collection-source">
            <input
              type="checkbox"
              checked={source}
              onChange={(event) => setSource(event.target.checked)}
            />{" "}
            Quelle für Erstattungen: Belege in dieser Akte und ihren Unterakten erscheinen
            automatisch in Erstattungen.
          </label>
        </>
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
  // Private Akten nehmen nur Belege ihrer Person auf.
  const items = (candidates.data?.items ?? []).filter(
    (item) => !collection.health_person_id || item.health_person_id === collection.health_person_id,
  );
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
          {items.map((item) => {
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
          {!items.length && <li className="documents-muted">Keine Dokumente gefunden.</li>}
        </ul>
      )}
      {collection.health_person_id && (
        <p className="documents-muted">
          Nur Belege von {collection.health_person_name ?? "dieser Person"}; andere Dokumente
          ordnest du über die Dokumentseite einer Person zu.
        </p>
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
