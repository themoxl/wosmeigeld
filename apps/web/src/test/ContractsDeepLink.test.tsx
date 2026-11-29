import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../auth/AuthProvider";
import { HouseholdProvider } from "../household/HouseholdProvider";
import { ContractsPage } from "../pages/ContractsPage";

/**
 * Deep-Link /fixkosten?contract_id=<id> (docs/THEA.md 4.1): das
 * Vertragsdetail oeffnet direkt - auch fuer Einnahmen mit
 * `richtung=einnahmen` und auch fuer einen beendeten Vertrag, den die
 * Standardliste ausblendet. Eine fremde ID ergibt einen Hinweis.
 */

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

function contract(overrides: Record<string, unknown> = {}) {
  return {
    id: "contract-1",
    household_id: "household-1",
    name: "Musterfunk Festnetz",
    provider_label: "Musterfunk GmbH",
    contract_type: "telecom",
    payee_id: null,
    account_id: null,
    category_id: null,
    contract_key: null,
    contract_key_source: null,
    direction: "expense",
    amount_minor: 3995,
    frequency: "monthly",
    due_rule: "day_of_month",
    due_day: 20,
    next_due_date: "2026-08-20",
    first_seen_date: null,
    last_seen_date: null,
    tolerance_days: 4,
    tolerance_amount_minor: 0,
    status: "active",
    cancelled_on: null,
    ends_on: null,
    min_term_months: null,
    cancellation_period_days: null,
    installments_total: null,
    installments_paid: 0,
    source: "manual",
    detection_confidence: null,
    missed_periods: 0,
    last_matched_at: null,
    starts_on: null,
    renewal_term_months: null,
    provider_template_key: null,
    created_at: "2026-01-01T00:00:00Z",
    term_deadline: null,
    note: null,
    reserve_enabled: false,
    reserve_started_on: null,
    reserve_starting_amount_minor: 0,
    reserve_monthly_minor: 0,
    version: 1,
    ...overrides,
  };
}

const contracts = [
  contract(),
  contract({
    id: "contract-salary",
    name: "Gehalt Musterfirma",
    provider_label: "Musterfirma AG",
    contract_type: "income",
    direction: "income",
    amount_minor: 320000,
  }),
  contract({
    id: "contract-old",
    name: "Altes Zeitungsabo",
    contract_type: "subscription",
    status: "ended",
    ends_on: "2025-12-31",
  }),
];

const summary = {
  monthly_expense_minor: 3995,
  yearly_expense_minor: 47940,
  monthly_income_minor: 320000,
  yearly_income_minor: 3840000,
  monthly_net_minor: 316005,
  active_count: 2,
  paused_count: 0,
  cancelled_count: 0,
  ended_count: 1,
  by_type: [],
  by_category: [],
  upcoming: [],
  ending_soon: [],
  yearly_by_contract: [],
  term_deadlines: [],
};

const requests: string[] = [];

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderAt(path: string) {
  requests.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push(url);
      const json = (data: unknown) =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
      if (url.includes("/v1/me")) {
        return json({
          user_id: "user-1",
          display_name: null,
          language: "de",
          timezone: "Europe/Vienna",
          currency: "EUR",
          households: [{ household_id: "household-1", name: "Testhaushalt", role: "owner" }],
        });
      }
      if (url.includes("/v1/contracts/duplicate-suggestions")) {
        return json({ items: [], total: 0, truncated: false });
      }
      if (url.includes("/amount-history/evidence")) {
        return json({
          stages: [],
          transactions_outside_stages: [],
          stages_without_evidence: 0,
          assigned_transaction_count: 0,
        });
      }
      if (url.includes("/v1/contracts/summary")) return json(summary);
      if (url.includes("/v1/contracts/settings")) return json({ auto_end_after_missed: "3" });
      if (url.includes("/v1/contracts/income-summary")) {
        return json({
          generated_on: "2026-08-14",
          monthly_income_minor: 320000,
          monthly_fixed_minor: 100000,
          by_person: [],
          by_kind: [],
          trend: [],
        });
      }
      if (url.includes("/v1/contracts?") || url.endsWith("/v1/contracts")) {
        // Wie der Server: beendete Vertraege nur mit include_ended.
        const includeEnded =
          new URL(url, "http://localhost").searchParams.get("include_ended") === "true";
        return json(includeEnded ? contracts : contracts.filter((item) => item.status !== "ended"));
      }
      return json([]);
    }),
  );

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <AuthProvider>
          <HouseholdProvider>
            <ContractsPage />
          </HouseholdProvider>
        </AuthProvider>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const currentLocation = () => screen.getByTestId("location").textContent;

describe("Verträge: Deep-Link", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("öffnet mit ?contract_id= das Vertragsdetail auf der Übersicht", async () => {
    const user = userEvent.setup();
    renderAt("/fixkosten?contract_id=contract-1");

    const dialog = await screen.findByRole("dialog", { name: "Musterfunk Festnetz" });
    expect(within(dialog).getByRole("tab", { name: "Übersicht" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(currentLocation()).toBe("/fixkosten");
  });

  it("öffnet die Betragskorrektur in der Vertragsleiste und kehrt zum gewählten Register zurück", async () => {
    const user = userEvent.setup();
    renderAt("/fixkosten?contract_id=contract-1");

    const contractPanel = await screen.findByRole("dialog", { name: "Musterfunk Festnetz" });
    const historyTab = within(contractPanel).getByRole("tab", { name: "Betragsverlauf" });
    const trigger = within(contractPanel).getByRole("button", { name: "Betrag korrigieren" });
    await user.click(historyTab);
    await user.click(trigger);

    const amountPanel = screen.getByRole("dialog", { name: "Betrag korrigieren" });
    expect(amountPanel).toBe(contractPanel);
    expect(within(amountPanel).getByLabelText(/Neuer Betrag/)).toBeVisible();
    expect(within(amountPanel).getByLabelText(/Gültig ab/)).toBeVisible();
    await user.keyboard("{Escape}");

    expect(screen.getAllByRole("dialog")).toEqual([contractPanel]);
    expect(historyTab).toHaveAttribute("aria-selected", "true");
    expect(trigger).toHaveFocus();
  });

  it("öffnet einen Einnahmevertrag mit richtung=einnahmen und behält die Richtung", async () => {
    const user = userEvent.setup();
    renderAt("/fixkosten?richtung=einnahmen&contract_id=contract-salary");

    const dialog = await screen.findByRole("dialog", { name: "Gehalt Musterfirma" });
    expect(dialog).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(currentLocation()).toBe("/fixkosten?richtung=einnahmen");
  });

  it("öffnet auch einen beendeten Vertrag, den die Standardliste ausblendet", async () => {
    renderAt("/fixkosten?contract_id=contract-old");
    expect(await screen.findByRole("dialog", { name: "Altes Zeitungsabo" })).toBeInTheDocument();
    expect(requests.some((url) => url.includes("include_ended=true"))).toBe(true);
  });

  it("zeigt bei unbekanntem Vertrag einen Hinweis statt einer Fehlerseite", async () => {
    const user = userEvent.setup();
    renderAt("/fixkosten?contract_id=fremd");

    expect(
      await screen.findByText(/Der verlinkte Vertrag wurde nicht gefunden/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Hinweis ausblenden" }));
    expect(screen.queryByText(/wurde nicht gefunden/)).not.toBeInTheDocument();
    expect(currentLocation()).toBe("/fixkosten");
  });
});
