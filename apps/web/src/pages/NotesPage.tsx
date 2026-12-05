import { useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { ApiError } from "../lib/api";
import { formatDateTime } from "../lib/dates";
import { formatRelativeTime } from "../lib/relativeTime";
import {
  NOTE_MAX_LENGTH,
  createNote,
  deleteNote,
  listNotes,
  updateNote,
  type Note,
  type NoteSource,
} from "../lib/notesApi";
import "./notesPage.css";

// Notizen: kurze Merkzettel des Haushalts ohne Buchung oder Dokument
// ("Handwerkerrechnung kommt noch"). Sie kommen auch aus Home Assistant
// (Sprachbefehl, Knopf) oder von Thea - die Herkunft steht am Eintrag.

const SOURCE_LABELS: Record<NoteSource, string | null> = {
  web: null,
  mobile: "Mobil",
  home_assistant: "Home Assistant",
  thea: "Thea",
};

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message || fallback;
  return fallback;
}

function NoteItem({
  note,
  canEdit,
  householdId,
  accessToken,
}: {
  note: Note;
  canEdit: boolean;
  householdId: string;
  accessToken: string;
}) {
  const queryClient = useQueryClient();
  const { dateFormat } = useHousehold();
  const editId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note.body);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["notes", householdId] });

  const toggleDone = useMutation({
    mutationFn: () =>
      updateNote(accessToken, householdId, note.id, { done: note.done_at === null }),
    onSuccess: () => void invalidate(),
  });
  const save = useMutation({
    mutationFn: () => updateNote(accessToken, householdId, note.id, { body: draft.trim() }),
    onSuccess: () => {
      setEditing(false);
      void invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteNote(accessToken, householdId, note.id),
    onSuccess: () => void invalidate(),
  });

  const done = note.done_at !== null;
  const source = SOURCE_LABELS[note.source];
  const error = toggleDone.error ?? save.error ?? remove.error;

  return (
    <li className={`note-item${done ? " note-item--done" : ""}`}>
      <div className="note-item-main">
        {canEdit && (
          <input
            type="checkbox"
            className="note-done"
            checked={done}
            disabled={toggleDone.isPending}
            onChange={() => toggleDone.mutate()}
            aria-label={done ? "Als offen markieren" : "Als erledigt markieren"}
          />
        )}
        <div className="note-content">
          {editing ? (
            <form
              className="note-edit"
              onSubmit={(event) => {
                event.preventDefault();
                if (draft.trim()) save.mutate();
              }}
            >
              <label className="note-visually-hidden" htmlFor={editId}>
                Notiz bearbeiten
              </label>
              <textarea
                id={editId}
                className="form-input note-textarea"
                value={draft}
                maxLength={NOTE_MAX_LENGTH}
                rows={3}
                autoFocus
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    if (draft.trim()) save.mutate();
                  }
                  if (event.key === "Escape") {
                    setEditing(false);
                    setDraft(note.body);
                  }
                }}
              />
              <div className="note-actions">
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={!draft.trim() || save.isPending}
                >
                  Speichern
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setEditing(false);
                    setDraft(note.body);
                  }}
                >
                  Abbrechen
                </button>
              </div>
            </form>
          ) : (
            <p className="note-body">{note.body}</p>
          )}
          <p className="note-meta">
            {source && <span className="note-source">{source}</span>}
            <span title={formatDateTime(note.created_at, dateFormat)}>
              {formatRelativeTime(note.created_at)}
            </span>
            {note.created_by_label && <span>· {note.created_by_label}</span>}
            {done && note.done_at && <span>· erledigt {formatRelativeTime(note.done_at)}</span>}
          </p>
        </div>
      </div>
      {canEdit && !editing && (
        <div className="note-actions">
          {confirmDelete ? (
            <>
              <span className="note-confirm-text">Notiz löschen?</span>
              <button
                type="button"
                className="btn-danger"
                disabled={remove.isPending}
                onClick={() => remove.mutate()}
              >
                Ja, löschen
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setConfirmDelete(false)}
              >
                Abbrechen
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn-secondary" onClick={() => setEditing(true)}>
                Bearbeiten
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setConfirmDelete(true)}
              >
                Löschen
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <p className="note-error" role="alert">
          {errorText(error, "Die Aktion ist fehlgeschlagen.")}
        </p>
      )}
    </li>
  );
}

export function NotesPage() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  const queryClient = useQueryClient();
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const [showDone, setShowDone] = useState(false);
  const canEdit = selectedHousehold?.role === "owner" || selectedHousehold?.role === "editor";

  const notesQuery = useQuery({
    queryKey: ["notes", selectedHouseholdId, { showDone }],
    queryFn: () => listNotes(accessToken!, selectedHouseholdId!, { includeDone: showDone }),
    enabled: Boolean(accessToken && selectedHouseholdId),
  });

  const create = useMutation({
    mutationFn: (body: string) => createNote(accessToken!, selectedHouseholdId!, body),
    onSuccess: () => {
      setDraft("");
      void queryClient.invalidateQueries({ queryKey: ["notes", selectedHouseholdId] });
    },
  });

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const body = draft.trim();
    if (!body || create.isPending) return;
    create.mutate(body);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      submit();
    }
  };

  if (!selectedHouseholdId || !accessToken) {
    return (
      <section className="page notes-page">
        <h1 className="page-heading">Notizen</h1>
        <p className="card-body">Kein Haushalt ausgewählt.</p>
      </section>
    );
  }

  const notes = notesQuery.data?.items ?? [];
  const openCount = notesQuery.data?.open_count ?? 0;

  return (
    <section className="page notes-page">
      <div className="page-header">
        <h1 className="page-heading">Notizen</h1>
        {notesQuery.isSuccess && (
          <span className="status-badge status-badge--neutral" aria-live="polite">
            {openCount === 1 ? "1 offen" : `${openCount} offen`}
          </span>
        )}
      </div>

      {canEdit ? (
        <form className="card note-composer" onSubmit={submit}>
          <label className="note-label" htmlFor={inputId}>
            Neue Notiz
          </label>
          <textarea
            id={inputId}
            className="form-input note-textarea"
            value={draft}
            maxLength={NOTE_MAX_LENGTH}
            rows={3}
            placeholder="z. B. Handwerkerrechnung kommt noch, 50 € bar an Oma gegeben …"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="note-actions">
            <button
              type="submit"
              className="btn-primary"
              disabled={!draft.trim() || create.isPending}
            >
              {create.isPending ? "Speichere …" : "Notiz hinzufügen"}
            </button>
            <span className="note-hint">Strg + Enter speichert.</span>
          </div>
          {create.isError && (
            <p className="note-error" role="alert">
              {errorText(create.error, "Die Notiz konnte nicht gespeichert werden.")}
            </p>
          )}
        </form>
      ) : (
        <p className="note-readonly" role="note">
          Du kannst die Notizen dieses Haushalts lesen. Neue Notizen anlegen oder abhaken können
          Editoren und Besitzer.
        </p>
      )}

      <div className="note-toolbar">
        <label className="note-toggle">
          <input
            type="checkbox"
            checked={showDone}
            onChange={(event) => setShowDone(event.target.checked)}
          />
          Erledigte anzeigen
        </label>
      </div>

      {notesQuery.isPending ? (
        <p className="note-hint">Notizen werden geladen …</p>
      ) : notesQuery.isError ? (
        <p className="note-error" role="alert">
          {errorText(notesQuery.error, "Die Notizen konnten nicht geladen werden.")}
        </p>
      ) : notes.length === 0 ? (
        <div className="note-empty">
          <p>
            <strong>{showDone ? "Keine Notizen." : "Keine offenen Notizen."}</strong>
          </p>
          <p>
            Notizen sind kurze Merkzettel ohne Buchung oder Dokument. Sie lassen sich hier anlegen –
            oder aus Home Assistant, etwa per Sprachbefehl oder Knopf, sobald die Integration unter
            Einstellungen → Home Assistant eingerichtet ist.
          </p>
        </div>
      ) : (
        <ul className="note-list" aria-label="Notizen">
          {notes.map((note) => (
            <NoteItem
              key={note.id}
              note={note}
              canEdit={canEdit}
              householdId={selectedHouseholdId}
              accessToken={accessToken}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
