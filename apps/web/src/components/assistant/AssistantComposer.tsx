import { useRef, useState } from "react";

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
  /** Sendet den Text; wirft mit Klartext, wenn es nicht klappt (der Entwurf bleibt dann stehen). */
  onSend: (text: string) => Promise<void>;
  /** Bricht den laufenden Auftrag ab; fehlt, wenn nichts laeuft. */
  onCancel?: () => void;
  cancelPending?: boolean;
  disabled?: boolean;
  showStarters?: boolean;
  suggestedQuestion?: string | null;
  onConsumeSuggestion?: () => void;
}

/**
 * Eingabe von Thea: Enter sendet, Shift+Enter bricht um. Laeuft schon
 * etwas, wird die Frage eingereiht statt verworfen.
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
}: AssistantComposerProps) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const effectiveDraft = draft || suggestedQuestion || "";

  const editDraft = (value: string) => {
    if (!draft && suggestedQuestion) onConsumeSuggestion?.();
    setDraft(value);
  };

  const submit = async () => {
    const text = effectiveDraft.trim();
    if (!text || sending || disabled) return;
    // Beim Fehler muss der Entwurf auch nach dem Entkoppeln des Vorschlags erhalten bleiben.
    editDraft(text);
    setSending(true);
    setError(null);
    try {
      await onSend(text);
      setDraft("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="assistant-composer">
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
      {showStarters && !effectiveDraft && (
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
      <textarea
        ref={input}
        className="assistant-composer__input"
        rows={2}
        value={effectiveDraft}
        disabled={disabled}
        aria-label="Frage an Thea"
        placeholder="Frag Thea zu deinen Finanzen … (Enter senden · Shift+Enter Zeilenumbruch)"
        onChange={(event) => editDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <div className="assistant-composer__actions">
        {error && (
          <p className="assistant-composer__error" role="alert">
            {error}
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
          disabled={disabled || sending || !effectiveDraft.trim()}
          title={busy ? "Läuft schon etwas, kommt die Frage in die Warteschlange." : undefined}
        >
          {busy ? "Einreihen" : "Senden"}
        </button>
      </div>
    </div>
  );
}
