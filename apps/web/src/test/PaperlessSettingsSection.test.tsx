import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { PaperlessSettingsSection } from "../components/paperless/PaperlessSettingsSection";
import { ApiError } from "../lib/api";
import type { PaperlessConnection } from "../lib/paperlessApi";

const state = vi.hoisted(() => ({ role: "owner" as "owner" | "editor" | "viewer" }));

const api = vi.hoisted(() => ({
  getPaperlessOverview: vi.fn(),
  savePaperlessConnection: vi.fn(),
  deletePaperlessConnection: vi.fn(),
  testPaperlessConnection: vi.fn(),
  requestPaperlessSync: vi.fn(),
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

vi.mock("../lib/paperlessApi", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/paperlessApi")>();
  return { ...original, ...api };
});

function connection(overrides: Partial<PaperlessConnection> = {}): PaperlessConnection {
  return {
    base_url: "http://paperless:8000",
    public_url: null,
    token_hint: "…abcd",
    status: "active",
    status_message: null,
    sync_enabled: true,
    check_scope: "all",
    import_since: "2026-11-01",
    write_tags: true,
    tag_open_name: "offen",
    tag_paid_name: "bezahlt",
    last_sync_at: "2026-12-10T07:55:00Z",
    last_success_at: "2026-12-10T07:55:00Z",
    created_at: "2026-11-01T10:00:00Z",
    documents_total: 12,
    documents_pending: 2,
    documents_failed: 1,
    ...overrides,
  };
}

function renderSection() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <PaperlessSettingsSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PaperlessSettingsSection", () => {
  beforeEach(() => {
    state.role = "owner";
    api.getPaperlessOverview.mockResolvedValue({ connection: null, can_manage: true });
    api.savePaperlessConnection.mockResolvedValue(connection());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("legt eine neue Verbindung mit Schlüssel an", async () => {
    const user = userEvent.setup();
    renderSection();
    const address = await screen.findByLabelText("Adresse");
    expect(address).toHaveAttribute("placeholder", "http://paperless:8000");

    await user.click(screen.getByRole("button", { name: "Speichern" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Bitte die Adresse von Paperless angeben.");

    await user.type(address, "http://paperless:8000");
    await user.click(screen.getByRole("button", { name: "Speichern" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Bitte den Paperless-Schlüssel eingeben.");
    expect(api.savePaperlessConnection).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText("Schlüssel"), "geheimer-schluessel");
    await user.click(screen.getByRole("radio", { name: "Nur Dokumenttypen mit „Rechnung“" }));
    await user.click(screen.getByRole("button", { name: "Speichern" }));
    await waitFor(() =>
      expect(api.savePaperlessConnection).toHaveBeenCalledWith("jwt-token", "household-1", {
        base_url: "http://paperless:8000",
        public_url: null,
        token: "geheimer-schluessel",
        sync_enabled: true,
        check_scope: "invoices",
        import_since: null,
        write_tags: true,
        tag_open_name: "offen",
        tag_paid_name: "bezahlt",
      }),
    );
    expect(await screen.findByText(/Gespeichert/)).toBeInTheDocument();
    expect(screen.getByLabelText("Schlüssel")).toHaveValue("");
  });

  it("behält beim Ändern ohne neuen Schlüssel den hinterlegten", async () => {
    const user = userEvent.setup();
    api.getPaperlessOverview.mockResolvedValue({ connection: connection(), can_manage: true });
    renderSection();
    expect(await screen.findByText(/hinterlegt \(…abcd\)/)).toBeInTheDocument();
    expect(screen.getByLabelText("Adresse")).toHaveValue("http://paperless:8000");
    expect(
      screen.getByText(/12 Dokumente geprüft · 2 warten · 1 fehlgeschlagen/),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("checkbox", { name: /Abruf eingeschaltet/ }));
    await user.click(screen.getByRole("button", { name: "Speichern" }));
    await waitFor(() => expect(api.savePaperlessConnection).toHaveBeenCalledTimes(1));
    const input = api.savePaperlessConnection.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(input).not.toHaveProperty("token");
    expect(input).toMatchObject({
      base_url: "http://paperless:8000",
      public_url: null,
      sync_enabled: false,
      import_since: "2026-11-01",
    });
  });

  it("schickt eine eigene Adresse für den Browser mit", async () => {
    const user = userEvent.setup();
    api.getPaperlessOverview.mockResolvedValue({ connection: connection(), can_manage: true });
    renderSection();
    await user.type(
      await screen.findByLabelText("Adresse im Browser (optional)"),
      "https://paperless.example.test",
    );
    await user.click(screen.getByRole("button", { name: "Speichern" }));
    await waitFor(() => expect(api.savePaperlessConnection).toHaveBeenCalledTimes(1));
    const input = api.savePaperlessConnection.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(input).toMatchObject({ public_url: "https://paperless.example.test" });
  });

  it("schickt einen neuen Schlüssel beim Ändern mit", async () => {
    const user = userEvent.setup();
    api.getPaperlessOverview.mockResolvedValue({ connection: connection(), can_manage: true });
    renderSection();
    await user.type(await screen.findByLabelText("Schlüssel"), "neuer-schluessel");
    await user.click(screen.getByRole("button", { name: "Speichern" }));
    await waitFor(() =>
      expect(api.savePaperlessConnection).toHaveBeenCalledWith(
        "jwt-token",
        "household-1",
        expect.objectContaining({ token: "neuer-schluessel" }),
      ),
    );
  });

  it("zeigt die Meldung des Servers, wenn Paperless den Schlüssel ablehnt", async () => {
    const user = userEvent.setup();
    api.savePaperlessConnection.mockRejectedValue(
      new ApiError("Paperless hat den Schlüssel abgelehnt – bitte prüfen.", 422),
    );
    renderSection();
    await user.type(await screen.findByLabelText("Adresse"), "http://paperless:8000");
    await user.type(screen.getByLabelText("Schlüssel"), "falsch");
    await user.click(screen.getByRole("button", { name: "Speichern" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Paperless hat den Schlüssel abgelehnt – bitte prüfen.",
    );
  });

  it("testet die Verbindung mit eingegebenem Schlüssel", async () => {
    const user = userEvent.setup();
    api.testPaperlessConnection.mockResolvedValue({
      ok: true,
      document_count: 321,
      message: "Verbunden – 321 Dokumente sichtbar.",
    });
    renderSection();
    await user.type(await screen.findByLabelText("Adresse"), "http://paperless:8000");
    await user.type(screen.getByLabelText("Schlüssel"), "probe");
    await user.click(screen.getByRole("button", { name: "Verbindung testen" }));
    await waitFor(() =>
      expect(api.testPaperlessConnection).toHaveBeenCalledWith("jwt-token", "household-1", {
        base_url: "http://paperless:8000",
        token: "probe",
      }),
    );
    expect(await screen.findByText("Verbunden – 321 Dokumente sichtbar.")).toBeInTheDocument();
    expect(api.savePaperlessConnection).not.toHaveBeenCalled();
  });

  it("testet ohne Eingabe mit dem hinterlegten Schlüssel", async () => {
    const user = userEvent.setup();
    api.getPaperlessOverview.mockResolvedValue({ connection: connection(), can_manage: true });
    api.testPaperlessConnection.mockResolvedValue({
      ok: false,
      document_count: null,
      message: "Paperless ist nicht erreichbar.",
    });
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Verbindung testen" }));
    await waitFor(() =>
      expect(api.testPaperlessConnection).toHaveBeenCalledWith("jwt-token", "household-1", {
        base_url: "http://paperless:8000",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Paperless ist nicht erreichbar.");
  });

  it("entfernt die Verbindung erst nach Rückfrage", async () => {
    const user = userEvent.setup();
    api.getPaperlessOverview.mockResolvedValue({ connection: connection(), can_manage: true });
    api.deletePaperlessConnection.mockResolvedValue(undefined);
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Verbindung entfernen" }));
    expect(api.deletePaperlessConnection).not.toHaveBeenCalled();
    const confirm = screen.getByRole("group", { name: "Verbindung entfernen" });
    await user.click(within(confirm).getByRole("button", { name: "Ja, entfernen" }));
    await waitFor(() =>
      expect(api.deletePaperlessConnection).toHaveBeenCalledWith("jwt-token", "household-1"),
    );
  });

  it("zeigt Mitgliedern ohne Owner-Recht die Einstellungen nur zum Lesen", async () => {
    const user = userEvent.setup();
    state.role = "editor";
    api.getPaperlessOverview.mockResolvedValue({ connection: connection(), can_manage: false });
    api.requestPaperlessSync.mockResolvedValue({ queued: true });
    renderSection();
    expect(await screen.findByText("hinterlegt (…abcd)")).toBeInTheDocument();
    expect(screen.queryByLabelText("Adresse")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Speichern" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Verbindung entfernen" })).not.toBeInTheDocument();
    expect(screen.getByText("Ändern kann die Verbindung nur der Owner.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Jetzt abrufen" }));
    await waitFor(() =>
      expect(api.requestPaperlessSync).toHaveBeenCalledWith("jwt-token", "household-1"),
    );
  });
});
