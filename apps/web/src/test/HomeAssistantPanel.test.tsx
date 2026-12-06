import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HomeAssistantPanel } from "../components/HomeAssistantPanel";
import type {
  HomeAssistantSetupInfo,
  HomeAssistantToken,
  HomeAssistantTokenCreated,
} from "../lib/homeAssistantApi";

const state = vi.hoisted(() => ({ role: "owner" as "owner" | "editor" | "viewer" | "child" }));

const api = vi.hoisted(() => ({
  getHomeAssistantSetup: vi.fn(),
  listHomeAssistantTokens: vi.fn(),
  createHomeAssistantToken: vi.fn(),
  updateHomeAssistantToken: vi.fn(),
  revokeHomeAssistantToken: vi.fn(),
  deleteHomeAssistantToken: vi.fn(),
  downloadHomeAssistantPackage: vi.fn(),
  fetchHomeAssistantDashboard: vi.fn(),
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

// testHomeAssistantToken bleibt echt: der Verbindungstest soll genau den
// fetch-Aufruf pruefen, den auch Home Assistant macht.
vi.mock("../lib/homeAssistantApi", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/homeAssistantApi")>();
  return { ...original, ...api };
});

function setup(role: HomeAssistantSetupInfo["role"]): HomeAssistantSetupInfo {
  return {
    role,
    can_write: role === "owner" || role === "editor",
    is_owner: role === "owner",
    integration_version: "1.0.0",
    server_version: "0.3.1",
    scopes: [],
  };
}

function token(overrides: Partial<HomeAssistantToken> = {}): HomeAssistantToken {
  return {
    id: "token-1",
    name: "Wohnzimmer",
    token_hint: "a1B2",
    scopes: ["ha.read", "ha.accounts", "ha.write.expense"],
    effective_scopes: ["ha.read", "ha.accounts", "ha.write.expense"],
    user_id: "user-1",
    user_label: "Test",
    is_own: true,
    status: "active",
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    expires_at: null,
    last_used_at: null,
    last_client: null,
    revoked_at: null,
    ...overrides,
  };
}

const SECRET = `wmg_ha_${"x".repeat(43)}`;

function created(): HomeAssistantTokenCreated {
  return { ...token({ id: "token-2", name: "Home Assistant" }), token: SECRET };
}

function renderPanel() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <HomeAssistantPanel />
    </QueryClientProvider>,
  );
  return queryClient;
}

describe("HomeAssistantPanel", () => {
  beforeEach(() => {
    state.role = "owner";
    api.getHomeAssistantSetup.mockResolvedValue(setup("owner"));
    api.listHomeAssistantTokens.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("führt in vier Schritten durch die Einrichtung", async () => {
    renderPanel();
    expect(screen.getByRole("heading", { name: "Home Assistant verbinden" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Zugang erstellen/ })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /Integration in Home Assistant installieren/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Dashboard übernehmen/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Zugänge verwalten/ })).toBeInTheDocument();
    expect(await screen.findByText(/Noch kein Zugang erstellt/)).toBeInTheDocument();
    expect(screen.getByText(/Als Besitzer siehst du alle/)).toBeInTheDocument();
  });

  it("wechselt zwischen den Voreinstellungen und erkennt eine eigene Auswahl", async () => {
    const user = userEvent.setup();
    renderPanel();
    const creator = screen.getByRole("heading", { name: /Zugang erstellen/ }).closest(".card")!;
    const card = within(creator as HTMLElement);

    expect(card.getByRole("button", { name: "Überblick" })).toHaveAttribute("aria-pressed", "true");
    expect(card.getByRole("checkbox", { name: /^Kontostände/ })).toBeChecked();
    expect(card.getByRole("checkbox", { name: /^Prognose/ })).not.toBeChecked();
    expect(card.getByText(/Immer enthalten: Verbindungsstatus/)).toBeInTheDocument();

    await user.click(card.getByRole("button", { name: "Alles lesen" }));
    expect(card.getByRole("checkbox", { name: /^Prognose/ })).toBeChecked();
    expect(card.getByRole("checkbox", { name: /^Notizen lesen/ })).toBeChecked();
    expect(card.getByRole("button", { name: "Alles lesen" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await user.click(card.getByRole("checkbox", { name: /^Prognose/ }));
    expect(card.getByRole("button", { name: "Individuell" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Cloud setzt Thea voraus.
    expect(card.getByRole("checkbox", { name: /^Cloud-Anbieter erlauben/ })).toBeDisabled();
    await user.click(card.getByRole("checkbox", { name: /^Thea fragen/ }));
    expect(card.getByRole("checkbox", { name: /^Cloud-Anbieter erlauben/ })).toBeEnabled();
  });

  it("sperrt Schreibrechte für Betrachter", async () => {
    state.role = "viewer";
    api.getHomeAssistantSetup.mockResolvedValue(setup("viewer"));
    renderPanel();
    expect(await screen.findByText(/Du bist Betrachter in diesem Haushalt/)).toBeInTheDocument();
    const creator = screen.getByRole("heading", { name: /Zugang erstellen/ }).closest(".card")!;
    const card = within(creator as HTMLElement);
    expect(card.getByRole("checkbox", { name: /^Ausgaben erfassen/ })).toBeDisabled();
    expect(card.getByRole("checkbox", { name: /^Notizen erfassen/ })).toBeDisabled();
    expect(card.getByText(/Schreibrechte sind nur für Editoren und Besitzer/)).toBeInTheDocument();
    // Die Anmeldung der ganzen App hängt nicht an der Rolle - sie hat nur deren Rechte.
    expect(card.getByRole("checkbox", { name: /^Ganzer Finanzplaner/ })).toBeEnabled();
  });

  it("führt die Anmeldung der ganzen App als eigene, nie voreingestellte Freigabe", async () => {
    const user = userEvent.setup();
    api.createHomeAssistantToken.mockResolvedValue(created());
    renderPanel();
    const creator = screen.getByRole("heading", { name: /Zugang erstellen/ }).closest(".card")!;
    const card = within(creator as HTMLElement);
    const login = card.getByRole("checkbox", { name: /^Ganzer Finanzplaner in der Seitenleiste/ });

    expect(login).not.toBeChecked();
    expect(card.getByText(/mit allen Rechten deines Kontos/)).toBeInTheDocument();
    await user.click(card.getByRole("button", { name: "Alles lesen" }));
    expect(login).not.toBeChecked();

    await user.click(login);
    expect(login).toBeChecked();
    // Voreinstellungen ersetzen nur die Lesefreigaben.
    await user.click(card.getByRole("button", { name: "Überblick" }));
    expect(card.getByRole("button", { name: "Überblick" })).toHaveAttribute("aria-pressed", "true");
    expect(login).toBeChecked();

    await user.click(screen.getByRole("button", { name: "Zugangsschlüssel erstellen" }));
    await screen.findByLabelText("Zugangsschlüssel");
    expect(api.createHomeAssistantToken).toHaveBeenCalledWith("jwt-token", "household-1", {
      name: "Home Assistant",
      scopes: [
        "ha.read",
        "ha.accounts",
        "ha.cashflow",
        "ha.budgets",
        "ha.payments",
        "ha.notifications",
        "ha.login",
      ],
      expires_in_days: null,
    });
  });

  it("hebt einen Zugang mit Anmeldung in der Liste hervor", async () => {
    api.listHomeAssistantTokens.mockResolvedValue([
      token({
        scopes: ["ha.read", "ha.accounts", "ha.login"],
        effective_scopes: ["ha.read", "ha.accounts", "ha.login"],
      }),
    ]);
    renderPanel();
    const row = await screen.findByTestId("ha-token-token-1");
    expect(within(row).getByText("Ganzer Finanzplaner in der Seitenleiste")).toHaveClass(
      "ha-chip--login",
    );
  });

  it("zeigt den neuen Schlüssel genau einmal und blendet ihn wieder aus", async () => {
    const user = userEvent.setup();
    api.createHomeAssistantToken.mockResolvedValue(created());
    renderPanel();

    await user.click(screen.getByRole("button", { name: "Zugangsschlüssel erstellen" }));

    const field = await screen.findByLabelText("Zugangsschlüssel");
    expect(field).toHaveValue(SECRET);
    expect(screen.getByText("Nur jetzt sichtbar")).toBeInTheDocument();
    expect(api.createHomeAssistantToken).toHaveBeenCalledWith("jwt-token", "household-1", {
      name: "Home Assistant",
      scopes: [
        "ha.read",
        "ha.accounts",
        "ha.cashflow",
        "ha.budgets",
        "ha.payments",
        "ha.notifications",
      ],
      expires_in_days: null,
    });
    // Danach wird die Liste neu geladen - der Klartext steckt nicht darin.
    await waitFor(() => expect(api.listHomeAssistantTokens).toHaveBeenCalledTimes(2));

    await user.click(screen.getByRole("button", { name: "Ausblenden" }));
    expect(screen.queryByLabelText("Zugangsschlüssel")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(SECRET)).not.toBeInTheDocument();
  });

  it("testet die Verbindung nur mit dem Zugangsschlüssel", async () => {
    const user = userEvent.setup();
    api.createHomeAssistantToken.mockResolvedValue(created());
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          api_version: 1,
          household_id: "household-1",
          household_label: "Testhaushalt",
          user_id: "user-1",
          user_label: "Test",
          role: "owner",
          token_id: "token-2",
          token_name: "Home Assistant",
          currency: "EUR",
          capabilities: ["ha.read", "ha.accounts", "ha.budgets"],
          ai_mode: "no_scope",
          change_cursor: "abc",
          server_version: "0.3.1",
          integration_version: "1.0.0",
        }),
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPanel();

    await user.click(screen.getByRole("button", { name: "Zugangsschlüssel erstellen" }));
    await user.click(await screen.findByRole("button", { name: "Verbindung testen" }));

    expect(await screen.findByText("Verbindung funktioniert.")).toBeInTheDocument();
    expect(screen.getByText(/Haushalt „Testhaushalt“, verbunden als Test/)).toBeInTheDocument();
    const status = screen.getByRole("status");
    expect(within(status).getByText("Kontostände")).toBeInTheDocument();
    expect(within(status).getByText("Budgets")).toBeInTheDocument();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/v1\/home-assistant\/status$/);
    expect(init).toMatchObject({
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    expect(Object.keys(init.headers as Record<string, string>)).toEqual(["Authorization"]);
  });

  it("meldet einen abgelehnten Schlüssel verständlich", async () => {
    const user = userEvent.setup();
    api.createHomeAssistantToken.mockResolvedValue(created());
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 401, json: () => Promise.resolve({}) }),
    );
    renderPanel();

    await user.click(screen.getByRole("button", { name: "Zugangsschlüssel erstellen" }));
    await user.click(await screen.findByRole("button", { name: "Verbindung testen" }));

    expect(await screen.findByText(/Der Schlüssel wurde abgelehnt/)).toBeInTheDocument();
    expect(screen.queryByText("Verbindung funktioniert.")).not.toBeInTheDocument();
  });

  it("widerruft einen Zugang erst nach Bestätigung", async () => {
    const user = userEvent.setup();
    api.listHomeAssistantTokens.mockResolvedValue([
      token({ last_used_at: new Date().toISOString(), last_client: "Home Assistant 2026.12" }),
    ]);
    api.revokeHomeAssistantToken.mockResolvedValue(token({ status: "revoked" }));
    renderPanel();

    const row = await screen.findByTestId("ha-token-token-1");
    const scoped = within(row);
    expect(scoped.getByText("Wohnzimmer")).toBeInTheDocument();
    expect(scoped.getByText("aktiv")).toBeInTheDocument();
    expect(scoped.getByText("Ausgaben erfassen")).toHaveClass("ha-chip--write");
    expect(scoped.getByText(/Home Assistant 2026\.12/)).toBeInTheDocument();

    await user.click(scoped.getByRole("button", { name: "Widerrufen" }));
    expect(scoped.getByText(/wirklich widerrufen/)).toBeInTheDocument();
    expect(api.revokeHomeAssistantToken).not.toHaveBeenCalled();

    await user.click(scoped.getByRole("button", { name: "Ja, widerrufen" }));
    await waitFor(() =>
      expect(api.revokeHomeAssistantToken).toHaveBeenCalledWith(
        "jwt-token",
        "household-1",
        "token-1",
      ),
    );
  });

  it("lässt fremde Zugänge nur einschränken", async () => {
    const user = userEvent.setup();
    api.listHomeAssistantTokens.mockResolvedValue([
      token({ is_own: false, user_label: "Mitbewohnerin", scopes: ["ha.read", "ha.accounts"] }),
    ]);
    api.updateHomeAssistantToken.mockResolvedValue(token({ scopes: ["ha.read"] }));
    renderPanel();

    const row = await screen.findByTestId("ha-token-token-1");
    await user.click(within(row).getByRole("button", { name: "Berechtigungen bearbeiten" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/gehört Mitbewohnerin/)).toBeInTheDocument();
    // Nicht erteilte Freigaben sind gesperrt, erteilte lassen sich entziehen.
    expect(within(dialog).getByRole("checkbox", { name: /Thea fragen/ })).toBeDisabled();
    expect(within(dialog).getByRole("checkbox", { name: /Budgets/ })).toBeDisabled();
    const accounts = within(dialog).getByRole("checkbox", { name: /Kontostände/ });
    expect(accounts).toBeEnabled();
    await user.click(accounts);
    await user.click(within(dialog).getByRole("button", { name: "Speichern" }));
    await waitFor(() =>
      expect(api.updateHomeAssistantToken).toHaveBeenCalledWith(
        "jwt-token",
        "household-1",
        "token-1",
        { scopes: ["ha.read"] },
      ),
    );
  });

  it("kopiert die Dashboard-Vorlage mit Präfix und Diagrammart", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    api.fetchHomeAssistantDashboard.mockResolvedValue({
      text: "title: wosmeigeld\nviews: []\n",
      filename: "wosmeigeld-dashboard.yaml",
    });
    renderPanel();

    const prefix = screen.getByLabelText("Entitäts-Präfix");
    await user.clear(prefix);
    await user.type(prefix, "geld");
    await user.selectOptions(screen.getByLabelText("Diagramme"), "apexcharts");
    expect(screen.getByText(/ApexCharts Card/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "YAML kopieren" }));

    expect(await screen.findByText("Dashboard-YAML kopiert.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("title: wosmeigeld\nviews: []\n");
    expect(api.fetchHomeAssistantDashboard).toHaveBeenCalledWith("jwt-token", "household-1", {
      prefix: "geld",
      tokenId: null,
      charts: "apexcharts",
    });
  });

  it("lehnt ein ungültiges Präfix ab", async () => {
    const user = userEvent.setup();
    renderPanel();
    const prefix = screen.getByLabelText("Entitäts-Präfix");
    await user.clear(prefix);
    await user.type(prefix, "1abc");
    expect(screen.getByText(/beginnt mit einem Kleinbuchstaben/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "YAML kopieren" })).toBeDisabled();
  });
});
