import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api";
import type {
  InsuranceClaimDetail,
  InsurancePolicy,
  PolicyDeadline,
  PolicyPremium,
} from "../lib/insuranceApi";
import { InsuranceRoutePage } from "../pages/InsuranceRoutePage";
import { TheaDraftContext } from "../components/thea/theaDraftContext";

/**
 * Deep-Links der Versicherungsseite (docs/THEA.md 4.1): `?policy_id=` oeffnet
 * das Policendetail, `?claim_id=` den Schadenfall im Register "Schäden" seiner
 * Police. Eine fremde ID ergibt einen dezenten Hinweis.
 */

const api = vi.hoisted(() => ({
  listPolicies: vi.fn(),
  listClaims: vi.fn(),
  getClaim: vi.fn(),
}));

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token" }),
}));

// Nur lesend: ohne Schreibrecht fragt der Vorgang keine Zahlungskandidaten ab.
vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { household_id: "household-1", name: "Test", role: "viewer" },
    dateFormat: "de",
  }),
}));

vi.mock("../lib/insuranceApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/insuranceApi")>();
  const { ApiError: Missing } = await import("../lib/api");
  const notThere = () => Promise.reject(new Missing("Nicht eingerichtet", 404));
  return {
    ...actual,
    listInsurancePolicies: api.listPolicies,
    listInsuranceClaims: api.listClaims,
    getInsuranceClaim: api.getClaim,
    listInsuranceTasks: vi.fn(async () => []),
    getInsuranceSummary: vi.fn(async () => null),
    listInsuranceLines: vi.fn(async () => []),
    fetchBackfillPreview: vi.fn(async () => ({ items: [], already_linked_count: 0 })),
    getPolicyPurpose: vi.fn(async () => ({
      purpose_long: "Ersetzt Einrichtung nach Feuer oder Einbruch.",
      typically_covers: [],
      typically_not_covers: [],
      coverage_source: "catalog",
      purpose_note: null,
      source_url: null,
      source_checked_on: null,
      caveat: "",
    })),
    getInsuranceSettings: vi.fn(async () => ({
      notify_deadline: true,
      notify_premium_notice: true,
      notify_claim_followup: true,
      lead_days: [60, 14, 3],
      lead_days_special: [0, 7, 2],
    })),
    listPremiumNotices: vi.fn(async () => []),
    getPremiumHistory: vi.fn(async () => ({ steps: [], total_increase_bp: null })),
    getNeedsProfile: notThere,
    getNeedsCompleteness: notThere,
    getNeedsCheck: notThere,
    listDuplicateFindings: notThere,
  };
});

function deadline(): PolicyDeadline {
  return {
    anchor: "term_end",
    anchor_basis_kind: "statute",
    deadline_kind: "kuendigungsfrist",
    certainty: "confirmed",
    term_ends_on: "2026-12-31",
    deadline_legal_on: "2026-09-30",
    safe_service_on: "2026-09-27",
    recommended_action_on: "2026-09-20",
    days_left: 47,
    reason: "Drei Monate zum Ablauf des Versicherungsjahres.",
  };
}

function premium(): PolicyPremium {
  return {
    kind: "none",
    contract_id: null,
    contract_name: null,
    contract_amount_minor: null,
    contract_frequency: null,
    external_premium_minor: null,
    external_frequency: null,
    premium_payer: null,
    premium_payer_note: null,
    premium_share_bp: 10000,
    yearly_in_fixed_costs_minor: null,
  };
}

function policy(overrides: Partial<InsurancePolicy> = {}): InsurancePolicy {
  return {
    id: "p-hausrat",
    line_key: "hausrat",
    line_label: "Hausrat",
    line_purpose_short: "Ersetzt die Einrichtung nach Feuer, Leitungswasser oder Einbruch.",
    risk_field: "property",
    label: null,
    insurer_name: "Allianz",
    policy_number: "HR-4711",
    customer_number: null,
    tariff_name: null,
    purpose_note: null,
    status: "active",
    starts_on: "2019-10-01",
    ends_on: null,
    main_due_on: "2026-10-01",
    main_due_source: "user_confirmed",
    main_due_confirmed_at: "2026-08-01T09:00:00Z",
    notice_anchor: "term_end",
    anchor_basis_kind: "statute",
    notice_period_months: 3,
    notice_terms_source: "user_confirmed",
    deadline_kind: "kuendigungsfrist",
    min_term_months: 12,
    renewal_term_months: 12,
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
    data_source: "from_contract",
    line_confirmed_at: "2026-08-01T09:00:00Z",
    line_deferred_at: null,
    note: null,
    premium: premium(),
    deadline: deadline(),
    completeness_filled: 7,
    completeness_total: 9,
    next_task: null,
    version: 1,
    created_at: "2026-08-01T09:00:00Z",
    updated_at: "2026-08-01T09:00:00Z",
    ...overrides,
  };
}

function claim(overrides: Partial<InsuranceClaimDetail> = {}): InsuranceClaimDetail {
  return {
    id: "claim-1",
    policy_id: "p-hausrat",
    insured_object_id: null,
    title: "Leitungswasser Bad",
    claim_number: "SCH-2026-4711",
    occurred_on: "2026-06-12",
    reported_on: "2026-06-13",
    location: "Badezimmer",
    description: null,
    police_reference: null,
    status: "in_review",
    decision: null,
    decided_on: null,
    reduction_reason: null,
    claimed_minor: 480000,
    approved_minor: null,
    deductible_minor: 15000,
    settled_minor: 0,
    paid_to_third_party: false,
    next_action: null,
    next_action_due: null,
    termination_basis: "vvg_92",
    negotiations_closed_on: null,
    negotiations_closed_reason: null,
    negotiations_closed_source: null,
    negotiations_closed_transaction_id: null,
    negotiations_closed_certainty: "unbekannt",
    special_termination_state: "open_undetermined",
    special_termination_until: null,
    termination_effect_options: ["immediate", "end_of_period"],
    version: 1,
    created_at: "2026-06-13T09:00:00Z",
    updated_at: "2026-06-13T09:00:00Z",
    events: [],
    payments: [],
    ...overrides,
  };
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderAt(path: string, onAskThea: ((question: string) => void) | null = null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <TheaDraftContext.Provider value={onAskThea}>
          <InsuranceRoutePage />
        </TheaDraftContext.Provider>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const currentLocation = () => screen.getByTestId("location").textContent;

describe("Versicherungen: Deep-Links", () => {
  beforeEach(() => {
    api.listPolicies.mockReset();
    api.listClaims.mockReset();
    api.getClaim.mockReset();
    api.listPolicies.mockResolvedValue([
      policy(),
      policy({ id: "p-haftpflicht", line_key: "haftpflicht", line_label: "Haftpflicht" }),
    ]);
    const { events: _events, payments: _payments, ...listed } = claim();
    api.listClaims.mockResolvedValue([listed]);
    api.getClaim.mockResolvedValue(claim());
  });

  it("öffnet aus dem Versicherungsbestand die vorhandene Thea-Frage als Entwurf", async () => {
    const onAskThea = vi.fn();
    renderAt("/versicherungen", onAskThea);
    const button = await screen.findByRole("button", { name: "Bestand mit Thea besprechen" });
    expect(onAskThea).not.toHaveBeenCalled();
    await userEvent.click(button);
    expect(onAskThea).toHaveBeenCalledWith(expect.stringContaining("erfassten Versicherungen"));
  });

  it("öffnet mit ?policy_id= das Policendetail und räumt den Parameter beim Schließen auf", async () => {
    const user = userEvent.setup();
    renderAt("/versicherungen?policy_id=p-haftpflicht");

    const dialog = await screen.findByRole("dialog", { name: "Haftpflicht · Allianz" });
    expect(within(dialog).getByRole("tab", { name: "Übersicht" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(currentLocation()).toBe("/versicherungen?policy_id=p-haftpflicht");

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(currentLocation()).toBe("/versicherungen");
  });

  it("öffnet mit ?claim_id= den Schadenfall im Register Schäden seiner Police", async () => {
    const user = userEvent.setup();
    renderAt("/versicherungen?claim_id=claim-1");

    const claimDialog = await screen.findByRole("dialog", { name: "Leitungswasser Bad" });
    expect(api.getClaim).toHaveBeenCalledWith("test-token", "household-1", "claim-1");
    expect(claimDialog).toHaveClass("detail-panel");
    expect(screen.getAllByRole("dialog")).toEqual([claimDialog]);
    expect(within(claimDialog).getByRole("button", { name: "Zurück zur Police" })).toHaveFocus();
    const vorgangsnummer = within(claimDialog).getByText("SCH-2026-4711", { selector: "dd" });
    expect(vorgangsnummer).not.toBeVisible();
    await user.click(within(claimDialog).getByText("Vorgangsdaten"));
    expect(vorgangsnummer).toBeVisible();

    // Vorgang zu: die Police bleibt offen, der Verweis ist aus der URL.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Leitungswasser Bad" })).not.toBeInTheDocument();
    const policyDialog = screen.getByRole("dialog", { name: "Hausrat · Allianz" });
    expect(policyDialog).toBe(claimDialog);
    const claimsTab = within(policyDialog).getByRole("tab", { name: "Schäden" });
    expect(claimsTab).toHaveAttribute("aria-selected", "true");
    expect(claimsTab).toHaveFocus();
    expect(currentLocation()).toBe("/versicherungen");
  });

  it("zeigt bei unbekannter Police einen dezenten Hinweis", async () => {
    renderAt("/versicherungen?policy_id=fremd");
    expect(
      await screen.findByText(/Die verlinkte Police wurde nicht gefunden/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("zeigt bei unbekanntem Schadenfall einen dezenten Hinweis", async () => {
    api.getClaim.mockRejectedValue(new ApiError("nicht gefunden", 404));
    renderAt("/versicherungen?claim_id=fremd");
    expect(
      await screen.findByText(/Der verlinkte Schadenfall wurde nicht gefunden/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
