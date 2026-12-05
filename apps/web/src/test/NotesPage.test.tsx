import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NotesPage } from "../pages/NotesPage";
import type { Note } from "../lib/notesApi";

const state = vi.hoisted(() => ({ role: "editor" as "owner" | "editor" | "viewer" | "child" }));

const api = vi.hoisted(() => ({
  listNotes: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
}));

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "jwt-token" }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { household_id: "household-1", name: "Testhaushalt", role: state.role },
    dateFormat: "de",
  }),
}));

vi.mock("../lib/notesApi", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/notesApi")>();
  return { ...original, ...api };
});

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: "note-1",
    body: "Handwerkerrechnung kommt noch",
    source: "home_assistant",
    created_by: "user-1",
    created_by_label: "Test",
    done_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <NotesPage />
    </QueryClientProvider>,
  );
}

describe("NotesPage", () => {
  beforeEach(() => {
    state.role = "editor";
    api.listNotes.mockResolvedValue({ items: [note()], open_count: 1 });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("listet offene Notizen samt Herkunft", async () => {
    renderPage();
    expect(await screen.findByText("Handwerkerrechnung kommt noch")).toBeInTheDocument();
    expect(screen.getByText("Home Assistant")).toBeInTheDocument();
    expect(screen.getByText("1 offen")).toBeInTheDocument();
    expect(api.listNotes).toHaveBeenCalledWith("jwt-token", "household-1", { includeDone: false });
  });

  it("legt eine Notiz per Strg+Enter an", async () => {
    const user = userEvent.setup();
    api.createNote.mockResolvedValue(note({ id: "note-2", body: "50 Euro bar", source: "web" }));
    renderPage();
    await screen.findByText("Handwerkerrechnung kommt noch");

    await user.type(screen.getByLabelText("Neue Notiz"), "  50 Euro bar  ");
    await user.keyboard("{Control>}{Enter}{/Control}");

    await waitFor(() =>
      expect(api.createNote).toHaveBeenCalledWith("jwt-token", "household-1", "50 Euro bar"),
    );
    await waitFor(() => expect(screen.getByLabelText("Neue Notiz")).toHaveValue(""));
  });

  it("hakt eine Notiz ab", async () => {
    const user = userEvent.setup();
    api.updateNote.mockResolvedValue(note({ done_at: new Date().toISOString() }));
    renderPage();
    await user.click(await screen.findByRole("checkbox", { name: "Als erledigt markieren" }));
    await waitFor(() =>
      expect(api.updateNote).toHaveBeenCalledWith("jwt-token", "household-1", "note-1", {
        done: true,
      }),
    );
  });

  it("löscht erst nach Bestätigung", async () => {
    const user = userEvent.setup();
    api.deleteNote.mockResolvedValue(undefined);
    renderPage();
    const list = await screen.findByRole("list", { name: "Notizen" });
    await user.click(within(list).getByRole("button", { name: "Löschen" }));
    expect(api.deleteNote).not.toHaveBeenCalled();
    await user.click(within(list).getByRole("button", { name: "Ja, löschen" }));
    await waitFor(() =>
      expect(api.deleteNote).toHaveBeenCalledWith("jwt-token", "household-1", "note-1"),
    );
  });

  it("zeigt Betrachtern die Notizen nur zum Lesen", async () => {
    state.role = "viewer";
    renderPage();
    expect(await screen.findByText("Handwerkerrechnung kommt noch")).toBeInTheDocument();
    expect(screen.queryByLabelText("Neue Notiz")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /erledigt/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Löschen" })).not.toBeInTheDocument();
    expect(screen.getByText(/Neue Notizen anlegen oder abhaken können/)).toBeInTheDocument();
  });

  it("erklärt den leeren Zustand und die Herkunft aus Home Assistant", async () => {
    api.listNotes.mockResolvedValue({ items: [], open_count: 0 });
    renderPage();
    expect(await screen.findByText("Keine offenen Notizen.")).toBeInTheDocument();
    expect(screen.getByText(/aus Home Assistant, etwa per Sprachbefehl/)).toBeInTheDocument();
  });

  it("lädt auf Wunsch auch erledigte Notizen", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Handwerkerrechnung kommt noch");
    await user.click(screen.getByRole("checkbox", { name: "Erledigte anzeigen" }));
    await waitFor(() =>
      expect(api.listNotes).toHaveBeenCalledWith("jwt-token", "household-1", {
        includeDone: true,
      }),
    );
  });
});
