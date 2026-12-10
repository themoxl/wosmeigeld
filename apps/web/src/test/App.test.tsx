import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "../App";
import { AuthProvider } from "../auth/AuthProvider";
import { HouseholdProvider } from "../household/HouseholdProvider";
import { navGroups, navItems } from "../nav";

const authState = vi.hoisted(() => ({
  session: null as { access_token: string; user: { id: string; email: string } } | null,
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

const fakeSession = {
  access_token: "test-access-token",
  user: { id: "user-1", email: "test@example.com" },
};

const meResponse = {
  user_id: "user-1",
  display_name: null,
  language: "de",
  timezone: "Europe/Vienna",
  currency: "EUR",
  households: [{ household_id: "household-1", name: "Testhaushalt", role: "owner" }],
};

function renderApp(initialPath = "/", households = meResponse.households) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      // endsWith statt includes: "/v1/me" ist sonst ein Praefix-Substring von
      // "/v1/meal-weeks" und wuerde dessen Requests faelschlich abfangen.
      if (url.endsWith("/v1/me")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ ...meResponse, households }),
        });
      }
      if (url.includes("/v1/reports/overview")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              current_year: 2026,
              current_month: 8,
              total_income_minor: 0,
              total_expense_minor: 0,
              net_savings_minor: 0,
              savings_rate_percent: 0,
              budget_remaining_minor: 0,
              open_review_count: 0,
              top_expense_categories: [],
              cashflow_last_6_months: [],
            }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    }),
  );

  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <AuthProvider>
          <HouseholdProvider>
            <App />
          </HouseholdProvider>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("App-Shell", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    authState.session = null;
    window.localStorage.removeItem("assistant.pill.visible");
  });

  it("öffnet die globale Suche per Strg+K und schließt sie per Escape", async () => {
    authState.session = fakeSession;
    renderApp("/");
    await screen.findByRole("heading", { name: "Übersicht" });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Alles suchen" });
    expect(within(dialog).getByLabelText("Suchbegriff")).toHaveFocus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Alles suchen" })).toBeNull();
  });

  it("zeigt die Sidebar-Navigation und die Übersicht-Seite fuer angemeldete Nutzer", async () => {
    authState.session = fakeSession;
    renderApp("/");

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Übersicht" })).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: "Budget" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Einstellungen" })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("Einnahmen")).toBeInTheDocument();
    });
  });

  it("gruppiert alle 27 Ziele und führt Thea und Einstellungen einzeln", async () => {
    authState.session = fakeSession;
    renderApp("/");

    const nav = await screen.findByRole("navigation", { name: "Hauptnavigation" });

    // Jede Gruppe ist als echte Struktur ausgezeichnet: Ueberschrift plus
    // darueber benannte Liste.
    expect(navGroups).toHaveLength(7);
    navGroups.forEach((group) => {
      expect(within(nav).getByRole("heading", { name: group.label })).toBeInTheDocument();
      const list = within(nav).getByRole("list", { name: group.label });
      expect(within(list).getAllByRole("link")).toHaveLength(group.items.length);
    });

    // Regressionsschutz: die Umstrukturierung darf kein Navigationsziel
    // verlieren oder eine URL veraendern. 23 seit den Versicherungen
    // (/versicherungen in der Gruppe "Planung", neben den Vertraegen), 24 seit
    // dem KI-Assistenten (/assistent in der Gruppe "Überblick"), 25 seit den
    // Dokumenten (/dokumente in der Gruppe "Planung"), 26 seit den Notizen
    // (/notizen in der Gruppe "Überblick"), 27 seit den offenen Zahlungen
    // (/zahlungen in der Gruppe "Geld", nach den Erstattungen).
    expect(navItems).toHaveLength(27);
    const hrefs = within(nav)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(hrefs).toHaveLength(27);
    navItems.forEach((item) => {
      expect(hrefs).toContain(item.path);
      expect(within(nav).getByRole("link", { name: item.label })).toBeInTheDocument();
    });
    expect(within(nav).getByRole("link", { name: "Sparen & Wünsche" })).toHaveAttribute(
      "href",
      "/sparen",
    );

    const money = within(nav).getByRole("list", { name: "Geld" });
    expect(
      within(money)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/buchungen", "/explorer", "/konten", "/erstattungen", "/zahlungen"]);

    const archive = within(nav).getByRole("list", { name: "Ablage & Import" });
    expect(
      within(archive)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Dokumente", "Importe"]);
    const dataManagement = within(nav).getByRole("list", { name: "Datenverwaltung" });
    expect(
      within(dataManagement)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Regeln", "Kategorien", "Datenbank"]);
    expect(within(nav).getByRole("link", { name: "Thea" }).closest("section")).toBeNull();
    expect(within(nav).getByRole("link", { name: "Einstellungen" }).closest("section")).toBeNull();

    // Der aktive Eintrag bleibt erkennbar hervorgehoben.
    const activeLink = within(nav).getByRole("link", { name: "Übersicht" });
    expect(activeLink).toHaveAttribute("aria-current", "page");
    expect(activeLink.className).toContain("sidebar-link--active");

    fireEvent.change(screen.getByRole("textbox", { name: "Navigation filtern" }), {
      target: { value: "einstell" },
    });
    expect(within(nav).getAllByRole("link")).toHaveLength(1);
    expect(within(nav).getByRole("link", { name: "Einstellungen" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Filter zurücksetzen" }));
    expect(within(nav).getAllByRole("link")).toHaveLength(27);
  });

  it("ordnet Vorhaben und Förderungen einer eigenen Navigationsgruppe zu", () => {
    const vorhaben = navGroups.find((group) => group.id === "vorhaben");
    const zieleVermoegen = navGroups.find((group) => group.id === "ziele-vermoegen");

    expect(vorhaben?.items.map((item) => item.path)).toEqual(["/vorhaben", "/foerderungen"]);
    expect(zieleVermoegen?.items.map((item) => item.path)).not.toContain("/vorhaben");
    expect(zieleVermoegen?.items.map((item) => item.path)).not.toContain("/foerderungen");
  });

  it("zeigt die Lebensmittelplanung statt einer Platzhalterseite", async () => {
    authState.session = fakeSession;
    renderApp("/lebensmittel");

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Lebensmittel" })).toBeInTheDocument();
    });
    // Ohne geplante Woche steht die laufende Kalenderwoche bereits in der
    // Navigation und laesst sich mit einem Klick anlegen - kein Dialog noetig.
    // Die Ueberschrift nennt den Zeitraum, der vom heutigen Datum abhaengt.
    expect(
      await screen.findByRole("heading", { name: /ist noch nicht geplant$/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Diese Woche planen" })).toBeInTheDocument();
  });

  it.each([
    ["/sparziele", "Spartöpfe"],
    ["/wunschliste", "Wünsche"],
  ])("leitet den Legacy-Einstieg %s auf den passenden gemeinsamen Tab", async (path, tab) => {
    authState.session = fakeSession;
    renderApp(path);

    expect(await screen.findByRole("heading", { name: "Sparen & Wünsche" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: tab })).toHaveAttribute("aria-current", "page");
  });

  it("leitet nicht angemeldete Nutzer zur Login-Seite um", async () => {
    authState.session = null;
    renderApp("/");

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Anmelden" })).toBeInTheDocument();
    });
  });

  it("oeffnet Thea per ?assistent=, laesst sie die Navigation ueberstehen und schaltet ueber Pille und Alt+T", async () => {
    authState.session = fakeSession;
    renderApp("/?assistent=");

    const panel = await screen.findByTestId("assistant-panel");
    expect(panel).toHaveAccessibleName("Thea");
    expect(document.querySelector(".app-shell")).toHaveClass("app-shell--assistant-open");
    // Bei offenem Panel steht die Pille nicht da (Kopf und × uebernehmen).
    expect(screen.queryByTestId("assistant-toggle")).not.toBeInTheDocument();
    fireEvent.change(within(panel).getByRole("textbox", { name: "Frage an Thea" }), {
      target: { value: "Was steht im Dezember an?" },
    });

    // Das Feld liegt ausserhalb von <Outlet>: ein Seitenwechsel laesst es stehen.
    const nav = screen.getByRole("navigation", { name: "Hauptnavigation" });
    fireEvent.click(within(nav).getByRole("link", { name: "Lebensmittel" }));
    expect(await screen.findByRole("heading", { name: "Lebensmittel" })).toBeInTheDocument();
    expect(screen.getByTestId("assistant-panel")).toBe(panel);
    expect(within(panel).getByRole("textbox", { name: "Frage an Thea" })).toHaveValue(
      "Was steht im Dezember an?",
    );

    fireEvent.click(within(panel).getByRole("button", { name: "Thea schließen" }));
    expect(panel).not.toBeVisible();
    expect(document.querySelector(".app-shell")).not.toHaveClass("app-shell--assistant-open");

    // Die Pille ist der einzige Einstieg - kein "KI fragen" mehr daneben.
    const pill = screen.getByTestId("assistant-toggle");
    expect(pill).toHaveAccessibleName("Thea");
    expect(pill).toHaveAttribute("aria-keyshortcuts", "Alt+T");
    expect(screen.queryByText("KI fragen")).not.toBeInTheDocument();
    fireEvent.click(pill);
    expect(panel).toBeVisible();
    expect(within(panel).getByRole("textbox", { name: "Frage an Thea" })).toHaveValue(
      "Was steht im Dezember an?",
    );

    fireEvent.keyDown(window, { key: "t", code: "KeyT", altKey: true });
    expect(panel).not.toBeVisible();
    fireEvent.keyDown(window, { key: "t", code: "KeyT", altKey: true });
    expect(panel).toBeVisible();

    fireEvent.click(within(panel).getByRole("link", { name: "Chatseite öffnen" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Thea" })).toBeInTheDocument();
    expect(panel).not.toBeVisible();
    expect(screen.getAllByRole("textbox", { name: "Frage an Thea" })).toHaveLength(1);

    fireEvent.click(within(nav).getByRole("link", { name: "Lebensmittel" }));
    expect(panel).toBeVisible();
    expect(within(panel).getByRole("textbox", { name: "Frage an Thea" })).toHaveValue(
      "Was steht im Dezember an?",
    );
  });

  it("verwirft Theas offenen Arbeitsplatz beim Wechsel des Haushalts", async () => {
    authState.session = fakeSession;
    renderApp("/?assistent=", [
      ...meResponse.households,
      { household_id: "household-2", name: "Zweiter Haushalt", role: "owner" },
    ]);

    const panel = await screen.findByTestId("assistant-panel");
    fireEvent.change(within(panel).getByRole("textbox", { name: "Frage an Thea" }), {
      target: { value: "Privater Entwurf" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Haushalt wechseln" }), {
      target: { value: "household-2" },
    });
    expect(panel).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("assistant-toggle"));
    expect(screen.getByRole("textbox", { name: "Frage an Thea" })).toHaveValue("");
    window.localStorage.removeItem("finanzplaner:web:household-id");
  });

  it("merkt sich die Sichtbarkeit der Thea-Pille und lässt den Chat erreichbar", async () => {
    authState.session = fakeSession;
    const app = renderApp("/");

    const pillSwitch = await screen.findByRole("switch", { name: "Thea-Pille anzeigen" });
    expect(pillSwitch).toBeChecked();
    expect(screen.getByTestId("assistant-toggle")).toBeInTheDocument();

    fireEvent.click(pillSwitch);
    expect(pillSwitch).not.toBeChecked();
    expect(screen.queryByTestId("assistant-toggle")).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "t", code: "KeyT", altKey: true });
    const panel = await screen.findByTestId("assistant-panel");
    expect(panel).toBeVisible();
    fireEvent.click(within(panel).getByRole("button", { name: "Thea schließen" }));
    expect(screen.queryByTestId("assistant-toggle")).not.toBeInTheDocument();

    app.unmount();
    renderApp("/lebensmittel");
    const restoredSwitch = await screen.findByRole("switch", { name: "Thea-Pille anzeigen" });
    expect(restoredSwitch).not.toBeChecked();
    expect(screen.queryByTestId("assistant-toggle")).not.toBeInTheDocument();

    fireEvent.click(restoredSwitch);
    expect(restoredSwitch).toBeChecked();
    expect(screen.getByTestId("assistant-toggle")).toBeInTheDocument();
  });
});
