import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../auth/AuthProvider";
import { HouseholdProvider } from "../household/HouseholdProvider";
import { ContractsPage } from "../pages/ContractsPage";

/**
 * Abschnitt "Dokumente" im Vertragsdetail (Haushalts-DMS, docs/THEA.md 4.5):
 * verknuepfte Dokumente listen und oeffnen, eine Datei hochladen und gleich
 * verknuepfen, ein vorhandenes Dokument verknuepfen.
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

const contract = {
  id: "contract-miete",
  household_id: "household-1",
  name: "Wohnungsmiete",
  provider_label: "Hausverwaltung Nord",
  contract_type: "rent",
  payee_id: null,
  account_id: null,
  category_id: null,
  contract_key: null,
  contract_key_source: null,
  direction: "expense",
  amount_minor: 95000,
  frequency: "monthly",
  due_rule: "day_of_month",
  due_day: 1,
  next_due_date: "2026-12-01",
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
};

function documentItem(overrides: Record<string, unknown>) {
  return {
    id: "doc-x",
    title: "Dokument",
    doc_type: "contract",
    doc_type_source: "rule",
    original_filename: "dokument.pdf",
    mime_type: "application/pdf",
    size_bytes: 1000,
    sha256: "sha",
    page_count: 1,
    status: "ready",
    error: null,
    document_date: null,
    notes: null,
    supersedes_id: null,
    uploaded_by: null,
    processed_at: null,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    is_superseded: false,
    link_count: 0,
    ...overrides,
  };
}

interface Call {
  method: string;
  path: string;
  search: URLSearchParams;
  body: BodyInit | null | undefined;
}

let calls: Call[] = [];
let linked: ReturnType<typeof documentItem>[] = [];

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderContract() {
  calls = [];
  linked = [
    documentItem({
      id: "doc-mietvertrag",
      title: "Mietvertrag 2024",
      document_date: "2024-03-01",
      link_count: 1,
    }),
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://test.local",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname, search: url.searchParams, body: init?.body });
      const json = (data: unknown, status = 200) =>
        Promise.resolve({
          ok: status < 400,
          status,
          json: () => Promise.resolve(data),
          text: () => Promise.resolve(JSON.stringify(data)),
        });
      const path = url.pathname;
      if (path.endsWith("/v1/me")) {
        return json({
          user_id: "user-1",
          display_name: null,
          language: "de",
          timezone: "Europe/Vienna",
          currency: "EUR",
          households: [{ household_id: "household-1", name: "Testhaushalt", role: "owner" }],
        });
      }
      if (path === "/v1/documents" && method === "GET") {
        if (url.searchParams.get("entity_type") === "contract") {
          return json({ items: linked, total: linked.length, limit: 50, offset: 0 });
        }
        const items = [
          documentItem({ id: "doc-nachtrag", title: "Nachtrag Staffelmiete" }),
          ...linked,
        ];
        return json({ items, total: items.length, limit: 10, offset: 0 });
      }
      if (path === "/v1/documents" && method === "POST") {
        const form = init?.body as FormData;
        const created = {
          ...documentItem({
            id: "doc-hochgeladen",
            title: "Uebergabeprotokoll",
            status: "pending",
            link_count: 1,
          }),
          links: [],
          duplicates: [],
          superseded_by: [],
          pages: [],
        };
        if (form.get("entity_type") === "contract") linked = [...linked, created];
        return json({ document: created, duplicate: false, duplicates: [] }, 201);
      }
      const linkMatch = path.match(/^\/v1\/documents\/([^/]+)\/links$/);
      if (linkMatch && method === "POST") {
        const id = linkMatch[1] ?? "";
        linked = [...linked, documentItem({ id, title: "Nachtrag Staffelmiete", link_count: 1 })];
        return json(
          {
            id: "link-neu",
            document_id: id,
            entity_type: "contract",
            entity_id: "contract-miete",
            role: null,
            entity_label: "Wohnungsmiete",
            created_by: "user-1",
            created_at: "2026-11-28T10:00:00Z",
          },
          201,
        );
      }
      if (path === "/v1/contracts/contract-miete/document-check") {
        return json({
          contract_id: "contract-miete",
          contract_name: "Wohnungsmiete",
          direction: "expense",
          checked_on: "2026-11-28",
          main_document_id: null,
          documents: [],
          bank: { stages: [], transaction_count: 0, first_booked_on: null, last_booked_on: null },
          fields: [
            {
              field: "amount_minor",
              document: { value: null, document_id: null, confirmed: null, evidence: null },
              contract: { value: 95000 },
              bank: { value: null, since: null },
              status: "unknown",
              note: null,
            },
          ],
          findings: [
            {
              code: "no_document",
              message: "Kein Vertragsdokument verknüpft.",
              document_id: null,
              document_minor: null,
              bank_minor: null,
              since: null,
              deadline_on: null,
              term_ends_on: null,
              days_left: null,
            },
          ],
        });
      }
      if (path.includes("/v1/contracts/duplicate-suggestions")) {
        return json({ items: [], total: 0, truncated: false });
      }
      if (path.includes("/v1/contracts/summary")) {
        return json({
          monthly_expense_minor: 95000,
          yearly_expense_minor: 1140000,
          monthly_income_minor: 0,
          yearly_income_minor: 0,
          monthly_net_minor: -95000,
          active_count: 1,
          paused_count: 0,
          cancelled_count: 0,
          ended_count: 0,
          by_type: [],
          by_category: [],
          upcoming: [],
          ending_soon: [],
          yearly_by_contract: [],
          term_deadlines: [],
        });
      }
      if (path.includes("/v1/contracts/settings")) return json({ auto_end_after_missed: "3" });
      if (path === "/v1/contracts") return json([contract]);
      return json([]);
    }),
  );

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/fixkosten?contract_id=contract-miete"]}>
        <AuthProvider>
          <HouseholdProvider>
            <Routes>
              <Route path="/fixkosten" element={<ContractsPage />} />
              <Route path="/dokumente" element={<p>Dokumente-Seite</p>} />
            </Routes>
          </HouseholdProvider>
        </AuthProvider>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function openDocumentsTab(user: ReturnType<typeof userEvent.setup>) {
  const dialog = await screen.findByRole("dialog", { name: "Wohnungsmiete" });
  await user.click(within(dialog).getByRole("tab", { name: "Dokumente" }));
  return dialog;
}

describe("Vertragsdetail: Dokumente", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("listet verknüpfte Dokumente und öffnet sie auf der Dokumente-Seite", async () => {
    const user = userEvent.setup();
    renderContract();
    const dialog = await openDocumentsTab(user);

    const section = within(dialog).getByRole("region", { name: "Dokumente" });
    const link = await within(section).findByRole("link", { name: "Mietvertrag 2024" });
    expect(link).toHaveAttribute("href", "/dokumente?document_id=doc-mietvertrag");
    expect(
      calls.some(
        (call) =>
          call.path === "/v1/documents" &&
          call.search.get("entity_type") === "contract" &&
          call.search.get("entity_id") === "contract-miete",
      ),
    ).toBe(true);

    await user.click(link);
    expect(await screen.findByText("Dokumente-Seite")).toBeInTheDocument();
    expect(screen.getByTestId("location").textContent).toBe(
      "/dokumente?document_id=doc-mietvertrag",
    );
  });

  it("lädt eine Datei hoch und verknüpft sie gleich mit dem Vertrag", async () => {
    const user = userEvent.setup();
    renderContract();
    const dialog = await openDocumentsTab(user);
    const section = within(dialog).getByRole("region", { name: "Dokumente" });
    await within(section).findByRole("link", { name: "Mietvertrag 2024" });

    await user.upload(
      within(section).getByLabelText(
        "Dokument auswählen und mit dem Vertrag „Wohnungsmiete“ verknüpfen",
      ),
      new File(["%PDF-1.7"], "uebergabe.pdf", { type: "application/pdf" }),
    );

    const post = await waitFor(() => {
      const found = calls.find((call) => call.method === "POST" && call.path === "/v1/documents");
      expect(found).toBeDefined();
      return found;
    });
    const form = post?.body as FormData;
    expect(form.get("entity_type")).toBe("contract");
    expect(form.get("entity_id")).toBe("contract-miete");
    expect(
      await within(section).findByRole("link", { name: "Uebergabeprotokoll" }),
    ).toBeInTheDocument();
  });

  it("prüft den Vertrag und führt ohne Vertragsdokument zum Hinzufügen", async () => {
    const user = userEvent.setup();
    renderContract();
    const dialog = await screen.findByRole("dialog", { name: "Wohnungsmiete" });
    await user.click(within(dialog).getByRole("tab", { name: "Prüfung" }));

    const findings = await within(dialog).findByRole("region", { name: "Befunde" });
    expect(within(findings).getByText(/noch kein Vertragsdokument verknüpft/)).toBeInTheDocument();
    expect(calls.some((call) => call.path === "/v1/contracts/contract-miete/document-check")).toBe(
      true,
    );

    await user.click(within(findings).getByRole("button", { name: "Dokument hinzufügen" }));
    expect(within(dialog).getByRole("tab", { name: "Dokumente" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      await within(dialog).findByRole("button", { name: "Vorhandenes Dokument verknüpfen" }),
    ).toBeInTheDocument();
  });

  it("verknüpft ein vorhandenes Dokument", async () => {
    const user = userEvent.setup();
    renderContract();
    const dialog = await openDocumentsTab(user);
    const section = within(dialog).getByRole("region", { name: "Dokumente" });
    await within(section).findByRole("link", { name: "Mietvertrag 2024" });

    await user.click(
      within(section).getByRole("button", { name: "Vorhandenes Dokument verknüpfen" }),
    );
    const candidate = await within(section).findByRole("button", {
      name: "„Nachtrag Staffelmiete“ mit dem Vertrag „Wohnungsmiete“ verknüpfen",
    });
    // Schon Verknuepftes steht nicht noch einmal zur Wahl.
    expect(
      within(section).queryByRole("button", { name: /„Mietvertrag 2024“ mit/ }),
    ).not.toBeInTheDocument();
    await user.click(candidate);

    const linkCall = await waitFor(() => {
      const found = calls.find((call) => call.path === "/v1/documents/doc-nachtrag/links");
      expect(found).toBeDefined();
      return found;
    });
    expect(JSON.parse(String(linkCall?.body))).toEqual({
      entity_type: "contract",
      entity_id: "contract-miete",
    });
    expect(
      await within(section).findByRole("link", { name: "Nachtrag Staffelmiete" }),
    ).toBeInTheDocument();
  });
});
