import { useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { DOCUMENT_ACCEPT } from "../../lib/documentsApi";
import { AssistantDraftAttachments } from "./AssistantAttachments";
import type { AssistantAttachmentsModel } from "./useAssistantAttachments";

// Fragevorschlaege im leeren Chat: Finanzen, die Lesewerkzeuge von Thea
// (Fristen, Erstattungen/Bescheide, Review-Inbox) und die Bedienungshilfe
// (docs/THEA.md, Abschnitte 3 und 4.9).
const QUESTION_STARTERS = [
  ["Ausgaben", "Wofür habe ich diesen Monat am meisten ausgegeben?"],
  ["Budgets", "Wie stehe ich diesen Monat bei meinen Budgets?"],
  ["Verträge", "Welche regelmäßigen Zahlungen stehen als Nächstes an?"],
  ["Fristen", "Welche Fristen stehen an?"],
  ["Bescheid", "Erklär mir den letzten Bescheid."],
  ["Review-Inbox", "Was liegt in der Review-Inbox?"],
  ["Hilfe", "Wie importiere ich meine Kontoauszüge, und welche Formate gehen?"],
] as const;

interface AssistantComposerProps {
  /** Ein Auftrag dieses Chats laeuft oder wartet - dann heisst der Knopf "Einreihen". */
  busy: boolean;
  /**
   * Sendet den Text samt angehaengten Dokumenten; wirft mit Klartext, wenn es
   * nicht klappt (Entwurf und Anhaenge bleiben dann stehen).
   */
  onSend: (text: string, documentIds: string[]) => Promise<void>;
  /** Bricht den laufenden Auftrag ab; fehlt, wenn nichts laeuft. */
  onCancel?: () => void;
  cancelPending?: boolean;
  disabled?: boolean;
  showStarters?: boolean;
  suggestedQuestion?: string | null;
  onConsumeSuggestion?: () => void;
  /** Anhaenge (useAssistantAttachments); fehlt = keine Bueroklammer. */
  attachments?: AssistantAttachmentsModel;
}

const NO_DOCUMENTS: string[] = [];

/** Bueroklammer (Anhang) als schlichtes Strichsymbol. */
function PaperclipIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
      <path
        d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Eingabe von Thea: Enter sendet, Shift+Enter bricht um. Laeuft schon
 * etwas, wird die Frage eingereiht statt verworfen. Die Bueroklammer (nur fuer
 * Owner und Editor) haengt Dateien an: sie gehen sofort ueber den normalen
 * Dokument-Upload in den Eingang des Haushalts-DMS, die Frage traegt nur die
 * Dokument-IDs (docs/THEA.md 4.10). Dateien lassen sich auch auf das Feld ziehen.
 */
export function AssistantComposer({
  busy,
  onSend,
  onCancel,
  cancelPending = false,
  disabled = false,
  showStarters = false,
  suggestedQuestion,
  onConsumeSuggestion,
  attachments,
}: AssistantComposerProps) {
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const effectiveDraft = draft || suggestedQuestion || "";
  const documentIds = attachments?.documentIds ?? NO_DOCUMENTS;
  const draftAttachments = attachments?.items ?? [];
  const uploading = attachments?.uploading ?? false;
  const canAttach = attachments?.canAttach ?? false;
  const attachAllowed = canAttach && !disabled;
  const canSubmit =
    !disabled &&
    !sending &&
    !uploading &&
    (Boolean(effectiveDraft.trim()) || documentIds.length > 0);

  const editDraft = (value: string) => {
    if (!draft && suggestedQuestion) onConsumeSuggestion?.();
    setDraft(value);
  };

  const attachFiles = (files: File[]) => {
    if (!attachments || !attachAllowed || files.length === 0) return;
    setNotice(attachments.add(files));
  };

  const submit = async () => {
    const text = effectiveDraft.trim();
    if (!canSubmit) return;
    // Beim Fehler muss der Entwurf auch nach dem Entkoppeln des Vorschlags erhalten bleiben.
    if (text) editDraft(text);
    setSending(true);
    setError(null);
    try {
      await onSend(text, documentIds);
      setDraft("");
      setNotice(null);
      attachments?.clear();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  };

  const dropHandlers = attachAllowed
    ? {
        onDragOver: (event: ReactDragEvent<HTMLDivElement>) => {
          if (!Array.from(event.dataTransfer.types).includes("Files")) return;
          event.preventDefault();
          setDragging(true);
        },
        onDragLeave: (event: ReactDragEvent<HTMLDivElement>) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragging(false);
          }
        },
        onDrop: (event: ReactDragEvent<HTMLDivElement>) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          setDragging(false);
          attachFiles(Array.from(event.dataTransfer.files));
        },
      }
    : {};

  return (
    <div
      className={`assistant-composer${dragging ? " assistant-composer--dragging" : ""}`}
      {...dropHandlers}
    >
      {draft && suggestedQuestion && (
        <div className="assistant-composer__suggestion">
          <span>Neue Frage aus dem Arbeitsbereich</span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setDraft(suggestedQuestion);
              onConsumeSuggestion?.();
              input.current?.focus();
            }}
          >
            Entwurf ersetzen
          </button>
          <button type="button" className="btn-secondary" onClick={onConsumeSuggestion}>
            Verwerfen
          </button>
        </div>
      )}
      {showStarters && !effectiveDraft && draftAttachments.length === 0 && (
        <div className="assistant-composer__starters" aria-label="Fragevorschläge">
          {QUESTION_STARTERS.map(([label, question]) => (
            <button
              key={label}
              type="button"
              className="btn-secondary"
              onClick={() => {
                setDraft(question);
                input.current?.focus();
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {attachments && (
        <AssistantDraftAttachments items={draftAttachments} onRemove={attachments.remove} />
      )}
      <textarea
        ref={input}
        className="assistant-composer__input"
        rows={2}
        value={effectiveDraft}
        disabled={disabled}
        aria-label="Frage an Thea"
        placeholder={
          draftAttachments.length > 0
            ? "Frage zum Dokument … (leer lassen: Thea fasst es zusammen)"
            : "Frag Thea zu deinen Finanzen … (Enter senden · Shift+Enter Zeilenumbruch)"
        }
        onChange={(event) => editDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <div className="assistant-composer__actions">
        {canAttach && (
          <>
            <input
              ref={fileInput}
              type="file"
              accept={DOCUMENT_ACCEPT}
              multiple
              hidden
              data-testid="assistant-attach-input"
              onChange={(event) => {
                attachFiles(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className="btn-secondary assistant-composer__attach"
              aria-label="Datei anhängen"
              title="Datei anhängen (PDF, JPG, PNG) – sie landet unter Dokumente im Eingang, und Thea liest sie."
              disabled={disabled || attachments?.full}
              onClick={() => fileInput.current?.click()}
            >
              <PaperclipIcon />
            </button>
          </>
        )}
        {(error || notice) && (
          <p className="assistant-composer__error" role="alert">
            {error ?? notice}
          </p>
        )}
        {onCancel && (
          <button
            type="button"
            className="btn-secondary"
            onClick={onCancel}
            disabled={cancelPending}
          >
            {cancelPending ? "bricht ab …" : "Abbrechen"}
          </button>
        )}
        <button
          type="button"
          className="btn-primary"
          onClick={() => void submit()}
          disabled={!canSubmit}
          title={
            uploading
              ? "Senden geht, sobald die Anhänge hochgeladen sind."
              : busy
                ? "Läuft schon etwas, kommt die Frage in die Warteschlange."
                : undefined
          }
        >
          {busy ? "Einreihen" : "Senden"}
        </button>
      </div>
    </div>
  );
}
