import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../auth/AuthProvider";
import { HouseholdProvider } from "../household/HouseholdProvider";
import { FoerderungenPage } from "../pages/FoerderungenPage";

vi.mock("../lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(async () => ({
        data: { session: { access_token: "test", user: { id: "user-1" } } },
      })),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
    },
  },
}));

const date = "2026-11-25T10:00:00Z";
const baseProgram = {
  id: "program-1",
  semantic_key: "demo",
  provider_key: "demo",
  provider_name: "Testbank",
  program_code: "01",
  title: "Sanierungsdarlehen",
  country_code: "DE",
  scope: "national",
  region_codes: [],
  official_url: "https://example.test/official",
  source_url: "https://example.test/conditions",
  current_version_id: "version-1",
  benefit_type: "loan",
  normalization_status: "rules_complete",
  review_due_at: "2026-11-01T10:00:00Z",
  retrieved_at: date,
  is_stale: true,
  is_own: false,
  is_active: true,
  source_version: "stand-1",
};
const secondProgram = {
  ...baseProgram,
  id: "program-2",
  semantic_key: "demo2",
  title: "Regionaler Zuschuss",
  current_version_id: "version-2",
  benefit_type: "grant",
  is_stale: false,
  is_own: true,
  scope: "regional",
  region_codes: ["DE-BY"],
  review_due_at: "2027-01-01T10:00:00Z",
};
const detailProgram = {
  ...baseProgram,
  current_version: {
    id: "version-1",
    source_version: "stand-1",
    source_url: baseProgram.source_url,
    retrieved_at: date,
    review_due_at: baseProgram.review_due_at,
    benefit_type: "loan",
    project_types: ["renovation"],
    manual_checks_json: ["Nachweis erforderlich"],
    benefit_json: { type: "loan_fixed", amount_minor: 100_000_00 },
    loan_terms_json: {},
    valid_from: "2026-01-01",
    valid_to: null,
  },
};
const oldVersion = {
  ...detailProgram.current_version,
  id: "version-old",
  source_version: "stand-alt",
  source_url: "https://example.test/old-conditions",
  retrieved_at: "2025-12-10T10:00:00Z",
  review_due_at: "2026-01-01T10:00:00Z",
  valid_from: "2025-01-01",
  valid_to: "2025-12-31",
  benefit_json: { type: "loan_fixed", amount_minor: 50_000_00 },
};
const listProject = (id: string) => ({
  id,
  name: id === "project-1" ? "Haus" : "Sanierung",
  project_type: "renovation",
  status: "planning",
  selected_scenario_id: id === "project-1" ? "scenario-1" : "scenario-2",
  selected_scenario_name: "Basis",
  project_cash_cost_minor: 8500000,
  planned_completion_on: null,
  updated_at: date,
});
const project = {
  ...listProject("project-2"),
  currency: "EUR",
  country_code: "DE",
  region_code: "DE-BY",
  postal_code: null,
  municipality: null,
  planned_start_on: null,
  actual_start_on: null,
  actual_completion_on: null,
  result_asset_id: null,
  note: null,
  version: 1,
  created_at: date,
};
const scenario = {
  id: "scenario-2",
  project_id: "project-2",
  name: "Basis Sanierung",
  status: "selected",
  scenario_kind: "baseline",
  as_of_date: "2026-11-29",
  version: 1,
};
const criterion = { key: "proof", label: "Nachweis vorhanden", field: null, input_value: null };
const match = {
  id: "match-1",
  program_version_id: "version-1",
  program_id: "program-1",
  program_title: "Sanierungsdarlehen",
  provider_name: "Testbank",
  status: "unknown",
  unknown_reason: "funding_data_stale",
  estimated_grant_max_minor: null,
  estimated_loan_max_minor: null,
  criteria_met: [],
  criteria_violated: [],
  criteria_missing: [],
  criteria_manual: [],
  checked_at: "2026-11-29T10:00:00Z",
};
const match2 = {
  ...match,
  id: "match-2",
  program_version_id: "version-2",
  program_id: "program-2",
  program_title: "Regionaler Zuschuss",
  status: "potentially_eligible",
  unknown_reason: null,
  estimated_grant_max_minor: 200000,
  criteria_manual: [criterion],
};
const checkRun = {
  id: "run-1",
  scenario_id: "scenario-2",
  scenario_version: 1,
  matches: [match, match2],
  created_at: "2026-11-29T10:00:00Z",
  warnings: [],
};

function renderFunding({
  path = "/foerderungen",
  withRun = false,
  profileError = false,
}: { path?: string; withRun?: boolean; profileError?: boolean } = {}) {
  let run = withRun ? checkRun : null;
  let profile: Record<string, unknown> | null = null;
  let sources: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost:8000");
    const method = init?.method ?? "GET";
    const reply = (data: unknown, status = 200) => ({
      ok: status < 400,
      status,
      json: async () => data,
    });
    if (url.pathname === "/v1/me")
      return reply({
        user_id: "user-1",
        language: "de",
        timezone: "Europe/Berlin",
        currency: "EUR",
        households: [{ household_id: "hh1", name: "Test", role: "owner" }],
      });
    if (url.pathname === "/v1/funding/programs") return reply([baseProgram, secondProgram]);
    if (url.pathname === "/v1/funding/programs/program-1") return reply(detailProgram);
    if (url.pathname === "/v1/funding/programs/program-1/versions")
      return reply([detailProgram.current_version, oldVersion]);
    if (url.pathname === "/v1/funding/programs/program-1/versions/version-old")
      return reply(oldVersion);
    if (url.pathname === "/v1/funding/programs/program-1/versions/version-not-found")
      return reply({ detail: "funding_program_version_not_found" }, 404);
    if (url.pathname === "/v1/documents") {
      const entityId = url.searchParams.get("entity_id");
      const item =
        entityId === "version-old"
          ? { id: "old-doc", title: "Alte Richtlinie", status: "ready" }
          : entityId === "version-1"
            ? { id: "current-doc", title: "Aktuelle Richtlinie", status: "ready" }
            : null;
      return reply({ items: item ? [item] : [], total: item ? 1 : 0, limit: 50, offset: 0 });
    }
    if (url.pathname === "/v1/funding/programs/program-2")
      return reply({
        ...secondProgram,
        current_version: {
          ...detailProgram.current_version,
          id: "version-2",
          benefit_json: { type: "fixed_grant", amount_minor: 200000 },
        },
      });
    if (url.pathname === "/v1/funding/catalog-status")
      return reply({ providers: [{ last_success_at: date }] });
    if (url.pathname === "/v1/projects")
      return reply([listProject("project-1"), listProject("project-2")]);
    if (url.pathname === "/v1/projects/project-2") return reply(project);
    if (url.pathname === "/v1/projects/project-2/scenarios") return reply([scenario]);
    if (url.pathname.endsWith("/eligibility-profile")) {
      if (profileError) return reply({ detail: "error" }, 500);
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body));
        profile = {
          project_id: "project-2",
          ...body,
          version: 1,
          schema_version: 1,
          updated_at: date,
        };
      }
      return reply(profile);
    }
    if (url.pathname.endsWith("/funding-matches")) return reply(run);
    if (url.pathname.endsWith("/funding-check") && method === "POST") {
      run = checkRun;
      return reply(run);
    }
    if (url.pathname.endsWith("/funding-combinations/evaluate"))
      return reply({
        combinations: [
          {
            match_ids: ["match-1", "match-2"],
            program_titles: [match.program_title, match2.program_title],
            status: "manual_check",
          },
        ],
      });
    if (url.pathname.endsWith("/funding-matches/match-2/adopt") && method === "POST") {
      sources = [{ id: "source-1", status: "idea", funding_program_version_id: "version-2" }];
      return reply({ financing_source_id: "source-1", already_applied: false, warnings: [] });
    }
    if (url.pathname.endsWith("/financing-sources")) return reply(sources);
    return reply([]);
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <AuthProvider>
          <HouseholdProvider>
            <FoerderungenPage />
          </HouseholdProvider>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("Förder-Arbeitsbereich", () => {
  it("filtert den Katalog und öffnet zuerst lesbare Programmdetails statt einer Bearbeitungsmaske", async () => {
    const fetchMock = renderFunding();
    const catalog = await screen.findByRole("list", { name: "Förderkatalog" });
    expect(within(catalog).getAllByRole("listitem")).toHaveLength(2);
    await userEvent.click(screen.getByRole("button", { name: "Prüfbedarf anzeigen" }));
    expect(within(catalog).getAllByRole("listitem")).toHaveLength(1);
    await userEvent.click(within(catalog).getByRole("button", { name: /Sanierungsdarlehen/ }));
    const detail = await screen.findByRole("dialog", { name: "Sanierungsdarlehen" });
    expect(within(detail).getByRole("link", { name: /Offizielle Quelle/ })).toHaveAttribute(
      "href",
      baseProgram.source_url,
    );
    expect(within(detail).getByRole("link", { name: "Wissensakte anlegen" })).toHaveAttribute(
      "href",
      "/dokumente?new_collection=1&collection_name=Sanierungsdarlehen",
    );
    expect(within(detail).getByText("Konditionsstand überprüfen")).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter(([, init]) =>
        ["PUT", "POST", "DELETE"].includes(init?.method ?? "GET"),
      ),
    ).toHaveLength(0);
  });

  it("öffnet über einen DMS-Verweis exakt den alten Konditionsstand und seine Dokumente", async () => {
    const fetchMock = renderFunding({
      path: "/foerderungen?program_id=program-1&version_id=version-old",
    });
    const detail = await screen.findByRole("dialog", { name: "Sanierungsdarlehen" });
    expect(await within(detail).findByRole("link", { name: "Alte Richtlinie" })).toHaveAttribute(
      "href",
      "/dokumente?document_id=old-doc",
    );
    expect(within(detail).getByRole("link", { name: /Offizielle Quelle/ })).toHaveAttribute(
      "href",
      oldVersion.source_url,
    );
    expect(within(detail).queryByRole("link", { name: "Aktuelle Richtlinie" })).toBeNull();
    expect(within(detail).queryByRole("button", { name: "Konditionen bearbeiten" })).toBeNull();

    await userEvent.selectOptions(within(detail).getByLabelText("Konditionsstand"), "");
    expect(
      await within(detail).findByRole("link", { name: "Aktuelle Richtlinie" }),
    ).toBeInTheDocument();
    expect(within(detail).queryByRole("link", { name: "Alte Richtlinie" })).toBeNull();
    const documentRequests = fetchMock.mock.calls
      .map(([url]) => new URL(String(url), "http://localhost:8000"))
      .filter((url) => url.pathname === "/v1/documents");
    expect(documentRequests.map((url) => url.searchParams.get("entity_id"))).toEqual([
      "version-old",
      "version-1",
    ]);
    expect(
      documentRequests.every(
        (url) => url.searchParams.get("entity_type") === "funding_program_version",
      ),
    ).toBe(true);
  });

  it("fällt bei einer nicht verfügbaren historischen Version nicht auf aktuelle Dokumente zurück", async () => {
    const fetchMock = renderFunding({
      path: "/foerderungen?program_id=program-1&version_id=version-not-found",
    });
    const detail = await screen.findByRole("dialog", { name: "Sanierungsdarlehen" });
    expect(
      await within(detail).findByText(/Der verlinkte Konditionsstand ist nicht verfügbar/),
    ).toBeInTheDocument();
    expect(within(detail).queryByRole("link", { name: "Aktuelle Richtlinie" })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/v1/documents?"))).toBe(
      false,
    );
  });

  it("öffnet das verlinkte Szenario, speichert nur bekannte Profilfakten und startet danach den Check", async () => {
    const fetchMock = renderFunding({
      path: "/foerderungen?tab=pruefung&project_id=project-2&scenario_id=scenario-2",
    });
    const edit = await screen.findByRole("button", { name: "Profil ergänzen" });
    await waitFor(() => expect(edit).toBeEnabled());
    expect(screen.getByLabelText("Vorhaben")).toHaveValue("project-2");
    expect(screen.getByLabelText("Szenario")).toHaveValue("scenario-2");
    await userEvent.click(edit);
    const dialog = screen.getByRole("dialog", { name: "Förderprofil" });
    expect(within(dialog).getByLabelText("Anzahl Kinder im Haushalt")).toHaveValue("");
    expect(
      within(dialog).getByLabelText("Immobilie wird nach Erwerb/Bau selbst genutzt"),
    ).toHaveValue("");
    await userEvent.type(within(dialog).getByLabelText("Anzahl Kinder im Haushalt"), "0");
    await userEvent.selectOptions(
      within(dialog).getByLabelText("Es besteht bereits Wohneigentum"),
      "no",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Speichern & prüfen" }));
    await screen.findByRole("list", { name: "Fördercheck Ergebnisse" });
    const put = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url).endsWith("/project-2/eligibility-profile") && init?.method === "PUT",
    );
    expect(JSON.parse(String(put?.[1]?.body)).facts).toEqual({
      children_count: 0,
      existing_homeowner: false,
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith("/project-2/scenarios/scenario-2/funding-check") &&
          init?.method === "POST",
      ),
    ).toBe(true);
  });

  it("zeigt Gründe für veraltete Treffer und schreibt manuelle Bestätigungen erst nach Speichern", async () => {
    const fetchMock = renderFunding({
      path: "/foerderungen?tab=pruefung&project_id=project-2&scenario_id=scenario-2",
      withRun: true,
    });
    const list = await screen.findByRole("list", { name: "Fördercheck Ergebnisse" });
    const outdatedRow = within(list).getByText("Sanierungsdarlehen").closest("li")!;
    expect(within(outdatedRow).queryByRole("button", { name: "Planen" })).not.toBeInTheDocument();
    await userEvent.click(within(list).getByRole("button", { name: /Regionaler Zuschuss/ }));
    const dialog = screen.getByRole("dialog", { name: "Regionaler Zuschuss" });
    await userEvent.click(within(dialog).getByLabelText("Nachweis vorhanden"));
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Bestätigungen speichern & neu prüfen" }),
    );
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true),
    );
  });

  it("verhindert eine Prüfung, wenn das gespeicherte Profil nicht geladen werden kann", async () => {
    renderFunding({
      path: "/foerderungen?tab=pruefung&project_id=project-2&scenario_id=scenario-2",
      profileError: true,
    });
    await screen.findByText("Förderprofil konnte nicht geladen werden.");
    expect(screen.getByRole("button", { name: "Förderung prüfen" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Profil ergänzen" })).toBeDisabled();
  });

  it("übernimmt einen Treffer erst nach Bestätigung und verlinkt die neue geplante Quelle", async () => {
    const fetchMock = renderFunding({
      path: "/foerderungen?tab=pruefung&project_id=project-2&scenario_id=scenario-2",
      withRun: true,
    });
    const plan = await screen.findByRole("button", { name: "Planen" });
    await userEvent.click(plan);
    const dialog = await screen.findByRole("dialog", {
      name: "Förderung übernehmen: Regionaler Zuschuss",
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/adopt"))).toBe(false);
    const adopt = await within(dialog).findByRole("button", {
      name: "Als Finanzierung übernehmen",
    });
    await userEvent.click(adopt);
    const link = await screen.findByRole("link", { name: "In Finanzierung ansehen" });
    expect(link).toHaveAttribute(
      "href",
      "/vorhaben/project-2?tab=finanzierung&scenario_id=scenario-2&source=source-1",
    );
    await screen.findByText("Eingeplant");
  });
});
