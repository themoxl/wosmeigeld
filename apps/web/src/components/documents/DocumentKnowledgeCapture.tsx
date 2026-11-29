import { useId, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  captureKnowledgeDocument,
  knowledgeDocumentErrorMessage,
  KNOWLEDGE_TEXT_LIMIT,
  type KnowledgeDocumentCreate,
} from "../../lib/documentKnowledgeApi";
import { documentsQueryKey } from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentKnowledgeCapture.css";

interface DocumentKnowledgeCaptureProps {
  /** Nur eine manuelle Akte darf hier uebergeben werden. */
  collectionId?: string | null;
  collectionName?: string | null;
  onCreated?: (documentId: string) => void;
}

function validSourceUrl(value: string): boolean {
  if (!value.trim()) return true;
  if (value.trim().length > 2048 || /\s/.test(value.trim())) return false;
  try {
    const url = new URL(value.trim());
    return (
      ["http:", "https:"].includes(url.protocol) &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

/** Erst explizites Speichern erzeugt das DMS-Dokument. Kein Webseitenabruf. */
export function DocumentKnowledgeCapture({
  collectionId,
  collectionName,
  onCreated,
}: DocumentKnowledgeCaptureProps) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [source, setSource] = useState("");
  const [sourceDate, setSourceDate] = useState("");
  const [addToCollection, setAddToCollection] = useState(true);
  const [success, setSuccess] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: (payload: KnowledgeDocumentCreate) =>
      captureKnowledgeDocument(token, householdId, payload),
    onSuccess: (result) => {
      setOpen(false);
      setTitle("");
      setBody("");
      setSource("");
      setSourceDate("");
      setSuccess(
        result.reused ? "Vorhandenes Dokument wiederverwendet." : "Wissensquelle gespeichert.",
      );
      void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
      onCreated?.(result.document.id);
    },
  });

  if (!enabled || !canEdit) return null;

  const validUrl = validSourceUrl(source);
  const bodyLength = Array.from(body).length;
  const valid =
    Boolean(title.trim()) &&
    title.trim().length <= 200 &&
    Boolean(body.trim()) &&
    bodyLength <= KNOWLEDGE_TEXT_LIMIT &&
    validUrl;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || save.isPending) return;
    save.mutate({
      title: title.trim(),
      text: body,
      ...(source.trim() ? { source_url: source.trim() } : {}),
      ...(sourceDate ? { source_date: sourceDate } : {}),
      ...(collectionId && addToCollection ? { collection_id: collectionId } : {}),
    });
  }

  return (
    <div className={`document-knowledge${open ? " document-knowledge--open" : ""}`}>
      <button
        type="button"
        className="btn-secondary"
        aria-expanded={open}
        aria-controls={formId}
        onClick={() => {
          if (save.isPending) return;
          setSuccess(null);
          if (!open) save.reset();
          setOpen(!open);
        }}
      >
        + Wissensquelle
      </button>
      {success && <small role="status">{success}</small>}
      {open && (
        <form id={formId} className="document-knowledge-form" onSubmit={submit}>
          <div className="document-knowledge-fields">
            <label>
              Titel
              <input
                className="form-input"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="z. B. KfW – Förderübersicht"
                required
                disabled={save.isPending}
              />
            </label>
            <label>
              Quell-URL (optional)
              <input
                className="form-input"
                type="url"
                placeholder="https://…"
                value={source}
                onChange={(event) => setSource(event.target.value)}
                disabled={save.isPending}
              />
              {!validUrl && <small>HTTP(S)-Adresse ohne Zugangsdaten erforderlich.</small>}
            </label>
            <label>
              Quellenstand (optional)
              <input
                className="form-input"
                type="date"
                value={sourceDate}
                onChange={(event) => setSourceDate(event.target.value)}
                disabled={save.isPending}
              />
            </label>
          </div>
          <label>
            Text / Notiz
            <textarea
              className="form-input"
              rows={7}
              aria-label="Text / Notiz"
              aria-describedby={`${formId}-length`}
              value={body}
              required
              disabled={save.isPending}
              placeholder="Notiz schreiben oder den Text einer Webseite hier einfügen …"
              onChange={(event) => setBody(event.target.value)}
            />
            <small
              id={`${formId}-length`}
              className={bodyLength > KNOWLEDGE_TEXT_LIMIT ? "document-knowledge-limit" : undefined}
            >
              {bodyLength.toLocaleString("de-DE")} / {KNOWLEDGE_TEXT_LIMIT.toLocaleString("de-DE")}{" "}
              Zeichen
            </small>
          </label>
          <p className="document-knowledge-hint">
            Der Text wird als durchsuchbares PDF mit Erfassungsdatum gespeichert. Die URL ist nur
            eine Quellenangabe: Wosmeigeld ruft keine Webseite ab.
          </p>
          {collectionId && (
            <label className="document-knowledge-checkbox">
              <input
                type="checkbox"
                checked={addToCollection}
                disabled={save.isPending}
                onChange={(event) => setAddToCollection(event.target.checked)}
              />
              {collectionName
                ? `Zu „${collectionName}“ hinzufügen`
                : "Zur geöffneten Akte hinzufügen"}
            </label>
          )}
          {save.isError && <p role="alert">{knowledgeDocumentErrorMessage(save.error)}</p>}
          <div className="document-knowledge-actions">
            <button type="submit" className="btn-primary" disabled={!valid || save.isPending}>
              {save.isPending ? "Wird gespeichert …" : "Als Dokument speichern"}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={save.isPending}
              onClick={() => setOpen(false)}
            >
              Schließen
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
