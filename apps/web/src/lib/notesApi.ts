import { apiFetch } from "./api";

// Haushaltsnotizen (Seite /notizen). Kurze Merkzettel ohne Buchung oder
// Dokument - auch per Home Assistant oder Thea erfasst.

export type NoteSource = "web" | "mobile" | "home_assistant" | "thea";

export interface Note {
  id: string;
  body: string;
  source: NoteSource;
  created_by: string | null;
  created_by_label: string | null;
  done_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NoteList {
  items: Note[];
  open_count: number;
}

export interface NoteUpdate {
  body?: string;
  done?: boolean;
}

export const NOTE_MAX_LENGTH = 2000;

export async function listNotes(
  token: string,
  householdId: string,
  { includeDone = false, limit = 200 }: { includeDone?: boolean; limit?: number } = {},
): Promise<NoteList> {
  const params = new URLSearchParams({
    include_done: includeDone ? "true" : "false",
    limit: String(limit),
  });
  const result = await apiFetch<NoteList>(`/v1/notes?${params.toString()}`, {
    token,
    householdId,
  });
  return result ?? { items: [], open_count: 0 };
}

export function createNote(token: string, householdId: string, body: string): Promise<Note> {
  return apiFetch<Note>("/v1/notes", {
    token,
    householdId,
    method: "POST",
    body: JSON.stringify({ body }),
  });
}

export function updateNote(
  token: string,
  householdId: string,
  noteId: string,
  input: NoteUpdate,
): Promise<Note> {
  return apiFetch<Note>(`/v1/notes/${encodeURIComponent(noteId)}`, {
    token,
    householdId,
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteNote(token: string, householdId: string, noteId: string): Promise<void> {
  return apiFetch<void>(`/v1/notes/${encodeURIComponent(noteId)}`, {
    token,
    householdId,
    method: "DELETE",
  });
}
