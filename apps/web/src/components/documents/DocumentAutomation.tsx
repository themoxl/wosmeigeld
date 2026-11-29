import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  applyAutomationRule,
  automationError,
  automationQueryKey,
  createAutomationRule,
  deleteAutomationRule,
  listAutomationRules,
  previewAutomationRule,
  updateAutomationRule,
  type AutomationPreview,
  type AutomationRule,
  type AutomationRuleInput,
} from "../../lib/documentAutomationApi";
import {
  DOC_TYPE_LABEL,
  documentCollectionsQueryKey,
  documentDetailQueryKey,
  documentsQueryKey,
  getDocument,
  listDocumentCollections,
  type DocType,
  type DocumentCollection,
} from "../../lib/documentsApi";
import { NavIcon } from "../NavIcon";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentAutomation.css";

const EMPTY: AutomationRuleInput = {
  name: "",
  active: true,
  match_doc_type: null,
  match_tag: null,
  match_text: null,
  collection_id: null,
  add_tags: [],
};

function inputOf(rule: AutomationRule): AutomationRuleInput {
  return {
    name: rule.name,
    active: rule.active,
    match_doc_type: rule.match_doc_type,
    match_tag: rule.match_tag,
    match_text: rule.match_text,
    collection_id: rule.collection_id,
    add_tags: rule.add_tags,
  };
}

function description(rule: AutomationRule): string {
  const conditions = [
    rule.match_doc_type && DOC_TYPE_LABEL[rule.match_doc_type],
    rule.match_tag && `Tag ${rule.match_tag}`,
    rule.match_text && `Text „${rule.match_text}“`,
  ].filter(Boolean);
  const actions = [
    rule.collection_name && `Akte ${rule.collection_name}`,
    rule.add_tags.length > 0 && `Tags ${rule.add_tags.join(", ")}`,
  ].filter(Boolean);
  return `${conditions.join(" · ")} → ${actions.join(" · ")}`;
}

/** Regelverwaltung im DMS; am Dokument nur der explizite Einstieg zum Merken. */
export function DocumentAutomation({ documentId }: { documentId?: string } = {}) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const [editor, setEditor] = useState<"create" | AutomationRule | null>(null);
  const [deleteArmed, setDeleteArmed] = useState<string | null>(null);
  const [preview, setPreview] = useState<AutomationPreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const list = useQuery({
    queryKey: automationQueryKey(householdId),
    queryFn: () => listAutomationRules(token, householdId),
    enabled: enabled && !documentId,
    retry: false,
  });
  const collections = useQuery({
    queryKey: documentCollectionsQueryKey(householdId),
    queryFn: () => listDocumentCollections(token, householdId),
    enabled: enabled && canEdit && editor !== null,
    retry: false,
  });
  const sourceDocument = useQuery({
    queryKey: documentDetailQueryKey(householdId, documentId ?? ""),
    queryFn: () => getDocument(token, householdId, documentId!),
    enabled: enabled && Boolean(documentId && editor === "create"),
    retry: false,
  });
  const sourceCollections = useQuery({
    queryKey: documentCollectionsQueryKey(householdId, documentId),
    queryFn: () => listDocumentCollections(token, householdId, documentId),
    enabled: enabled && Boolean(documentId && editor === "create"),
    retry: false,
  });
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: automationQueryKey(householdId) });
    void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
  };
  const clearPreview = () => {
    setPreview(null);
    setSelected(new Set());
  };
  const save = useMutation({
    mutationFn: ({ rule, input }: { rule?: AutomationRule; input: AutomationRuleInput }) =>
      rule
        ? updateAutomationRule(token, householdId, rule, input)
        : createAutomationRule(token, householdId, input),
    onSuccess: () => {
      setEditor(null);
      setNotice("Ablageregel gespeichert. Neue passende Vorschläge erscheinen im Posteingang.");
      clearPreview();
      invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteAutomationRule(token, householdId, id),
    onSuccess: () => {
      setDeleteArmed(null);
      clearPreview();
      setNotice("Regel gelöscht. Dokumente und bisherige Zuordnungen bleiben bestehen.");
      invalidate();
    },
  });
  const loadPreview = useMutation({
    mutationFn: (id: string) => previewAutomationRule(token, householdId, id),
    onSuccess: (data) => {
      setPreview(data);
      setSelected(new Set());
      setNotice(null);
    },
  });
  const apply = useMutation({
    mutationFn: ({ data, ids }: { data: AutomationPreview; ids: Set<string> }) =>
      applyAutomationRule(token, householdId, data, ids),
    onSuccess: (result) => {
      clearPreview();
      setNotice(
        `${result.document_count} ${result.document_count === 1 ? "Dokument" : "Dokumente"} bearbeitet · ${result.collection_count} ${result.collection_count === 1 ? "Zuordnung" : "Zuordnungen"} · ${result.tags_count} ${result.tags_count === 1 ? "Tag" : "Tags"}.`,
      );
      invalidate();
    },
  });
  const pending = save.isPending || remove.isPending || loadPreview.isPending || apply.isPending;
  const error = save.error || remove.error || loadPreview.error || apply.error;
  const beginEditor = (next: "create" | AutomationRule) => {
    save.reset();
    setEditor(next);
    setDeleteArmed(null);
    setNotice(null);
    clearPreview();
  };
  if (!enabled || (documentId && !canEdit)) return null;

  // Die vorgeschlagene Vorlage wird nur angezeigt, niemals automatisch gespeichert.
  const fromCollection = sourceCollections.data?.find((collection) => collection.kind === "manual");
  const prefill: AutomationRuleInput = {
    ...EMPTY,
    ...(documentId && sourceDocument.data
      ? {
          name: fromCollection ? `Ablage ${fromCollection.name}`.slice(0, 120) : "",
          match_doc_type: sourceDocument.data.doc_type,
          match_tag: sourceDocument.data.tags[0] ?? null,
          collection_id: fromCollection?.id ?? null,
        }
      : {}),
  };
  const loadingForm =
    collections.isLoading ||
    (Boolean(documentId) && (sourceDocument.isLoading || sourceCollections.isLoading));

  return (
    <section
      className="document-automation"
      aria-label={documentId ? "Ablageregel merken" : "Ablageautomatisierung"}
    >
      <div className="document-automation-bar">
        {!documentId && (
          <strong>
            <NavIcon name="sparkles" className="documents-icon" /> Ablageregeln
          </strong>
        )}
        {canEdit && (
          <button
            className="btn-secondary"
            type="button"
            disabled={pending}
            onClick={() => beginEditor("create")}
          >
            {documentId ? "Regel merken" : "Neue Regel"}
          </button>
        )}
      </div>
      {!documentId && (
        <>
          <p className="documents-muted">
            Wiederkehrende Zuordnungen merken. Alle Bedingungen einer Regel müssen passen; die Akte
            und Tags werden vorgeschlagen, nicht ungefragt geändert.
          </p>
          {list.isLoading && (
            <p className="documents-muted" role="status">
              Regeln laden …
            </p>
          )}
          {list.isError && (
            <button type="button" className="btn-secondary" onClick={() => void list.refetch()}>
              Regeln erneut laden
            </button>
          )}
          {list.data?.length === 0 && (
            <p className="documents-muted">Noch keine gemerkten Regeln.</p>
          )}
          <ul className="document-automation-rules">
            {(list.data ?? []).map((rule) => (
              <li key={rule.id}>
                <div className="document-automation-rule-text">
                  <strong>{rule.name}</strong>
                  {!rule.active && <span className="documents-muted">Pausiert</span>}
                  <small>{description(rule)}</small>
                </div>
                <div className="document-automation-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!rule.active || pending}
                    onClick={() => {
                      setEditor(null);
                      setDeleteArmed(null);
                      clearPreview();
                      apply.reset();
                      loadPreview.mutate(rule.id);
                    }}
                  >
                    Vorschau
                  </button>
                  {canEdit && (
                    <>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={pending}
                        onClick={() => beginEditor(rule)}
                      >
                        Bearbeiten
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={pending}
                        onClick={() => {
                          save.reset();
                          save.mutate({ rule, input: { ...inputOf(rule), active: !rule.active } });
                        }}
                      >
                        {rule.active ? "Pausieren" : "Aktivieren"}
                      </button>
                      <button
                        type="button"
                        className="documents-delete"
                        disabled={pending}
                        onClick={() => setDeleteArmed(rule.id)}
                      >
                        Löschen
                      </button>
                    </>
                  )}
                </div>
                {deleteArmed === rule.id && (
                  <div className="document-automation-confirm">
                    <span>
                      Nur die Regel löschen? Bisherige Zuordnungen und Dokumente bleiben bestehen.
                    </span>
                    <button
                      type="button"
                      className="btn-danger"
                      disabled={pending}
                      onClick={() => remove.mutate(rule.id)}
                    >
                      Regel löschen
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setDeleteArmed(null)}
                    >
                      Abbrechen
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {editor &&
        canEdit &&
        (loadingForm ? (
          <p className="documents-muted" role="status">
            Vorlage laden …
          </p>
        ) : (
          <RuleEditor
            key={
              editor === "create"
                ? `create-${documentId ?? "overview"}`
                : `${editor.id}-${editor.updated_at}`
            }
            initial={editor === "create" ? prefill : inputOf(editor)}
            collections={(collections.data ?? []).filter((item) => item.kind === "manual")}
            pending={pending}
            onSave={(input) =>
              save.mutate({ rule: editor === "create" ? undefined : editor, input })
            }
            onCancel={() => setEditor(null)}
          />
        ))}
      {preview && (
        <div className="document-automation-preview">
          <div className="document-automation-bar">
            <strong>Vorschau: {preview.rule.name}</strong>
            <button
              type="button"
              className="btn-secondary"
              disabled={pending}
              onClick={() => {
                apply.reset();
                setSelected(new Set());
                loadPreview.mutate(preview.rule.id);
              }}
            >
              Neu prüfen
            </button>
            <button
              type="button"
              className="documents-link-button"
              onClick={clearPreview}
              disabled={pending}
            >
              Schließen
            </button>
          </div>
          <p className="documents-muted">
            Nur fertig gelesene Dokumente mit noch offenen Aktionen. Alle Änderungen benötigen deine
            Auswahl und Bestätigung. Maximal 50 pro Durchgang.
          </p>
          {preview.documents.length === 0 && <p>Keine offenen passenden Dokumente.</p>}
          {canEdit && preview.documents.some((item) => !item.tag_limit_reached) && (
            <button
              type="button"
              className="btn-secondary"
              disabled={pending}
              onClick={() =>
                setSelected(
                  new Set(
                    preview.documents
                      .filter((item) => !item.tag_limit_reached)
                      .map((item) => item.id),
                  ),
                )
              }
            >
              Alle auswählbaren markieren
            </button>
          )}
          <ul className="document-automation-matches">
            {preview.documents.map((item) => (
              <li key={item.id}>
                <label>
                  {canEdit && (
                    <input
                      type="checkbox"
                      checked={selected.has(item.id)}
                      disabled={pending || item.tag_limit_reached}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setSelected((previous) => {
                          const next = new Set(previous);
                          if (checked) next.add(item.id);
                          else next.delete(item.id);
                          return next;
                        });
                      }}
                    />
                  )}
                  <span>
                    <strong>{item.title}</strong>
                    <small>
                      {[
                        item.add_to_collection && `In Akte ${preview.rule.collection_name ?? ""}`,
                        item.add_tags.length > 0 && `+${item.add_tags.join(", ")}`,
                        item.tag_limit_reached && "Tag-Limit erreicht – zuerst Tags prüfen",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {preview.has_more && (
            <p className="documents-muted">
              Weitere Treffer bleiben für die nächste Vorschau erhalten.
            </p>
          )}
          {canEdit && (
            <button
              type="button"
              className="btn-primary"
              disabled={pending || selected.size === 0 || Boolean(loadPreview.error)}
              onClick={() => apply.mutate({ data: preview, ids: new Set(selected) })}
            >
              {selected.size} {selected.size === 1 ? "Änderung" : "Änderungen"} bestätigen
            </button>
          )}
        </div>
      )}
      {notice && (
        <p role="status" className="documents-muted">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="documents-error">
          {automationError(error)}
        </p>
      )}
    </section>
  );
}

function RuleEditor({
  initial,
  collections,
  pending,
  onSave,
  onCancel,
}: {
  initial: AutomationRuleInput;
  collections: DocumentCollection[];
  pending: boolean;
  onSave: (input: AutomationRuleInput) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [tagInput, setTagInput] = useState(initial.add_tags.join(", "));
  const tags = tagInput
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  const valid = Boolean(
    draft.name.trim() &&
    (draft.match_doc_type || draft.match_tag?.trim() || draft.match_text?.trim()) &&
    (draft.collection_id || tags.length) &&
    tags.length <= 20 &&
    tags.every((tag) => tag.length <= 48),
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid || pending) return;
    onSave({
      ...draft,
      name: draft.name.trim(),
      match_tag: draft.match_tag?.trim() || null,
      match_text: draft.match_text?.trim() || null,
      add_tags: tags,
    });
  };
  return (
    <form
      className="document-automation-form"
      onSubmit={submit}
      aria-label="Ablageregel bearbeiten"
    >
      <label className="documents-field-input">
        Regelname
        <input
          className="form-input"
          value={draft.name}
          maxLength={120}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          required
        />
      </label>
      <p className="documents-muted">Wenn alle angegebenen Bedingungen erfüllt sind:</p>
      <div className="document-automation-fields">
        <label className="documents-field-input">
          Dokumenttyp
          <select
            className="form-input"
            value={draft.match_doc_type ?? ""}
            onChange={(e) =>
              setDraft({
                ...draft,
                match_doc_type: e.target.value ? (e.target.value as DocType) : null,
              })
            }
          >
            <option value="">Beliebig</option>
            {Object.entries(DOC_TYPE_LABEL).map(([type, label]) => (
              <option key={type} value={type}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="documents-field-input">
          Vorhandener Tag
          <input
            className="form-input"
            value={draft.match_tag ?? ""}
            maxLength={48}
            onChange={(e) => setDraft({ ...draft, match_tag: e.target.value })}
          />
        </label>
        <label className="documents-field-input">
          Text enthält
          <input
            className="form-input"
            placeholder="z. B. Anbietername oder Rechnungsabteilung"
            maxLength={160}
            value={draft.match_text ?? ""}
            onChange={(e) => setDraft({ ...draft, match_text: e.target.value })}
          />
        </label>
      </div>
      <p className="documents-muted">
        Text wird wörtlich und ohne Beachtung der Groß-/Kleinschreibung im Titel, Dateinamen und
        OCR-Text gesucht. Mindestens eine Bedingung angeben.
      </p>
      <div className="document-automation-fields">
        <label className="documents-field-input">
          In manuelle Akte
          <select
            className="form-input"
            value={draft.collection_id ?? ""}
            onChange={(e) => setDraft({ ...draft, collection_id: e.target.value || null })}
          >
            <option value="">Keine Zuordnung</option>
            {collections.map((collection) => (
              <option key={collection.id} value={collection.id}>
                {collection.name}
              </option>
            ))}
          </select>
        </label>
        <label className="documents-field-input">
          Tags hinzufügen (mit Komma getrennt)
          <input
            className="form-input"
            value={tagInput}
            onChange={(e) => setTagInput(e.target.value)}
          />
        </label>
      </div>
      <label>
        <input
          type="checkbox"
          checked={draft.active}
          onChange={(e) => setDraft({ ...draft, active: e.target.checked })}
        />{" "}
        Regel aktiv
      </label>
      <div className="document-automation-actions">
        <button type="submit" className="btn-primary" disabled={!valid || pending}>
          Regel speichern
        </button>
        <button type="button" className="btn-secondary" disabled={pending} onClick={onCancel}>
          Abbrechen
        </button>
      </div>
    </form>
  );
}
