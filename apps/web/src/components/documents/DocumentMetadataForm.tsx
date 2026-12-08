import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { useFormatDate } from "../../hooks/useProfile";
import {
  DOCUMENT_TAG_LENGTH,
  DOCUMENT_TAG_LIMIT,
  DOC_TYPES,
  DOC_TYPE_LABEL,
  documentErrorMessage,
  suggestDocumentMetadata,
  type DocType,
  type DocumentMetadataSuggestion,
  type HouseholdDocumentDetail,
  type HouseholdDocumentUpdate,
} from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentAi.css";

type MetadataField = keyof DocumentMetadataSuggestion;

function mergeTags(existing: string[], added: string[]): string[] {
  const tags = [...existing];
  const keys = new Set(tags.map((tag) => tag.toLowerCase()));
  for (const value of added) {
    const tag = value.normalize().trim().replace(/\s+/gu, " ");
    const key = tag.toLowerCase();
    if (tag && !keys.has(key)) {
      keys.add(key);
      tags.push(tag);
    }
  }
  return tags;
}

export function DocumentMetadataForm({
  doc,
  initialSuggestion = false,
  pending,
  error,
  onSave,
  onCancel,
}: {
  doc: HouseholdDocumentDetail;
  initialSuggestion?: boolean;
  pending: boolean;
  error: string | null;
  onSave: (input: HouseholdDocumentUpdate) => void;
  onCancel: () => void;
}) {
  const { token, householdId } = useDocumentsContext();
  const { formatDate } = useFormatDate();
  const [original] = useState(doc);
  const [title, setTitle] = useState(original.title);
  const [docType, setDocType] = useState<DocType | "">(original.doc_type ?? "");
  const [documentDate, setDocumentDate] = useState(original.document_date ?? "");
  const [notes, setNotes] = useState(original.notes ?? "");
  const [tags, setTags] = useState(original.tags ?? []);
  const [tagDraft, setTagDraft] = useState("");
  const [validation, setValidation] = useState<string | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<MetadataField>>(new Set());
  const [hasAppliedSuggestion, setHasAppliedSuggestion] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const initialRequestStarted = useRef(false);
  const tagInputId = useId();
  const titleHintId = useId();
  // Der gespeicherte Titel stammt von der KI und steht noch unverändert im Feld.
  const modelTitle = original.title_source === "model" && title === original.title;

  useLayoutEffect(() => {
    const form = formRef.current;
    if (!form) return;
    form.focus({ preventScroll: true });
    if (!form.closest('[aria-modal="true"]')) return;
    if (getComputedStyle(form).getPropertyValue("--documents-detail-layout").trim() !== "stacked") {
      return;
    }
    const body = form.closest<HTMLElement>(".detail-panel__body");
    const section = form.closest("section");
    if (!body || !section) return;
    const padding = Number.parseFloat(getComputedStyle(body).paddingTop) || 0;
    body.scrollTop +=
      section.getBoundingClientRect().top - body.getBoundingClientRect().top - padding;
  }, []);

  const request = useMutation({
    mutationFn: () => suggestDocumentMetadata(token, householdId, doc.id),
  });
  const requestSuggestion = request.mutate;
  useEffect(() => {
    if (!initialSuggestion || doc.status !== "ready" || initialRequestStarted.current) return;
    initialRequestStarted.current = true;
    requestSuggestion();
  }, [doc.status, initialSuggestion, requestSuggestion]);
  const suggestion = request.data;
  const mergedSuggestionTags = mergeTags(tags, suggestion?.tags ?? []).slice(0, DOCUMENT_TAG_LIMIT);
  const suggestedTags = mergedSuggestionTags.slice(tags.length);
  const proposals: { key: MetadataField; label: string; value: string | null }[] = suggestion
    ? [
        {
          key: "title",
          label: "Titel",
          value: suggestion.title !== title.trim() ? suggestion.title : null,
        },
        {
          key: "doc_type",
          label: "Typ",
          value:
            suggestion.doc_type && suggestion.doc_type !== docType
              ? DOC_TYPE_LABEL[suggestion.doc_type]
              : null,
        },
        {
          key: "document_date",
          label: "Datum",
          value:
            suggestion.document_date && suggestion.document_date !== documentDate
              ? formatDate(suggestion.document_date)
              : null,
        },
        {
          key: "tags",
          label: "Tags",
          value: suggestedTags.length > 0 ? suggestedTags.join(", ") : null,
        },
      ]
    : [];
  const choices = proposals.filter(({ value }) => value);

  const tagsWithDraft = () => {
    const next = mergeTags(tags, [tagDraft]);
    if (next.some((tag) => Array.from(tag).length > DOCUMENT_TAG_LENGTH)) {
      setValidation(`Ein Tag darf höchstens ${DOCUMENT_TAG_LENGTH} Zeichen haben.`);
      return null;
    }
    if (next.length > DOCUMENT_TAG_LIMIT) {
      setValidation(`Pro Dokument sind höchstens ${DOCUMENT_TAG_LIMIT} Tags möglich.`);
      return null;
    }
    return next;
  };

  const addTag = () => {
    const next = tagsWithDraft();
    if (next === null) return;
    setTags(next);
    setTagDraft("");
    setValidation(null);
  };

  const applySuggestion = () => {
    if (!suggestion) return;
    const chosen = new Set(choices.filter(({ key }) => !excluded.has(key)).map(({ key }) => key));
    if (chosen.has("title") && suggestion.title) setTitle(suggestion.title);
    if (chosen.has("doc_type") && suggestion.doc_type) setDocType(suggestion.doc_type);
    if (chosen.has("document_date") && suggestion.document_date)
      setDocumentDate(suggestion.document_date);
    if (chosen.has("tags")) setTags(mergedSuggestionTags);
    setValidation(null);
    setHasAppliedSuggestion(true);
    request.reset();
    titleRef.current?.focus();
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    if (!title.trim()) {
      setValidation("Der Titel darf nicht leer sein.");
      return;
    }
    const nextTags = tagsWithDraft();
    if (nextTags === null) return;
    // Neu erkannte Metadaten können parallel eintreffen. Nur bearbeitete
    // Felder senden, damit der Entwurf diese Änderungen stehen lässt.
    const savedTags = original.tags ?? [];
    const input: HouseholdDocumentUpdate = {};
    if (title.trim() !== original.title) input.title = title.trim();
    if (docType && docType !== original.doc_type) input.doc_type = docType;
    if ((documentDate || null) !== original.document_date)
      input.document_date = documentDate || null;
    if ((notes.trim() || null) !== original.notes) input.notes = notes.trim() || null;
    if (
      nextTags.length !== savedTags.length ||
      nextTags.some((tag, index) => tag !== savedTags[index])
    ) {
      input.tags = nextTags;
    }
    setValidation(null);
    if (Object.keys(input).length === 0) {
      onCancel();
      return;
    }
    onSave(input);
  };

  return (
    <form ref={formRef} tabIndex={-1} onSubmit={submit} aria-label="Metadaten bearbeiten">
      <fieldset className="documents-fields-form documents-metadata-form" disabled={pending}>
        {/* Ein offener Gesundheitsbeleg-Vorschlag bleibt gesperrt, bis der Mensch entschieden hat. */}
        {doc.status === "ready" && !doc.health_suggested && (
          <div className="documents-metadata-ai">
            {choices.length > 0 && suggestion ? (
              <fieldset className="documents-metadata-suggestion">
                <legend>KI-Vorschlag</legend>
                {choices.map(({ key, label, value }) => (
                  <label key={key} className="documents-metadata-choice">
                    <input
                      type="checkbox"
                      checked={!excluded.has(key)}
                      onChange={(event) => {
                        const next = new Set(excluded);
                        if (event.target.checked) next.delete(key);
                        else next.add(key);
                        setExcluded(next);
                      }}
                    />
                    <span>
                      <strong>{label}</strong> {value}
                    </span>
                  </label>
                ))}
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={applySuggestion}
                  disabled={choices.every(({ key }) => excluded.has(key))}
                >
                  In Formular übernehmen
                </button>
              </fieldset>
            ) : (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setHasAppliedSuggestion(false);
                  setExcluded(new Set());
                  request.mutate();
                }}
                disabled={request.isPending}
              >
                KI-Vorschlag
              </button>
            )}
            {request.isPending && (
              <p role="status" className="documents-muted">
                KI liest Metadaten …
              </p>
            )}
            {request.error && (
              <p role="alert" className="documents-error">
                {documentErrorMessage(request.error)}
              </p>
            )}
            {hasAppliedSuggestion && (
              <p role="status" className="documents-muted">
                Vorschlag im Entwurf.
              </p>
            )}
            {suggestion && choices.length === 0 && (
              <p role="status" className="documents-muted">
                Keine neuen Metadaten gefunden.
              </p>
            )}
          </div>
        )}
        <label className="documents-field-input">
          <span>Titel</span>
          <input
            ref={titleRef}
            className="form-input"
            value={title}
            maxLength={200}
            onChange={(event) => setTitle(event.target.value)}
            aria-describedby={modelTitle ? titleHintId : undefined}
            required
          />
        </label>
        {modelTitle && (
          <p id={titleHintId} className="documents-muted documents-title-source-hint">
            Titel von der KI vorgeschlagen – du kannst ihn ändern.
          </p>
        )}
        <label className="documents-field-input">
          <span>Typ</span>
          <select
            className="form-input"
            value={docType}
            onChange={(event) => setDocType(event.target.value as DocType | "")}
          >
            {!original.doc_type && <option value="">noch offen</option>}
            {DOC_TYPES.map((type) => (
              <option key={type} value={type}>
                {DOC_TYPE_LABEL[type]}
              </option>
            ))}
          </select>
        </label>
        <label className="documents-field-input">
          <span>Datum des Dokuments</span>
          <input
            className="form-input"
            type="date"
            value={documentDate}
            onChange={(event) => setDocumentDate(event.target.value)}
          />
        </label>
        <div className="documents-field-input">
          <label htmlFor={tagInputId}>Tags</label>
          <div className="documents-tag-entry">
            <input
              id={tagInputId}
              className="form-input"
              value={tagDraft}
              onChange={(event) => setTagDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  addTag();
                }
              }}
            />
            <button
              type="button"
              className="btn-secondary"
              onClick={addTag}
              disabled={!tagDraft.trim()}
            >
              Hinzufügen
            </button>
          </div>
          {tags.length > 0 && (
            <ul className="documents-tags" aria-label="Tags im Entwurf">
              {tags.map((tag) => (
                <li key={tag} className="documents-tag documents-tag--editable">
                  <span>{tag}</span>
                  <button
                    type="button"
                    aria-label={`Tag „${tag}“ entfernen`}
                    onClick={() => {
                      setTags(tags.filter((current) => current !== tag));
                      setValidation(null);
                    }}
                  >
                    <span aria-hidden="true">×</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <label className="documents-field-input">
          <span>Notiz</span>
          <textarea
            className="form-input"
            rows={3}
            maxLength={4000}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
          />
        </label>
        {(validation || error) && (
          <p className="documents-error" role="alert">
            {validation ?? error}
          </p>
        )}
        <div className="documents-actions">
          <button type="submit" className="btn-primary">
            {pending ? "Wird gespeichert …" : "Speichern"}
          </button>
          <button type="button" className="btn-secondary" onClick={onCancel}>
            Abbrechen
          </button>
        </div>
      </fieldset>
    </form>
  );
}
