import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../auth/AuthProvider";
import { HouseholdProvider } from "../household/HouseholdProvider";
import { OverviewPage } from "../pages/OverviewPage";

// Vorhaben-Uebersichtskarte
// mit aktiven Vorhaben, naechster grosser Zahlung, gesicherter Luecke und
// wichtigster Warnung. Eigener Endpunkt (`/v1/projects/dashboard-summary`),
// eigene Kennzahlenreihe unter den Fixkosten - nicht vermischt mit den
// Ist-Kennzahlen des Berichts oben (siehe Kommentar in OverviewPage.tsx).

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

const meResponse = {
  user_id: "user-1",
  display_name: null,
  language: "de",
  timezone: "Europe/Vienna",
  currency: "EUR",
  households: [{ household_id: "household-1", name: "Testhaushalt", role: "owner" }],
};

const overviewReport = {
  current_year: 2026,
  current_month: 8,
  total_income_minor: 400000,
  total_expense_minor: 250000,
  net_savings_minor: 150000,
  savings_rate_percent: 37.5,
  budget_remaining_minor: 50000,
  open_review_count: 0,
  top_expense_categories: [],
  cashflow_last_6_months: [],
};

function renderOverviewPage(dashboardSummary: unknown, reminders: unknown = []) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/me")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(meResponse) });
      }
      if (url.includes("/v1/reports/overview")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(overviewReport),
        });
      }
      if (url.includes("/v1/projects/dashboard-summary")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(dashboardSummary),
        });
      }
      if (url.includes("/v1/documents/reminders")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(reminders) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    }),
  );

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AuthProvider>
          <HouseholdProvider>
            <OverviewPage />
          </HouseholdProvider>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("OverviewPage – Vorhaben-Uebersichtskarte", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("zeigt nur offene Dokumentenfristen kompakt und verlinkt bis zur Fundseite", async () => {
    renderOverviewPage([], {
      total: 5,
      overdue_count: 1,
      today: "2026-11-29",
      items: [
        {
          id: "r1",
          document_id: "doc-a",
          document_title: "Vertrag A",
          title: "Kündigen",
          due_on: "2026-11-28",
          source_page: 450,
        },
        {
          id: "r2",
          document_id: "doc-b",
          document_title: "Beleg B",
          title: "Einreichen",
          due_on: "2026-12-02",
          source_page: null,
        },
        {
          id: "r3",
          document_id: "doc-c",
          document_title: "Rechnung C",
          title: "Zahlen",
          due_on: "2026-12-03",
          source_page: 1,
        },
      ],
    });
    expect(
      await screen.findByRole("region", { name: "Dokumenten-Wiedervorlage" }),
    ).toBeInTheDocument();
    expect(screen.getByText("5 offen")).toBeInTheDocument();
    expect(screen.getByText("1 überfällig")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Kündigen.*Seite 450/ })).toHaveAttribute(
      "href",
      "/dokumente?document_id=doc-a&page=450",
    );
    expect(screen.getByRole("link", { name: /Einreichen.*Beleg B/ })).toHaveAttribute(
      "href",
      "/dokumente?document_id=doc-b",
    );
    expect(screen.getByText("2 weitere offene Erinnerungen im DMS.")).toBeInTheDocument();
    const reminderRequest = vi
      .mocked(fetch)
      .mock.calls.find(([input]) => String(input).includes("/v1/documents/reminders"));
    expect(reminderRequest).toBeDefined();
    const query = new URL(String(reminderRequest![0]), "http://test.local").searchParams;
    expect(query.get("status")).toBe("open");
    expect(query.get("limit")).toBe("3");
    expect(query.has("until")).toBe(true);
    expect(reminderRequest![1]?.method ?? "GET").toBe("GET");
  });

  it("lässt die Wiedervorlage bei leerer oder älterer API-Antwort weg", async () => {
    renderOverviewPage([], { total: 0, overdue_count: 0, items: [] });
    await screen.findByText("Budgetrest");
    await waitFor(() =>
      expect(
        vi
          .mocked(fetch)
          .mock.calls.some(([input]) => String(input).includes("/v1/documents/reminders")),
      ).toBe(true),
    );
    expect(
      screen.queryByRole("region", { name: "Dokumenten-Wiedervorlage" }),
    ).not.toBeInTheDocument();
  });

  it("zeigt aktive Vorhaben, naechste Zahlung, gesicherte Luecke und wichtigste Warnung", async () => {
    renderOverviewPage({
      active_project_count: 2,
      next_payment: {
        project_id: "project-b",
        project_name: "Fenster",
        cost_item_name: "Fenstereinbau",
        due_on: "2027-02-01",
        amount_minor: 3000000,
      },
      total_secured_gap_minor: 20000000,
      top_warning: {
        project_id: "project-a",
        project_name: "Rohbau",
        code: "secured_funding_gap",
      },
    });

    await waitFor(() => {
      expect(screen.getByText("Aktive Vorhaben")).toBeInTheDocument();
    });
    expect(screen.getByText("2")).toBeInTheDocument();

    expect(screen.getByText("Nächste große Zahlung")).toBeInTheDocument();
    expect(screen.getByText("30.000,00 €")).toBeInTheDocument();
    expect(screen.getByText(/Fenster.*Fenstereinbau.*2027-02-01/)).toBeInTheDocument();

    expect(screen.getByText("Gesicherte Lücke")).toBeInTheDocument();
    expect(screen.getByText("200.000,00 €")).toBeInTheDocument();

    expect(screen.getByText("Wichtigste Warnung")).toBeInTheDocument();
    expect(
      screen.getByText("Gesicherte Finanzierung deckt die Projektkosten noch nicht."),
    ).toBeInTheDocument();
    expect(screen.getByText("Rohbau")).toBeInTheDocument();
  });

  it("zeigt Platzhalter, wenn es keine offene Zahlung oder Warnung gibt", async () => {
    renderOverviewPage({
      active_project_count: 0,
      next_payment: null,
      total_secured_gap_minor: 0,
      top_warning: null,
    });

    await waitFor(() => {
      expect(screen.getByText("Aktive Vorhaben")).toBeInTheDocument();
    });
    expect(screen.getByText("Keine geplante Zahlung offen")).toBeInTheDocument();
    expect(screen.getByText("Keine offenen Warnungen")).toBeInTheDocument();
  });

  it("blendet die Vorhabenkarte defensiv aus, wenn die Antwort keine gueltigen Kennzahlen enthaelt", async () => {
    // Wie hasFixedCostsFields: eine leere/veraltete Antwort darf die Seite
    // nicht mit undefined-Zugriffen abschiessen, sondern die Karte faellt
    // einfach weg. Der Standard-Mock liefert fuer unbekannte Endpunkte "[]".
    renderOverviewPage([]);

    await waitFor(() => {
      expect(screen.getByText("Einnahmen")).toBeInTheDocument();
    });
    expect(screen.queryByText("Aktive Vorhaben")).not.toBeInTheDocument();
  });
});
