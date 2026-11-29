import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { listAccounts, listReconciliations } from "../lib/api";
import type { Account } from "../lib/types";
import { AccountsPage } from "../pages/AccountsPage";

const scope = vi.hoisted(() => ({ householdId: "first", role: "owner" }));

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token", session: { user: { id: "user-1" } } }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: scope.householdId,
    selectedHousehold: { role: scope.role },
    dateFormat: "de",
  }),
}));

vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  listAccounts: vi.fn(),
  listReconciliations: vi.fn(),
}));

const account = {
  id: "account-1",
  name: "Girokonto",
  account_type: "checking",
  institution: null,
  currency: "EUR",
  on_budget: true,
  opening_balance_minor: 0,
  opening_balance_date: null,
  is_closed: false,
} satisfies Account;

describe("Konten", () => {
  it("öffnet die Abstimmung für das gewählte Konto und räumt sie beim Haushaltswechsel auf", async () => {
    scope.householdId = "first";
    scope.role = "owner";
    const savings = { ...account, id: "account-2", name: "Tagesgeld" };
    vi.mocked(listAccounts).mockImplementation(async (_token, householdId) =>
      householdId === "first" ? [account, savings] : [{ ...savings, name: "Gemeinschaftskonto" }],
    );
    vi.mocked(listReconciliations).mockImplementation(async (_token, householdId, accountId) =>
      householdId === "first"
        ? [
            {
              id: "reconciliation-1",
              account_id: accountId,
              as_of_date: "2026-11-12",
              statement_balance_minor: 10000,
              computed_balance_minor: 10000,
              difference_minor: 0,
              status: "completed",
            },
          ]
        : [],
    );
    const queryClient = new QueryClient();
    const page = () => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AccountsPage />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(page());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Tagesgeld abstimmen" }));
    const panel = screen.getByRole("dialog", { name: "Konto abstimmen" });
    expect(within(panel).getByLabelText("Konto", { exact: true })).toHaveValue(savings.id);
    expect(await within(panel).findByText("12.11.2026")).toBeVisible();
    await user.type(within(panel).getByLabelText("Kontoauszugssaldo"), "100,00");

    scope.householdId = "second";
    scope.role = "viewer";
    view.rerender(page());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Neues Konto" })).toBeNull();
    await user.click(
      await screen.findByRole("button", { name: "Abstimmungen für Gemeinschaftskonto" }),
    );
    const history = screen.getByRole("dialog", { name: "Kontoabstimmungen" });
    expect(await within(history).findByText("Noch keine Abstimmung vorhanden.")).toBeVisible();
    expect(within(history).queryByLabelText("Kontoauszugssaldo")).toBeNull();
    expect(listReconciliations).toHaveBeenNthCalledWith(1, "test-token", "first", savings.id);
    expect(listReconciliations).toHaveBeenNthCalledWith(2, "test-token", "second", savings.id);
  });
  it("öffnet ein exaktes Konto per Suchverweis auch für Betrachter", async () => {
    scope.householdId = "first";
    scope.role = "viewer";
    vi.mocked(listAccounts).mockResolvedValue([account]);
    vi.mocked(listReconciliations).mockResolvedValue([]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/konten?account_id=account-1"]}>
          <AccountsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const history = await screen.findByRole("dialog", { name: "Kontoabstimmungen" });
    expect(within(history).getByLabelText("Konto", { exact: true })).toHaveValue(account.id);
    expect(within(history).queryByLabelText("Kontoauszugssaldo")).toBeNull();
  });
});
