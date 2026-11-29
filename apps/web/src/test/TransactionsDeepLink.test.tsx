import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../auth/AuthProvider";
import { HouseholdProvider } from "../household/HouseholdProvider";
import { TransactionsPage } from "../pages/TransactionsPage";

/**
 * Deep-Link /buchungen?transaction_id=<id> (docs/THEA.md 4.1): die Buchung
 * oeffnet im Bearbeitungsdialog - auch ausserhalb der geladenen Zeilen - und
 * bleibt in der Liste markiert. Eine fremde ID ergibt einen Hinweis.
 */

const authState = vi.hoisted(() => ({
  session: {
    access_token: "test-access-token",
    user: { id: "user-1", email: "test@example.com" },
  },
}));

// Wie in TransactionsPage.test.tsx: jsdom hat kein Layout, react-virtual
// meldet dort keine sichtbaren Zeilen. Der Stub gibt alle Zeilen frei.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({
    count,
    getItemKey,
  }: {
    count: number;
    getItemKey?: (index: number) => string | number;
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_unused, index) => ({
        index,
        key: getItemKey ? getItemKey(index) : index,
        start: index * 40,
        end: (index + 1) * 40,
        size: 40,
      })),
    getTotalSize: () => count * 40,
    measureElement: () => undefined,
    scrollToIndex: () => undefined,
  }),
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

function makeTransaction(overrides: Record<string, unknown>) {
  return {
    id: "tx-x",
    account_id: "acc-1",
    booked_date: "2026-07-01",
    value_date: null,
    amount_minor: -1000,
    currency: "EUR",
    payee_label: null,
    note: null,
    status: "booked",
    is_transfer: false,
    is_archived: false,
    version: 1,
    category_id: null,
    is_split: false,
    ...overrides,
  };
}

const transactions = [
  makeTransaction({ id: "tx-1", payee_label: "Nordlicht Bäckerei", amount_minor: -2500 }),
  makeTransaction({ id: "tx-2", payee_label: "Südwind Tankstelle", amount_minor: -12000 }),
];

// Liegt bewusst NICHT in der geladenen Liste (z. B. aelter als die 200
// juengsten Zeilen) - der Dialog muss sie trotzdem zeigen.
const olderTransaction = makeTransaction({
  id: "tx-alt",
  booked_date: "2024-01-15",
  payee_label: "Barmenia Erstattung",
  amount_minor: 18000,
  splits: [],
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderAt(path: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (data: unknown) =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
      const missing = () =>
        Promise.resolve({
          ok: false,
          status: 404,
          text: () => Promise.resolve(JSON.stringify({ detail: "transaction_not_found" })),
          json: () => Promise.resolve({ detail: "transaction_not_found" }),
        });
      const pathname = new URL(url, "http://localhost").pathname;

      if (pathname.endsWith("/v1/me")) return json(meResponse);
      if (pathname.endsWith("/v1/accounts"))
        return json([
          { id: "acc-1", name: "Girokonto", account_type: "checking", currency: "EUR" },
        ]);
      if (pathname.includes("/v1/categories/catalog")) return json({ groups: [] });
      if (pathname.includes("/v1/categories")) return json([]);
      if (pathname.includes("/v1/goals")) return json([]);
      if (pathname.includes("/v1/reimbursements/marks")) return json([]);
      if (pathname.endsWith("/v1/documents"))
        return json({ items: [], total: 0, limit: 50, offset: 0 });
      if (pathname.endsWith("/v1/transactions")) return json(transactions);
      const detail = pathname.match(/\/v1\/transactions\/([^/]+)$/);
      if (detail) {
        const id = decodeURIComponent(detail[1] ?? "");
        const found = [...transactions, olderTransaction].find((tx) => tx.id === id);
        return found ? json({ splits: [], ...found }) : missing();
      }
      if (pathname.includes("/provenance")) return missing();
      return json([]);
    }),
  );

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <AuthProvider>
          <HouseholdProvider>
            <TransactionsPage />
          </HouseholdProvider>
        </AuthProvider>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const currentLocation = () => screen.getByTestId("location").textContent;

describe("Buchungen: Deep-Link", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("laedt direkt an der Buchung nur ihre Dokumente", async () => {
    renderAt("/buchungen?transaction_id=tx-alt");
    const dialog = await screen.findByRole("dialog", { name: "Buchung bearbeiten" });
    expect(within(dialog).getByRole("heading", { name: "Dokumente" })).toBeInTheDocument();
    await waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.some(([url]) => {
          const parsed = new URL(String(url), "http://localhost");
          return (
            parsed.pathname.endsWith("/v1/documents") &&
            parsed.searchParams.get("entity_type") === "transaction" &&
            parsed.searchParams.get("entity_id") === "tx-alt"
          );
        }),
      ).toBe(true),
    );
  });

  it("öffnet die Buchung, markiert ihre Zeile und räumt den Parameter beim Schließen auf", async () => {
    const user = userEvent.setup();
    renderAt("/buchungen?transaction_id=tx-2");

    const dialog = await screen.findByRole("dialog", { name: "Buchung bearbeiten" });
    expect(within(dialog).getByDisplayValue("Südwind Tankstelle")).toBeInTheDocument();
    const row = await screen.findByRole("row", { name: /Südwind Tankstelle/ });
    expect(row).toHaveClass("txn-tr--linked");
    expect(row).toHaveAttribute("aria-current", "true");

    await user.click(within(dialog).getByRole("button", { name: "Abbrechen" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(currentLocation()).toBe("/buchungen");
    // Die Markierung bleibt: man sieht, wo die Buchung in der Liste steht.
    expect(row).toHaveClass("txn-tr--linked");
  });

  it("öffnet auch eine Buchung außerhalb der geladenen Zeilen", async () => {
    renderAt("/buchungen?transaction_id=tx-alt");

    const dialog = await screen.findByRole("dialog", { name: "Buchung bearbeiten" });
    expect(within(dialog).getByDisplayValue("Barmenia Erstattung")).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue("2024-01-15")).toBeInTheDocument();
  });

  it("zeigt bei unbekannter Buchung einen Hinweis statt einer Fehlerseite", async () => {
    const user = userEvent.setup();
    renderAt("/buchungen?transaction_id=fremd");

    expect(
      await screen.findByText(/Die verlinkte Buchung wurde nicht gefunden/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Alle Buchungen" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Hinweis ausblenden" }));
    expect(screen.queryByText(/wurde nicht gefunden/)).not.toBeInTheDocument();
    expect(currentLocation()).toBe("/buchungen");
  });
});
