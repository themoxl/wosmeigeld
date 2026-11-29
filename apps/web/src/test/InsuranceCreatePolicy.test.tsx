import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  insurancePoliciesQueryKey,
  type InsurancePolicy,
  type InsurancePolicyCreateInput,
} from "../lib/insuranceApi";
import { InsuranceRoutePage } from "../pages/InsuranceRoutePage";

const session = vi.hoisted(() => ({
  householdId: "household-one",
  role: "owner",
}));

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token" }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: session.householdId,
    selectedHousehold: { id: session.householdId, role: session.role },
    dateFormat: "de",
  }),
}));

function makePolicy(
  id: string,
  insurer: string,
  contractId: string | null = null,
): InsurancePolicy {
  return {
    id,
    insurer_name: insurer,
    line_key: "hausrat",
    line_label: "Hausrat",
    line_purpose_short: "Schützt deine Einrichtung.",
    risk_field: "property",
    label: null,
    policy_number: null,
    customer_number: null,
    tariff_name: null,
    purpose_note: null,
    status: "active",
    starts_on: null,
    ends_on: null,
    main_due_on: null,
    main_due_source: "not_computable",
    main_due_confirmed_at: null,
    notice_anchor: "none",
    anchor_basis_kind: "statute",
    notice_period_months: null,
    notice_terms_source: "catalog_suggested",
    deadline_kind: "kuendigungsfrist",
    min_term_months: null,
    renewal_term_months: null,
    waiting_period_days: null,
    sum_insured_minor: null,
    deductible_minor: null,
    broker_name: null,
    broker_phone: null,
    claims_phone: null,
    service_channel: "post",
    recipient_state: null,
    cancelled_on: null,
    cancellation_reason: null,
    dormant_until: null,
    paid_up_benefit_minor: null,
    dynamic_agreed: false,
    is_health_scoped: false,
    attrs: {},
    data_source: "manual",
    line_confirmed_at: null,
    line_deferred_at: null,
    note: null,
    premium: {
      kind: contractId ? "contract" : "none",
      contract_id: contractId,
      contract_name: null,
      contract_amount_minor: null,
      contract_frequency: null,
      external_premium_minor: null,
      external_frequency: null,
      premium_payer: null,
      premium_payer_note: null,
      premium_share_bp: 10000,
      yearly_in_fixed_costs_minor: null,
    },
    deadline: {
      anchor: "none",
      anchor_basis_kind: "statute",
      deadline_kind: "kuendigungsfrist",
      certainty: "not_computable",
      term_ends_on: null,
      deadline_legal_on: null,
      safe_service_on: null,
      recommended_action_on: null,
      days_left: null,
      reason: "Hauptfälligkeit fehlt.",
    },
    completeness_filled: 1,
    completeness_total: 5,
    next_task: null,
    version: 1,
    created_at: "2026-05-04T09:00:00Z",
    updated_at: "2026-05-04T09:00:00Z",
  };
}

interface Post {
  input: InsurancePolicyCreateInput;
  householdId: string | null;
}

function mockApi({
  policies = [],
  contracts = [],
  onPost = (post: Post) =>
    Response.json(makePolicy("new", post.input.insurer_name), { status: 201 }),
}: {
  policies?: InsurancePolicy[];
  contracts?: Array<{ id: string; name: string; direction: "expense" | "income" }>;
  onPost?: (post: Post) => Response | Promise<Response>;
} = {}) {
  const posts: Post[] = [];
  const newPolicies: InsurancePolicy[] = [];
  const getContracts = vi.fn(() =>
    Response.json(
      contracts.map((contract) => ({ ...contract, amount_minor: 2500, frequency: "monthly" })),
    ),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input, "http://localhost");
      const householdId = new Headers(init?.headers).get("X-Household-Id");
      if (pathname === "/v1/insurance/policies") {
        if (init?.method === "POST") {
          const post = {
            householdId,
            input: JSON.parse(String(init.body)) as InsurancePolicyCreateInput,
          };
          posts.push(post);
          const response = await onPost(post);
          if (response.ok) newPolicies.push((await response.clone().json()) as InsurancePolicy);
          return response;
        }
        return Response.json(householdId === "household-one" ? [...newPolicies, ...policies] : []);
      }
      if (pathname === "/v1/insurance/lines") {
        return Response.json([{ line_key: "hausrat", label: "Hausrat" }]);
      }
      if (pathname === "/v1/contracts") return getContracts();
      if (pathname.includes("/needs") || pathname.includes("/duplicates")) {
        return Response.json({ detail: "not_found" }, { status: 404 });
      }
      if (pathname.endsWith("/backfill/preview"))
        return Response.json({ items: [], already_linked_count: 0 });
      if (pathname.endsWith("/tasks") || pathname.endsWith("/premium-notices"))
        return Response.json([]);
      if (pathname.endsWith("/premium-history"))
        return Response.json({ steps: [], total_increase_bp: null });
      return Response.json(null);
    }),
  );
  return { posts, getContracts };
}

function renderInsurance() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/versicherungen"]}>
        <InsuranceRoutePage />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree());
  return { client, refresh: () => view.rerender(tree()) };
}

async function openForm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Police hinzufügen" }));
  return within(screen.getByRole("dialog", { name: "Police hinzufügen" }));
}

describe("Versicherungen: Police hinzufügen", () => {
  beforeEach(() => {
    session.householdId = "household-one";
    session.role = "owner";
  });

  afterEach(() => vi.unstubAllGlobals());

  it("legt eine einfache Police an und öffnet sofort deren Detailleiste", async () => {
    const { posts, getContracts } = mockApi();
    renderInsurance();
    const user = userEvent.setup();
    const form = await openForm(user);
    const insurer = form.getByRole("textbox", { name: "Versicherer" });
    await user.type(insurer, "  Dorfversicherung  {Enter}");

    expect(posts).toEqual([
      {
        householdId: "household-one",
        input: {
          insurer_name: "Dorfversicherung",
          line_key: "unknown",
          policy_number: null,
          claims_phone: null,
        },
      },
    ]);
    expect(getContracts).not.toHaveBeenCalled();
    expect(await screen.findByRole("dialog", { name: /Dorfversicherung/ })).toBeInTheDocument();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("lädt Verträge bei Bedarf und bietet nur freie Ausgabenverträge an", async () => {
    const { posts, getContracts } = mockApi({
      policies: [makePolicy("old", "Dorfkasse", "linked")],
      contracts: [
        { id: "linked", name: "Schon verknüpft", direction: "expense" },
        { id: "income", name: "Einnahme", direction: "income" },
        { id: "free", name: "Freier Vertrag", direction: "expense" },
      ],
    });
    renderInsurance();
    const user = userEvent.setup();
    const form = await openForm(user);
    expect(getContracts).not.toHaveBeenCalled();

    await user.type(form.getByRole("textbox", { name: "Versicherer" }), "Dorfversicherung");
    await user.selectOptions(form.getByRole("combobox", { name: "Beitragsquelle" }), "contract");
    const contract = await form.findByRole("combobox", { name: "Ausgabenvertrag" });
    expect(within(contract).queryByRole("option", { name: /Schon verknüpft|Einnahme/ })).toBeNull();
    await user.selectOptions(contract, "free");
    await user.click(form.getByRole("button", { name: "Police anlegen" }));

    expect(await screen.findByRole("dialog", { name: /Dorfversicherung/ })).toBeInTheDocument();
    expect(posts[0]?.input.contract_id).toBe("free");
    expect(posts[0]?.input.external).toBeUndefined();
  });

  it("prüft den Fremdbeitrag und hält nach einem Speicherfehler alle Angaben", async () => {
    const { posts } = mockApi({
      onPost: () => Response.json({ detail: "insurance_policy_number_duplicate" }, { status: 409 }),
    });
    renderInsurance();
    const user = userEvent.setup();
    const form = await openForm(user);
    await user.type(form.getByRole("textbox", { name: "Versicherer" }), "Dorfversicherung");
    await user.selectOptions(form.getByRole("combobox", { name: "Sparte" }), "hausrat");
    await user.type(form.getByRole("textbox", { name: /Policennummer/ }), "HR-42");
    await user.selectOptions(form.getByRole("combobox", { name: "Beitragsquelle" }), "external");
    const amount = form.getByRole("textbox", { name: "Betrag (€)" });
    await user.type(amount, "-2");
    await user.selectOptions(form.getByRole("combobox", { name: "Zahlweise" }), "monthly");
    await user.selectOptions(form.getByRole("combobox", { name: "Wer zahlt?" }), "employer");
    await user.click(form.getByRole("button", { name: "Police anlegen" }));
    expect(form.getByRole("alert")).toHaveTextContent("Beitrag über 0 €");
    expect(posts).toHaveLength(0);

    await user.clear(amount);
    await user.type(amount, "42,50");
    await user.click(form.getByText("Kontakt ergänzen", { selector: "summary" }));
    await user.type(form.getByRole("textbox", { name: "Schadenhotline" }), "030 0000");
    await user.click(form.getByRole("button", { name: "Police anlegen" }));

    expect(await form.findByRole("alert")).toHaveTextContent("bereits erfasst");
    expect(form.getByRole("textbox", { name: /Policennummer/ })).toHaveValue("HR-42");
    expect(form.getByRole("textbox", { name: "Schadenhotline" })).toHaveValue("030 0000");
    expect(amount).toHaveValue("42,50");
    expect(posts[0]?.input).toMatchObject({
      insurer_name: "Dorfversicherung",
      line_key: "hausrat",
      policy_number: "HR-42",
      claims_phone: "030 0000",
      external: {
        external_premium_minor: 4250,
        external_frequency: "monthly",
        premium_payer: "employer",
      },
    });
    expect(posts[0]?.input.contract_id).toBeUndefined();
  });

  it("öffnet nach einem Haushaltswechsel keine Police aus der laufenden Anlage", async () => {
    let complete: (response: Response) => void = () => undefined;
    const response = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    const { posts } = mockApi({ onPost: () => response });
    const { client, refresh } = renderInsurance();
    const user = userEvent.setup();
    const form = await openForm(user);
    await user.type(form.getByRole("textbox", { name: "Versicherer" }), "Dorfversicherung");
    await user.click(form.getByRole("button", { name: "Police anlegen" }));
    expect(posts[0]?.householdId).toBe("household-one");

    session.householdId = "household-two";
    session.role = "viewer";
    refresh();
    await act(async () =>
      complete(Response.json(makePolicy("new", "Dorfversicherung"), { status: 201 })),
    );

    await waitFor(() => {
      expect(
        client.getQueryData<InsurancePolicy[]>(insurancePoliciesQueryKey("household-one"))?.[0]?.id,
      ).toBe("new");
      expect(client.getQueryData(insurancePoliciesQueryKey("household-two"))).toEqual([]);
    });
    expect(screen.queryByRole("button", { name: "Police hinzufügen" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
