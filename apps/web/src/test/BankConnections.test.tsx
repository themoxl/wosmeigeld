import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../auth/AuthProvider";
import { HouseholdProvider } from "../household/HouseholdProvider";
import { ImportPage } from "../pages/ImportPage";
import { SettingsPage } from "../pages/SettingsPage";
import type { BankConnection, BankFetchRun, BankOverview } from "../lib/types";

// Bankabruf (FinTS): Einstellungen › Bankverbindungen und die Karte im
// Importzentrum. Der Bankverkehr selbst laeuft im Worker - hier zaehlt nur,
// dass die Oberflaeche den Schritt des Servers zeigt und die richtigen
// Aufrufe schickt.

const authState = vi.hoisted(() => ({
  session: {
    access_token: "test-access-token",
    user: { id: "user-1", email: "test@example.com" },
  },
}));

vi.mock("../lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(() => Promise.resolve({ data: { session: authState.session } })),
      onAuthStateChange: vi.fn(() => ({
        data: { subscription: { unsubscribe: vi.fn() } },
      })),
      signInWithPassword: vi.fn(),
      signUp: vi.fn(),
      signOut: vi.fn(),
    },
  },
}));

function meResponse(role: string) {
  return {
    user_id: "user-1",
    display_name: null,
    language: "de",
    timezone: "Europe/Berlin",
    currency: "EUR",
    households: [{ household_id: "household-1", name: "Testhaushalt", role }],
  };
}

const accounts = [
  {
    id: "account-1",
    name: "Girokonto",
    account_type: "checking",
    institution: null,
    currency: "EUR",
    on_budget: true,
    opening_balance_minor: 0,
    opening_balance_date: "2026-01-01",
    is_closed: false,
  },
  {
    id: "account-2",
    name: "Tagesgeld",
    account_type: "savings",
    institution: null,
    currency: "EUR",
    on_budget: true,
    opening_balance_minor: 0,
    opening_balance_date: "2026-01-01",
    is_closed: false,
  },
];

function bankRun(overrides: Partial<BankFetchRun> = {}): BankFetchRun {
  return {
    id: "run-1",
    connection_id: "conn-1",
    kind: "fetch",
    trigger: "manual",
    status: "completed",
    status_message: "3 neue Umsätze zur Prüfung.",
    tan_challenge: null,
    to_review: 3,
    accounts: [
      {
        bank_account_id: "link-1",
        label: "Girokonto",
        import_run_id: "import-run-9",
        rows: 5,
        new: 3,
        transfers: 0,
        possible_duplicates: 0,
        error: null,
      },
    ],
    created_at: "2026-12-06T06:00:00Z",
    started_at: "2026-12-06T06:00:01Z",
    finished_at: "2026-12-06T06:00:20Z",
    is_active: false,
    ...overrides,
  };
}

function connection(overrides: Partial<BankConnection> = {}): BankConnection {
  return {
    id: "conn-1",
    provider: "fints",
    label: "Testbank Giro",
    bank_code: "12345678",
    server_url: "https://banking.example.de/fints",
    login_name: "kunde01",
    customer_id: null,
    pin_stored: true,
    status: "active",
    status_message: null,
    setup_step: "ready",
    tan_mechanism: "921",
    tan_mechanism_name: "pushTAN 2.0",
    tan_medium: null,
    tan_options: [{ code: "921", name: "pushTAN 2.0", decoupled: true, needs_medium: false }],
    tan_media: [],
    schedule_enabled: true,
    schedule_time: "06:00",
    last_success_at: null,
    created_at: "2026-12-01T08:00:00Z",
    accounts: [
      {
        id: "link-1",
        label: "Girokonto",
        iban_masked: "DE•• •••• 1234",
        account_id: "account-1",
        fetch_enabled: true,
        fetched_until: "2026-12-05",
        last_fetch_at: "2026-12-05T06:00:00Z",
        open_import_run_id: null,
        source_updated_at: null,
        source_warning: null,
      },
    ],
    latest_run: null,
    ...overrides,
  };
}

/** finanzblick: keine Bankleitzahl, keine Adresse, keine TAN-Schritte. */
function finanzblickConnection(overrides: Partial<BankConnection> = {}): BankConnection {
  return connection({
    id: "conn-2",
    provider: "finanzblick",
    label: "finanzblick",
    bank_code: null,
    server_url: null,
    login_name: "ich@example.de",
    tan_mechanism: null,
    tan_mechanism_name: null,
    tan_options: [],
    ...overrides,
  });
}

function overviewWith(...connections: BankConnection[]): BankOverview {
  return {
    available: true,
    unavailable_reason: null,
    fints_available: true,
    fints_unavailable_reason: null,
    connections,
  };
}

interface MockedResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function respond(body: unknown, status = 200): MockedResponse {
  return { ok: status < 400, status, json: () => Promise.resolve(body) };
}

type Responder = (url: string, method: string, body: unknown) => MockedResponse | undefined;

interface MockOptions {
  role?: string;
  /** Antwort auf GET /v1/bank-connections; eine Funktion wird je Aufruf gefragt. */
  overview: unknown | (() => unknown);
  /** Eigene Antworten fuer einzelne Aufrufe (Vorrang vor allem anderen). */
  responder?: Responder;
  /** Importlaeufe fuer GET /v1/imports. */
  importRuns?: Record<string, unknown>[];
}

function installFetch({ role = "owner", overview, responder, importRuns = [] }: MockOptions) {
  let startedRun: BankFetchRun | null = null;
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const custom = responder?.(url, method, body);
    if (custom) return Promise.resolve(custom);

    if (url.includes("/v1/me")) return Promise.resolve(respond(meResponse(role)));
    if (url.includes("/v1/bank-connections")) {
      if (method === "GET" && url.endsWith("/v1/bank-connections")) {
        const current = typeof overview === "function" ? (overview as () => unknown)() : overview;
        // Wie der Server: ein angestossener Durchlauf ist ab sofort latest_run.
        if (startedRun && current && typeof current === "object" && "connections" in current) {
          const known = current as BankOverview;
          return Promise.resolve(
            respond({
              ...known,
              connections: known.connections.map((item) =>
                item.id === startedRun?.connection_id ? { ...item, latest_run: startedRun } : item,
              ),
            }),
          );
        }
        return Promise.resolve(respond(current));
      }
      if (method === "POST" && url.endsWith("/runs")) {
        startedRun = bankRun({
          id: "run-2",
          kind: (body as { kind: BankFetchRun["kind"] }).kind,
          status: "running",
          status_message: "Umsätze werden abgerufen …",
          to_review: 0,
          accounts: [],
          finished_at: null,
          is_active: true,
        });
        return Promise.resolve(respond(startedRun, 202));
      }
      if (method === "PATCH") return Promise.resolve(respond(connection()));
      if (method === "POST") return Promise.resolve(respond(connection(), 201));
      if (method === "DELETE") return Promise.resolve(respond(null, 204));
    }
    if (url.includes("/v1/accounts")) return Promise.resolve(respond(accounts));
    if (url.includes("/v1/imports/mapping-profiles")) return Promise.resolve(respond([]));
    if (/\/v1\/imports\/[^/]+\/rows$/.test(url)) return Promise.resolve(respond([]));
    const runMatch = url.match(/\/v1\/imports\/([^/]+)$/);
    if (runMatch) {
      return Promise.resolve(respond(importRuns.find((run) => run.id === runMatch[1]) ?? null));
    }
    if (url.endsWith("/v1/imports")) return Promise.resolve(respond(importRuns));
    return Promise.resolve(respond([]));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderWithProviders(ui: React.ReactNode, initialPath: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <AuthProvider>
          <HouseholdProvider>{ui}</HouseholdProvider>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function renderBankSettings(options: MockOptions) {
  const fetchMock = installFetch(options);
  renderWithProviders(<SettingsPage />, "/einstellungen?tab=bank");
  return fetchMock;
}

function renderImports(options: MockOptions) {
  const fetchMock = installFetch(options);
  renderWithProviders(<ImportPage />, "/importe");
  return fetchMock;
}

function callsTo(fetchMock: ReturnType<typeof installFetch>, method: string, pattern: RegExp) {
  return fetchMock.mock.calls
    .filter(([input, init]) => (init?.method ?? "GET") === method && pattern.test(String(input)))
    .map(([input, init]) => ({
      url: String(input),
      body:
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Einstellungen › Bankverbindungen", () => {
  it("ist über ?tab=bank direkt erreichbar", async () => {
    renderBankSettings({ overview: overviewWith() });
    expect(screen.getByRole("tab", { name: "Bankverbindungen" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await screen.findByText("Noch keine Bankverbindung eingerichtet.")).toBeInTheDocument();
  });

  it("bietet finanzblick vorgewählt an und schickt nur dessen Felder", async () => {
    const fetchMock = renderBankSettings({
      overview: {
        ...overviewWith(),
        fints_available: false,
        fints_unavailable_reason: "Für FinTS fehlt auf diesem Server die Produkt-ID.",
      },
      responder: (url, method) =>
        method === "POST" && url.endsWith("/v1/bank-connections")
          ? respond({ detail: "finanzblick hat die Anmeldung abgelehnt." }, 400)
          : undefined,
    });
    await userEvent.click(await screen.findByRole("button", { name: "Bankverbindung hinzufügen" }));
    const form = screen.getByRole("form", { name: "Bankverbindung hinzufügen" });
    expect(within(form).getByRole("radio", { name: /Über finanzblick/ })).toBeChecked();
    expect(within(form).getByRole("radio", { name: /Direkt per FinTS/ })).toBeDisabled();
    expect(
      within(form).getByText("Für FinTS fehlt auf diesem Server die Produkt-ID."),
    ).toBeInTheDocument();
    expect(within(form).queryByLabelText("Bankleitzahl")).toBeNull();
    expect(within(form).getByLabelText("Bezeichnung")).toHaveValue("finanzblick");

    await userEvent.type(within(form).getByLabelText("E-Mail des buhl:Kontos"), "ich@example.de");
    const password = within(form).getByLabelText("Passwort");
    expect(password).toHaveAttribute("type", "password");
    await userEvent.type(password, "geheim");
    await userEvent.click(within(form).getByRole("button", { name: "Verbindung anlegen" }));

    await waitFor(() =>
      expect(callsTo(fetchMock, "POST", /\/v1\/bank-connections$/)).toHaveLength(1),
    );
    expect(callsTo(fetchMock, "POST", /\/v1\/bank-connections$/)[0]!.body).toEqual({
      provider: "finanzblick",
      label: "finanzblick",
      login_name: "ich@example.de",
      pin: "geheim",
      schedule_enabled: true,
      schedule_time: "06:00",
    });
    // Abgelehnt: das Formular bleibt offen, das Passwort ist trotzdem weg.
    expect(await within(form).findByRole("alert")).toHaveTextContent(
      "finanzblick hat die Anmeldung abgelehnt.",
    );
    expect(password).toHaveValue("");
  });

  it("prüft bei finanzblick die E-Mail-Adresse vor dem Senden", async () => {
    const fetchMock = renderBankSettings({ overview: overviewWith() });
    await userEvent.click(await screen.findByRole("button", { name: "Bankverbindung hinzufügen" }));
    const form = screen.getByRole("form", { name: "Bankverbindung hinzufügen" });
    await userEvent.type(within(form).getByLabelText("E-Mail des buhl:Kontos"), "ich");
    await userEvent.type(within(form).getByLabelText("Passwort"), "geheim");
    await userEvent.click(within(form).getByRole("button", { name: "Verbindung anlegen" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent(
      "Bitte die E-Mail-Adresse des buhl:Kontos angeben.",
    );
    expect(callsTo(fetchMock, "POST", /\/v1\/bank-connections$/)).toHaveLength(0);
  });

  it("legt eine FinTS-Verbindung an", async () => {
    const fetchMock = renderBankSettings({ overview: overviewWith() });
    await userEvent.click(await screen.findByRole("button", { name: "Bankverbindung hinzufügen" }));
    const form = screen.getByRole("form", { name: "Bankverbindung hinzufügen" });
    await userEvent.click(within(form).getByRole("radio", { name: /Direkt per FinTS/ }));
    await userEvent.type(within(form).getByLabelText("Bezeichnung"), "Testbank Giro");
    await userEvent.type(within(form).getByLabelText("Bankleitzahl"), "1234 5678");
    await userEvent.type(
      within(form).getByLabelText("FinTS-Adresse"),
      "https://banking.example.de/fints",
    );
    await userEvent.type(within(form).getByLabelText("Anmeldename"), "kunde01");
    const pin = within(form).getByLabelText("PIN");
    expect(pin).toHaveAttribute("type", "password");
    expect(pin).toHaveAttribute("autocomplete", "off");
    await userEvent.type(pin, "geheim");
    await userEvent.click(within(form).getByRole("button", { name: "Verbindung anlegen" }));

    await waitFor(() =>
      expect(callsTo(fetchMock, "POST", /\/v1\/bank-connections$/)).toHaveLength(1),
    );
    expect(callsTo(fetchMock, "POST", /\/v1\/bank-connections$/)[0]!.body).toEqual({
      provider: "fints",
      label: "Testbank Giro",
      bank_code: "12345678",
      server_url: "https://banking.example.de/fints",
      login_name: "kunde01",
      customer_id: null,
      pin: "geheim",
      schedule_enabled: true,
      schedule_time: "06:00",
    });
  });

  it("prüft bei FinTS die Bankleitzahl vor dem Senden", async () => {
    const fetchMock = renderBankSettings({ overview: overviewWith() });
    await userEvent.click(await screen.findByRole("button", { name: "Bankverbindung hinzufügen" }));
    const form = screen.getByRole("form", { name: "Bankverbindung hinzufügen" });
    await userEvent.click(within(form).getByRole("radio", { name: /Direkt per FinTS/ }));
    await userEvent.type(within(form).getByLabelText("Bezeichnung"), "Testbank");
    await userEvent.type(within(form).getByLabelText("Bankleitzahl"), "1234");
    await userEvent.click(within(form).getByRole("button", { name: "Verbindung anlegen" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent(
      "Die Bankleitzahl hat 8 Ziffern.",
    );
    expect(callsTo(fetchMock, "POST", /\/v1\/bank-connections$/)).toHaveLength(0);
  });

  it("zeigt bei finanzblick den Stand und die Warnung je Konto", async () => {
    renderBankSettings({
      overview: overviewWith(
        finanzblickConnection({
          setup_step: "map_accounts",
          accounts: [
            {
              id: "link-1",
              label: "Kreditkarte",
              iban_masked: null,
              account_id: null,
              fetch_enabled: true,
              fetched_until: null,
              last_fetch_at: null,
              open_import_run_id: null,
              source_updated_at: "2026-12-06T12:00:00Z",
              source_warning: "finanzblick hat dieses Konto seit 3 Tagen nicht aktualisiert.",
            },
          ],
        }),
      ),
    });
    expect(await screen.findByText(/Stand bei finanzblick: .*2026/)).toBeInTheDocument();
    expect(
      screen.getByText("finanzblick hat dieses Konto seit 3 Tagen nicht aktualisiert."),
    ).toHaveClass("bank-warning");
    expect(screen.getByText("über finanzblick")).toBeInTheDocument();
    expect(screen.queryByText(/BLZ/)).toBeNull();
    expect(screen.getByText("Einrichtung offen")).toBeInTheDocument();
  });

  it("fragt bei abgelehntem finanzblick-Passwort nach dem neuen Passwort", async () => {
    const fetchMock = renderBankSettings({
      overview: overviewWith(
        finanzblickConnection({ status: "pin_invalid", setup_step: "blocked" }),
      ),
    });
    expect(await screen.findByText("finanzblick hat das Passwort abgelehnt.")).toBeInTheDocument();
    expect(screen.getByText("Passwort abgelehnt")).toBeInTheDocument();
    const field = screen.getByLabelText("Neues finanzblick-Passwort");
    await userEvent.type(field, "neu123");
    await userEvent.click(screen.getByRole("button", { name: "Passwort speichern" }));
    await waitFor(() => expect(callsTo(fetchMock, "PATCH", /conn-2$/)).toHaveLength(1));
    expect(callsTo(fetchMock, "PATCH", /conn-2$/)[0]!.body).toEqual({ pin: "neu123" });
    expect(field).toHaveValue("");
  });

  it("bearbeitet bei finanzblick nur dessen Felder", async () => {
    const fetchMock = renderBankSettings({ overview: overviewWith(finanzblickConnection()) });
    await userEvent.click(await screen.findByRole("button", { name: "Bearbeiten" }));
    const form = screen.getByRole("form", { name: "finanzblick bearbeiten" });
    expect(within(form).queryByLabelText("Bankleitzahl")).toBeNull();
    expect(within(form).queryByLabelText("FinTS-Adresse")).toBeNull();
    expect(within(form).getByLabelText("Neues Passwort")).toHaveAttribute("type", "password");
    const label = within(form).getByLabelText("Bezeichnung");
    await userEvent.clear(label);
    await userEvent.type(label, "Familienkonten");
    await userEvent.click(within(form).getByRole("button", { name: "Speichern" }));
    await waitFor(() => expect(callsTo(fetchMock, "PATCH", /conn-2$/)).toHaveLength(1));
    expect(callsTo(fetchMock, "PATCH", /conn-2$/)[0]!.body).toEqual({ label: "Familienkonten" });
  });

  it("zeigt Warnungen je Konto aus dem letzten Abruf", async () => {
    renderBankSettings({
      overview: overviewWith(
        finanzblickConnection({
          latest_run: bankRun({
            connection_id: "conn-2",
            status_message: "Keine neuen Umsätze.",
            to_review: 0,
            accounts: [
              {
                bank_account_id: "link-1",
                label: "Girokonto",
                import_run_id: null,
                rows: 0,
                new: 0,
                transfers: 0,
                possible_duplicates: 0,
                error: null,
                warning: "Der Stand bei finanzblick ist älter als zwei Tage.",
              },
            ],
          }),
        }),
      ),
    });
    expect(
      await screen.findByText("Girokonto: Der Stand bei finanzblick ist älter als zwei Tage."),
    ).toHaveClass("bank-warning");
  });

  it("zeigt beim Warten auf die Freigabe den Hinweis samt Text der Bank", async () => {
    renderBankSettings({
      overview: overviewWith(
        connection({
          status: "needs_setup",
          setup_step: "loading_accounts",
          accounts: [],
          latest_run: bankRun({
            kind: "setup",
            status: "awaiting_tan",
            status_message: "Wartet auf die Freigabe.",
            tan_challenge: "Bitte bestätigen Sie den Zugriff in Ihrer App.",
            is_active: true,
            finished_at: null,
          }),
        }),
      ),
    });
    expect(await screen.findByText("Bitte in der Banking-App freigeben")).toBeInTheDocument();
    expect(screen.getByText("Bitte bestätigen Sie den Zugriff in Ihrer App.")).toBeInTheDocument();
  });

  it("bietet nach einer gescheiterten Einrichtung „Erneut versuchen“ an", async () => {
    const fetchMock = renderBankSettings({
      overview: overviewWith(
        connection({
          status: "needs_setup",
          setup_step: "discovering",
          tan_options: [],
          accounts: [],
          latest_run: bankRun({
            kind: "setup",
            status: "failed",
            status_message: "Die Bank war nicht erreichbar.",
          }),
        }),
      ),
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("Die Bank war nicht erreichbar.");
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(callsTo(fetchMock, "POST", /\/runs$/)).toHaveLength(1));
    expect(callsTo(fetchMock, "POST", /\/runs$/)[0]!.body).toEqual({ kind: "setup" });
  });

  it("wählt das TAN-Verfahren; eingetippte TANs sind gesperrt", async () => {
    const fetchMock = renderBankSettings({
      overview: overviewWith(
        connection({
          status: "needs_setup",
          setup_step: "choose_tan",
          tan_mechanism: null,
          tan_mechanism_name: null,
          accounts: [],
          tan_options: [
            { code: "942", name: "chipTAN manuell", decoupled: false, needs_medium: false },
            { code: "921", name: "pushTAN 2.0", decoupled: true, needs_medium: false },
          ],
        }),
      ),
    });
    const typed = await screen.findByRole("radio", { name: /chipTAN manuell/ });
    expect(typed).toBeDisabled();
    expect(
      screen.getByText("verlangt eine eingetippte TAN – nicht unterstützt"),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /pushTAN 2\.0/ })).toBeChecked();

    await userEvent.click(screen.getByRole("button", { name: "Übernehmen" }));
    await waitFor(() =>
      expect(callsTo(fetchMock, "PATCH", /\/v1\/bank-connections\/conn-1$/)).toHaveLength(1),
    );
    expect(callsTo(fetchMock, "PATCH", /\/v1\/bank-connections\/conn-1$/)[0]!.body).toEqual({
      tan_mechanism: "921",
    });
  });

  it("schickt eine neue PIN nach Ablehnung und leert das Feld", async () => {
    const fetchMock = renderBankSettings({
      overview: overviewWith(
        connection({
          status: "pin_invalid",
          status_message: "Die Bank hat die PIN abgelehnt.",
          setup_step: "blocked",
        }),
      ),
    });
    expect(await screen.findByText("Die Bank hat die PIN abgelehnt.")).toBeInTheDocument();
    const field = screen.getByLabelText("Neue PIN");
    await userEvent.type(field, "neu123");
    await userEvent.click(screen.getByRole("button", { name: "PIN speichern" }));
    await waitFor(() => expect(callsTo(fetchMock, "PATCH", /conn-1$/)).toHaveLength(1));
    expect(callsTo(fetchMock, "PATCH", /conn-1$/)[0]!.body).toEqual({ pin: "neu123" });
    expect(field).toHaveValue("");
  });

  it("ordnet ein Bankkonto einem Konto der App zu", async () => {
    const fetchMock = renderBankSettings({
      overview: overviewWith(
        connection({
          setup_step: "map_accounts",
          accounts: [
            {
              id: "link-1",
              label: "Girokonto",
              iban_masked: "DE•• •••• 1234",
              account_id: null,
              fetch_enabled: true,
              fetched_until: null,
              last_fetch_at: null,
              open_import_run_id: null,
            },
          ],
        }),
      ),
    });
    expect(
      await screen.findByText("Ordne jedes Bankkonto einem Konto der App zu."),
    ).toBeInTheDocument();
    const select = await screen.findByRole("combobox", { name: "Konto in der App für Girokonto" });
    await waitFor(() => expect(select).toBeEnabled());
    await userEvent.selectOptions(select, "account-2");
    await waitFor(() =>
      expect(callsTo(fetchMock, "PATCH", /\/conn-1\/accounts\/link-1$/)).toHaveLength(1),
    );
    expect(callsTo(fetchMock, "PATCH", /\/conn-1\/accounts\/link-1$/)[0]!.body).toEqual({
      account_id: "account-2",
    });
  });

  it("wählt für ein finanzblick-Konto ein gespeichertes Spaltenprofil", async () => {
    const fetchMock = renderBankSettings({
      overview: overviewWith(
        finanzblickConnection({
          accounts: [
            {
              id: "link-9",
              label: "Kontokorrent",
              iban_masked: "DE…4321",
              account_id: "account-2",
              fetch_enabled: true,
              fetched_until: null,
              last_fetch_at: null,
              open_import_run_id: null,
              source_updated_at: null,
              source_warning: null,
              mapping_profile_id: null,
            },
          ],
        }),
      ),
      responder: (url, method) =>
        method === "GET" && url.includes("/v1/imports/mapping-profiles")
          ? respond([
              {
                id: "profile-csv",
                name: "finanzblick genau",
                bank_format: "csv_generic",
                column_mapping: {},
                created_at: "2026-12-01T00:00:00Z",
              },
              {
                id: "profile-mt940",
                name: "MT940-Profil",
                bank_format: "mt940",
                column_mapping: {},
                created_at: "2026-12-01T00:00:00Z",
              },
            ])
          : undefined,
    });
    const select = await screen.findByRole("combobox", {
      name: "Spaltenzuordnung für Kontokorrent",
    });
    await screen.findByRole("option", { name: "finanzblick genau" });
    // Nur CSV-Profile passen zu einem finanzblick-Abruf.
    expect(screen.queryByRole("option", { name: "MT940-Profil" })).not.toBeInTheDocument();
    await userEvent.selectOptions(select, "profile-csv");
    await waitFor(() =>
      expect(callsTo(fetchMock, "PATCH", /\/conn-2\/accounts\/link-9$/)).toHaveLength(1),
    );
    expect(callsTo(fetchMock, "PATCH", /\/conn-2\/accounts\/link-9$/)[0]!.body).toEqual({
      mapping_profile_id: "profile-csv",
    });
  });

  it("zeigt bei FinTS-Verbindungen keine Spaltenauswahl", async () => {
    renderBankSettings({
      overview: overviewWith(
        connection({
          setup_step: "map_accounts",
          accounts: [
            {
              id: "link-1",
              label: "Girokonto",
              iban_masked: "DE…1234",
              account_id: null,
              fetch_enabled: true,
              fetched_until: null,
              last_fetch_at: null,
              open_import_run_id: null,
            },
          ],
        }),
      ),
    });
    await screen.findByRole("combobox", { name: "Konto in der App für Girokonto" });
    expect(screen.queryByRole("combobox", { name: /Spaltenzuordnung/ })).not.toBeInTheDocument();
  });

  it("zeigt die Ablehnung des Servers bei einer doppelten Zuordnung", async () => {
    renderBankSettings({
      overview: overviewWith(connection()),
      responder: (url, method) =>
        method === "PATCH" && url.includes("/accounts/")
          ? respond(
              { detail: "Dieses Konto bekommt seine Buchungen schon von einem anderen Bankkonto." },
              409,
            )
          : undefined,
    });
    const select = await screen.findByRole("combobox", { name: "Konto in der App für Girokonto" });
    await waitFor(() => expect(select).toBeEnabled());
    await userEvent.selectOptions(select, "account-2");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Dieses Konto bekommt seine Buchungen schon von einem anderen Bankkonto.",
    );
  });

  it("ruft eine fertige Verbindung jetzt ab und zeigt den laufenden Abruf", async () => {
    const fetchMock = renderBankSettings({
      overview: overviewWith(connection({ latest_run: bankRun() })),
    });
    expect(await screen.findByText(/3 Umsätze warten auf Prüfung/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Zur Prüfung" })).toHaveAttribute("href", "/importe");

    await userEvent.click(screen.getByRole("button", { name: "Jetzt abrufen" }));
    await waitFor(() => expect(callsTo(fetchMock, "POST", /\/conn-1\/runs$/)).toHaveLength(1));
    expect(callsTo(fetchMock, "POST", /\/conn-1\/runs$/)[0]!.body).toEqual({ kind: "fetch" });
    expect(await screen.findByText("Umsätze werden abgerufen …")).toBeInTheDocument();
  });

  it("zeigt den deutschen Grund, wenn schon ein Abruf läuft", async () => {
    renderBankSettings({
      overview: overviewWith(connection()),
      responder: (url, method) =>
        method === "POST" && url.endsWith("/runs")
          ? respond({ detail: "Für diese Verbindung läuft schon ein Abruf." }, 409)
          : undefined,
    });
    await userEvent.click(await screen.findByRole("button", { name: "Jetzt abrufen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Für diese Verbindung läuft schon ein Abruf.",
    );
  });

  it("speichert den Zeitplan", async () => {
    const fetchMock = renderBankSettings({ overview: overviewWith(connection()) });
    const time = await screen.findByLabelText("Uhrzeit");
    await userEvent.clear(time);
    await userEvent.type(time, "07:30");
    await userEvent.click(screen.getByRole("button", { name: "Zeitplan speichern" }));
    await waitFor(() => expect(callsTo(fetchMock, "PATCH", /conn-1$/)).toHaveLength(1));
    expect(callsTo(fetchMock, "PATCH", /conn-1$/)[0]!.body).toEqual({
      schedule_enabled: true,
      schedule_time: "07:30",
    });
  });

  it("entfernt eine Verbindung erst nach Bestätigung", async () => {
    const fetchMock = renderBankSettings({ overview: overviewWith(connection()) });
    await userEvent.click(await screen.findByRole("button", { name: "Entfernen" }));
    const dialog = screen.getByRole("dialog", { name: "Bankverbindung entfernen" });
    expect(dialog).toHaveTextContent("samt gespeicherter PIN und Kontenzuordnung");
    expect(callsTo(fetchMock, "DELETE", /conn-1$/)).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "Entfernen" }));
    await waitFor(() => expect(callsTo(fetchMock, "DELETE", /conn-1$/)).toHaveLength(1));
  });

  it("lässt Betrachter nur lesen", async () => {
    renderBankSettings({ role: "viewer", overview: overviewWith(connection()) });
    const select = await screen.findByRole("combobox", { name: "Konto in der App für Girokonto" });
    expect(select).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Jetzt abrufen" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Bearbeiten" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Bankverbindung hinzufügen" })).toBeNull();
    expect(screen.getByText("Täglicher Abruf um 06:00 Uhr.")).toBeInTheDocument();
  });

  it("lässt Bearbeiter abrufen, aber nicht einrichten", async () => {
    renderBankSettings({ role: "editor", overview: overviewWith(connection()) });
    expect(await screen.findByRole("button", { name: "Jetzt abrufen" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Kontenliste neu laden" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Entfernen" })).toBeNull();
  });
});

describe("Importzentrum › Bankabruf", () => {
  const bankImportRun = {
    id: "import-run-9",
    account_id: "account-1",
    filename: "Bankabruf Testbank Giro – Girokonto (01.12.2026 – 06.12.2026)",
    file_size_bytes: 2048,
    detected_format: "camt",
    status: "ready",
    source: "bank_sync",
    period_start: "2026-12-01",
    period_end: "2026-12-06",
    total_rows: 3,
    new_count: 3,
    duplicate_count: 0,
    transfer_candidate_count: 0,
    error_count: 0,
    error_message: null,
    created_at: "2026-12-06T06:00:10Z",
    completed_at: null,
    committed_count: 0,
    active_transaction_count: 0,
  };

  it("zeigt die Verbindung und startet „Jetzt abrufen“", async () => {
    const fetchMock = renderImports({ overview: overviewWith(connection()) });
    expect(await screen.findByRole("heading", { name: "Bankabruf" })).toBeInTheDocument();
    expect(screen.getByText("Testbank Giro")).toBeInTheDocument();
    expect(screen.getByText("Noch kein Abruf")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Jetzt abrufen" }));
    await waitFor(() => expect(callsTo(fetchMock, "POST", /\/conn-1\/runs$/)).toHaveLength(1));
    expect(callsTo(fetchMock, "POST", /\/conn-1\/runs$/)[0]!.body).toEqual({ kind: "fetch" });
    expect(await screen.findByText("Umsätze werden abgerufen …")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Jetzt abrufen" })).toBeDisabled();
  });

  // Drei Konten zum Abruf (das dritte ohne bekanntes App-Konto), eines nicht
  // zugeordnet.
  function severalAccounts(overrides: Partial<BankConnection> = {}): BankConnection {
    const link = connection().accounts[0]!;
    return connection({
      accounts: [
        link,
        {
          ...link,
          id: "link-2",
          label: "Sparkonto",
          iban_masked: "DE•• •••• 5678",
          account_id: "account-2",
          fetched_until: null,
        },
        {
          ...link,
          id: "link-3",
          label: "Kreditkarte",
          iban_masked: "DE•• •••• 9012",
          account_id: "account-9",
        },
        { ...link, id: "link-4", label: "Depot", iban_masked: null, account_id: null },
      ],
      ...overrides,
    });
  }

  it("nennt die Konten eines Abrufs und holt ohne Abwahl alle", async () => {
    const fetchMock = renderImports({ overview: overviewWith(severalAccounts()) });
    const group = await screen.findByRole("group", { name: "Konten für diesen Abruf" });
    // Name des App-Kontos; die Bezeichnung der Bank nur, wo sie anders lautet.
    const savings = await within(group).findByRole("checkbox", { name: /^Tagesgeld/ });
    expect(savings).toBeChecked();
    expect(savings.closest("label")).toHaveTextContent("Sparkonto · DE•• •••• 5678");
    expect(savings.closest("label")).toHaveTextContent("noch nicht abgerufen");
    expect(within(group).getByRole("checkbox", { name: /^Girokonto/ })).toBeChecked();
    expect(within(group).getByRole("checkbox", { name: /^Kreditkarte/ })).toBeChecked();
    expect(within(group).queryByRole("checkbox", { name: /Depot/ })).toBeNull();
    expect(
      screen.getByText(/Täglich um 06:00 Uhr werden automatisch alle 3 Konten abgerufen\./),
    ).toHaveTextContent("1 weiteres Konto dieser Verbindung wird nicht abgerufen");

    await userEvent.click(screen.getByRole("button", { name: "Alle 3 Konten abrufen" }));
    await waitFor(() => expect(callsTo(fetchMock, "POST", /\/conn-1\/runs$/)).toHaveLength(1));
    expect(callsTo(fetchMock, "POST", /\/conn-1\/runs$/)[0]!.body).toEqual({ kind: "fetch" });
    // Waehrend des Abrufs steht die Auswahl fest.
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: /^Girokonto/ })).toBeDisabled(),
    );
  });

  it("sagt, wann zuletzt abgerufen wurde und wo finanzblick hinterherhängt", async () => {
    const several = severalAccounts();
    renderImports({
      overview: overviewWith({
        ...several,
        accounts: several.accounts.map((link) =>
          link.id === "link-3"
            ? {
                ...link,
                source_updated_at: "2026-12-06T21:00:00Z",
                source_warning: "finanzblick hat dieses Konto seit 06.12.2026 nicht aktualisiert.",
              }
            : { ...link, source_updated_at: "2026-12-09T10:00:00Z" },
        ),
        latest_run: bankRun({
          status_message: "16 mögliche Dubletten zum Prüfen unter Importe.",
          finished_at: "2026-12-09T11:44:49Z",
        }),
      }),
    });
    expect(await screen.findByText(/^Letzter Abruf: 09\.12\.2026/)).toBeInTheDocument();
    const group = await screen.findByRole("group", { name: "Konten für diesen Abruf" });
    const card = within(group)
      .getByRole("checkbox", { name: /^Kreditkarte/ })
      .closest("label");
    const behind = within(card as HTMLElement).getByText(/Stand bei finanzblick: .* – veraltet$/);
    expect(behind).toHaveClass("bank-warning");
    const giro = within(group)
      .getByRole("checkbox", { name: /^Girokonto/ })
      .closest("label");
    expect(within(giro as HTMLElement).getByText(/^Stand bei finanzblick: /)).not.toHaveClass(
      "bank-warning",
    );
  });

  it("ruft nur die gewählten Konten ab", async () => {
    const fetchMock = renderImports({ overview: overviewWith(severalAccounts()) });
    await userEvent.click(await screen.findByRole("checkbox", { name: /^Girokonto/ }));
    await userEvent.click(screen.getByRole("button", { name: "2 von 3 Konten abrufen" }));
    await waitFor(() => expect(callsTo(fetchMock, "POST", /\/conn-1\/runs$/)).toHaveLength(1));
    expect(callsTo(fetchMock, "POST", /\/conn-1\/runs$/)[0]!.body).toEqual({
      kind: "fetch",
      account_link_ids: ["link-2", "link-3"],
    });
  });

  it("startet ohne gewähltes Konto keinen Abruf", async () => {
    renderImports({ overview: overviewWith(severalAccounts()) });
    for (const name of [/^Girokonto/, /^Tagesgeld/, /^Kreditkarte/]) {
      await userEvent.click(await screen.findByRole("checkbox", { name }));
    }
    expect(screen.getByRole("button", { name: "Kein Konto gewählt" })).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: /^Kreditkarte/ }));
    expect(screen.getByRole("button", { name: "1 von 3 Konten abrufen" })).toBeEnabled();
  });

  it("zeigt bei einem einzigen Konto, was abgerufen wird – ohne Auswahl", async () => {
    renderImports({ overview: overviewWith(connection({ schedule_enabled: false })) });
    const list = await screen.findByRole("list", { name: "Wird abgerufen" });
    expect(within(list).getByText("Girokonto")).toBeInTheDocument();
    expect(within(list).getByText(/abgerufen bis 05\.12\.2026/)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/Täglich um/)).toBeNull();
    expect(screen.getByRole("button", { name: "Jetzt abrufen" })).toBeEnabled();
  });

  it("zeigt Betrachtern die Konten, aber weder Auswahl noch Abruf", async () => {
    renderImports({ role: "viewer", overview: overviewWith(severalAccounts()) });
    const list = await screen.findByRole("list", { name: "Wird abgerufen" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /abrufen/ })).toBeNull();
  });

  it("zeigt die Absage des Servers bei einer veralteten Auswahl", async () => {
    renderImports({
      overview: overviewWith(severalAccounts()),
      responder: (url, method) =>
        method === "POST" && url.endsWith("/runs")
          ? respond({ detail: "Mindestens ein gewähltes Konto ist nicht mehr eingerichtet." }, 409)
          : undefined,
    });
    await userEvent.click(await screen.findByRole("checkbox", { name: /^Tagesgeld/ }));
    await userEvent.click(screen.getByRole("button", { name: "2 von 3 Konten abrufen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Mindestens ein gewähltes Konto ist nicht mehr eingerichtet.",
    );
  });

  it("verweist ohne Verbindung auf die Einstellungen", async () => {
    renderImports({ overview: overviewWith() });
    const link = await screen.findByRole("link", { name: "Einstellungen › Bankverbindungen" });
    expect(link).toHaveAttribute("href", "/einstellungen?tab=bank");
  });

  it("zeigt nichts, wenn der Bankabruf auf dem Server abgeschaltet ist", async () => {
    const fetchMock = renderImports({
      overview: { available: false, unavailable_reason: "Nicht eingerichtet.", connections: [] },
    });
    await screen.findByRole("heading", { name: /Datei importieren/ });
    await waitFor(() =>
      expect(callsTo(fetchMock, "GET", /\/v1\/bank-connections$/)).toHaveLength(1),
    );
    expect(screen.queryByRole("heading", { name: "Bankabruf" })).toBeNull();
    expect(screen.queryByText("Nicht eingerichtet.")).toBeNull();
  });

  it("bleibt still, wenn die Abfrage scheitert", async () => {
    const fetchMock = renderImports({
      overview: null,
      responder: (url, method) =>
        method === "GET" && url.endsWith("/v1/bank-connections")
          ? respond({ detail: "Not Found" }, 404)
          : undefined,
    });
    await screen.findByRole("heading", { name: /Datei importieren/ });
    await waitFor(() =>
      expect(callsTo(fetchMock, "GET", /\/v1\/bank-connections$/)).toHaveLength(1),
    );
    expect(screen.queryByRole("heading", { name: "Bankabruf" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("fragt während eines Abrufs nach und lädt danach die Importliste neu", async () => {
    let overviewCalls = 0;
    const fetchMock = renderImports({
      overview: () => {
        overviewCalls += 1;
        return overviewWith(
          connection({
            latest_run:
              overviewCalls === 1
                ? bankRun({
                    status: "awaiting_tan",
                    status_message: "Wartet auf die Freigabe.",
                    tan_challenge: "Umsatzabruf bestätigen",
                    is_active: true,
                    finished_at: null,
                  })
                : bankRun(),
          }),
        );
      },
    });
    expect(await screen.findByText("Bitte in der Banking-App freigeben")).toBeInTheDocument();
    expect(screen.getByText("Umsatzabruf bestätigen")).toBeInTheDocument();
    const importListCalls = () => callsTo(fetchMock, "GET", /\/v1\/imports$/).length;
    await waitFor(() => expect(importListCalls()).toBeGreaterThan(0));
    const before = importListCalls();

    expect(
      await screen.findByText("3 neue Umsätze zur Prüfung.", undefined, { timeout: 6000 }),
    ).toBeInTheDocument();
    await waitFor(() => expect(importListCalls()).toBeGreaterThan(before));
    expect(screen.queryByText("Bitte in der Banking-App freigeben")).toBeNull();
  });

  it("öffnet den abgerufenen Lauf direkt zur Prüfung", async () => {
    // Die Importliste ist noch leer (Stand vor dem Abruf) - der Lauf muss
    // trotzdem aufgehen, er kommt dann aus GET /v1/imports/{id}.
    renderImports({
      overview: overviewWith(
        connection({
          accounts: [{ ...connection().accounts[0]!, open_import_run_id: "import-run-9" }],
          latest_run: bankRun(),
        }),
      ),
      responder: (url, method) =>
        method === "GET" && url.endsWith("/v1/imports/import-run-9")
          ? respond(bankImportRun)
          : undefined,
    });
    await userEvent.click(await screen.findByRole("button", { name: "Zur Prüfung" }));
    expect(
      await screen.findByRole("heading", { name: bankImportRun.filename }),
    ).toBeInTheDocument();
  });

  it("bietet nach einem Abruf einzelner Konten weiter die Prüfung der übrigen an", async () => {
    // Der letzte Abruf holte nur das Girokonto und fand nichts - der offene
    // Import des Sparkontos haengt nicht an diesem Abruf.
    const several = severalAccounts();
    renderImports({
      overview: overviewWith({
        ...several,
        accounts: several.accounts.map((link) =>
          link.id === "link-2" ? { ...link, open_import_run_id: "import-run-9" } : link,
        ),
        latest_run: bankRun({
          status_message: "Keine neuen Buchungen.",
          to_review: 0,
          accounts: [],
          account_link_ids: ["link-1"],
        }),
      }),
      responder: (url, method) =>
        method === "GET" && url.endsWith("/v1/imports/import-run-9")
          ? respond(bankImportRun)
          : undefined,
    });
    expect(await screen.findByText("Keine neuen Buchungen.")).toBeInTheDocument();
    expect(await screen.findByText("Abgerufen wurde nur: Girokonto")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Zur Prüfung" }));
    expect(
      await screen.findByRole("heading", { name: bankImportRun.filename }),
    ).toBeInTheDocument();
  });

  it("nennt nach einem gescheiterten Abruf einzelner Konten keine abgerufenen Konten", async () => {
    renderImports({
      overview: overviewWith({
        ...severalAccounts(),
        latest_run: bankRun({
          status: "failed",
          status_message: "Die Freigabe kam nicht rechtzeitig.",
          to_review: 0,
          accounts: [],
          account_link_ids: ["link-1"],
        }),
      }),
    });
    expect(await screen.findByText("Die Freigabe kam nicht rechtzeitig.")).toBeInTheDocument();
    expect(screen.queryByText(/Abgerufen wurde nur/)).not.toBeInTheDocument();
  });

  it("nennt das Konto am Knopf, wenn mehrere Importe zur Prüfung offen sind", async () => {
    const several = severalAccounts();
    renderImports({
      overview: overviewWith({
        ...several,
        accounts: several.accounts.map((link) =>
          link.id === "link-2" || link.id === "link-3"
            ? { ...link, open_import_run_id: `import-${link.id}` }
            : link,
        ),
      }),
    });
    expect(await screen.findByRole("button", { name: "Prüfen: Tagesgeld" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Prüfen: Kreditkarte" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Zur Prüfung" })).toBeNull();
  });

  it("kennzeichnet Bankabrufe in Historie und Prüfansicht", async () => {
    renderImports({
      overview: overviewWith(connection({ latest_run: bankRun() })),
      importRuns: [bankImportRun],
    });
    const review = await screen.findByRole("heading", { name: bankImportRun.filename });
    const heading = review.closest(".import-review-name") as HTMLElement;
    expect(within(heading).getByText("Bankabruf")).toHaveClass("import-source-badge");
    expect(within(heading).queryByText("2.0 KB")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /^Historie/ }));
    const table = await screen.findByRole("table");
    const row = within(table).getByText(bankImportRun.filename).closest("tr") as HTMLElement;
    expect(within(row).getByText("Bankabruf")).toHaveClass("import-source-badge");
  });
});
