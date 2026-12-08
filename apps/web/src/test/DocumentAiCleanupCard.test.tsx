import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentAiCleanupCard } from "../components/documents/DocumentAiCleanupCard";

/**
 * "Mit KI aufräumen": nur für den Owner, solange die KI-Ablage aus ist, es
 * Dokumente gibt und die KI eingeschaltet ist. Bestätigen startet die
 * Bereinigung, danach zeigt die Karte den Fortschritt der Aufgabe.
 */

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token", session: { access_token: "test-token" } }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { household_id: "household-1", name: "Test", role: "owner" },
    dateFormat: "de",
  }),
}));

const STORAGE_KEY = "dokumente.ki-aufraeumen.spaeter.household-1";

interface Call {
  method: string;
  path: string;
}

let calls: Call[] = [];
let filingSettings: Record<string, unknown> = {};
let aiSettings: Record<string, unknown> = {};
let task: Record<string, unknown> = {};

function respond(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  });
}

function aiTask(overrides: Record<string, unknown>) {
  return {
    id: "task-1",
    task_type: "document_filing",
    status: "running",
    input: {},
    result_summary: {},
    route_path: "/dokumente?ai_task=task-1",
    current_stage: "document_filing",
    progress_current: 12,
    progress_total: 140,
    status_message: "Dokument 12 von 140",
    model_name: null,
    error_message: null,
    cancel_requested: false,
    created_at: "2026-12-08T10:00:00Z",
    events: [],
    ...overrides,
  };
}

beforeEach(() => {
  calls = [];
  window.localStorage.clear();
  filingSettings = {
    enabled: false,
    scope: "new",
    new_folder_share: 0.25,
    enabled_at: null,
    can_change: true,
    pending: 0,
    task_id: null,
  };
  aiSettings = {
    is_enabled: true,
    provider: "local",
    providers: [
      { id: "local", name: "Lokales Modell", leaves_house: false, key_required: false },
      { id: "anthropic", name: "Anthropic (Claude)", leaves_house: true, key_required: true },
    ],
    privacy: { leaves_home: false, target: null },
  };
  task = aiTask({});
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://test.local",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname });
      if (url.pathname === "/v1/documents/ai-filing/settings") return respond(filingSettings);
      if (url.pathname === "/v1/ai/settings") return respond(aiSettings);
      if (url.pathname === "/v1/documents/ai-filing/cleanup" && method === "POST") {
        filingSettings = { ...filingSettings, enabled: true, scope: "all", task_id: "task-1" };
        return respond({ run_id: "run-1", requested: 140, task_id: "task-1" });
      }
      if (url.pathname === "/v1/ai/tasks/task-1" && method === "GET") return respond(task);
      if (url.pathname === "/v1/ai/tasks/task-1/cancel" && method === "POST") {
        task = { ...task, cancel_requested: true };
        return respond(task);
      }
      return respond({ detail: "not_found" }, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderCard(
  { documentCount }: { documentCount: number | undefined } = { documentCount: 140 },
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DocumentAiCleanupCard documentCount={documentCount} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...rendered, client };
}

/** Beide Einstellungen sind geladen - erst dann ist "nichts zeigen" eine Aussage. */
const settingsLoaded = (client: QueryClient) =>
  waitFor(() => {
    expect(
      client.getQueryState(["household-documents", "household-1", "ai-filing", "settings"])?.status,
    ).toBe("success");
    expect(client.getQueryState(["ai-settings", "household-1"])?.status).toBe("success");
  });

describe("DocumentAiCleanupCard", () => {
  it("erklärt dem Owner, was die KI mit allen Dokumenten macht", async () => {
    renderCard();
    const card = await screen.findByRole("region", { name: "Mit KI aufräumen" });
    expect(card).toHaveTextContent("Die KI liest alle 140 Dokumente");
    expect(card).toHaveTextContent(
      "auch den Text von Gesundheitsbelegen; neue Akten dafür sind privat",
    );
    expect(card).toHaveTextContent("legt neue (Unter-)Akten an, wenn nichts passt");
    expect(card).toHaveTextContent("blendet Duplikate aus");
    expect(card).toHaveTextContent("pro Dokument und für den ganzen Lauf zurücknehmen");
    expect(card).not.toHaveTextContent("außerhalb deines Heimnetzes");
  });

  it.each([
    [
      "die KI-Ablage schon läuft",
      () => (filingSettings = { ...filingSettings, enabled: true }),
      140,
    ],
    [
      "nur der Owner umschalten darf",
      () => (filingSettings = { ...filingSettings, can_change: false }),
      140,
    ],
    ["es keine Dokumente gibt", () => undefined, 0],
    ["die Anzahl noch fehlt", () => undefined, undefined],
  ])("zeigt nichts, wenn %s", async (_name, arrange, count) => {
    arrange();
    const { container, client } = renderCard({ documentCount: count });
    await settingsLoaded(client);
    expect(container).toBeEmptyDOMElement();
  });

  it("verweist bei ausgeschalteter KI auf die Einstellungen", async () => {
    aiSettings = { ...aiSettings, is_enabled: false };
    renderCard();
    const card = await screen.findByRole("region", { name: "Mit KI aufräumen" });
    expect(within(card).getByRole("link", { name: "KI-Einstellungen öffnen" })).toHaveAttribute(
      "href",
      "/einstellungen?tab=ki",
    );
    expect(
      within(card).queryByRole("button", { name: "Mit KI aufräumen" }),
    ).not.toBeInTheDocument();
  });

  it("nennt einen Anbieter außerhalb des Heimnetzes", async () => {
    aiSettings = {
      ...aiSettings,
      provider: "anthropic",
      privacy: { leaves_home: true, target: "https://api.anthropic.com", confirmed: true },
    };
    renderCard();
    const card = await screen.findByRole("region", { name: "Mit KI aufräumen" });
    expect(card).toHaveTextContent(
      "Die Dokumenttexte gehen dafür an Anthropic (Claude) – außerhalb deines Heimnetzes.",
    );
  });

  it("startet erst nach der Bestätigung und zeigt dann den Fortschritt mit Abbrechen", async () => {
    const user = userEvent.setup();
    const { client } = renderCard();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await user.click(await screen.findByRole("button", { name: "Mit KI aufräumen" }));

    const dialog = screen.getByRole("dialog", { name: "Mit KI aufräumen?" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveTextContent("auch Gesundheitsbelege");
    expect(calls.some((call) => call.path === "/v1/documents/ai-filing/cleanup")).toBe(false);

    await user.click(within(dialog).getByRole("button", { name: "Jetzt aufräumen" }));
    await waitFor(() =>
      expect(calls).toContainEqual({ method: "POST", path: "/v1/documents/ai-filing/cleanup" }),
    );
    expect(await screen.findByText("Dokument 12 von 140")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText(/140 Dokumente angefragt/)).toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["household-documents", "household-1"] });

    await user.click(screen.getByRole("button", { name: "Abbrechen" }));
    await waitFor(() =>
      expect(calls).toContainEqual({ method: "POST", path: "/v1/ai/tasks/task-1/cancel" }),
    );
    expect(
      await screen.findByText("Wird nach dem aktuellen Dokument abgebrochen …"),
    ).toBeInTheDocument();
  });

  it("zeigt nach dem Ende das Ergebnis aus result_summary und lädt die Dokumente neu", async () => {
    const user = userEvent.setup();
    task = aiTask({
      status: "completed",
      progress_current: 140,
      status_message: null,
      result_summary: { processed: 140, applied: 120, duplicates: 3, folders_created: 4 },
    });
    const { client } = renderCard();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await user.click(await screen.findByRole("button", { name: "Mit KI aufräumen" }));
    await user.click(screen.getByRole("button", { name: "Jetzt aufräumen" }));
    expect(
      await screen.findByText("Fertig: 140 gelesen, 120 geändert, 3 Duplikate, 4 neue Akten."),
    ).toBeInTheDocument();
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "Abbrechen" })).not.toBeInTheDocument();
  });

  it("schreibt nur „Fertig.“, wenn die Aufgabe nichts zählt", async () => {
    const user = userEvent.setup();
    task = aiTask({ status: "completed", status_message: null, result_summary: {} });
    renderCard();
    await user.click(await screen.findByRole("button", { name: "Mit KI aufräumen" }));
    await user.click(screen.getByRole("button", { name: "Jetzt aufräumen" }));
    expect(await screen.findByText("Fertig.")).toBeInTheDocument();
  });

  it("schließt den Dialog mit Abbrechen, ohne etwas zu starten", async () => {
    const user = userEvent.setup();
    renderCard();
    const start = await screen.findByRole("button", { name: "Mit KI aufräumen" });
    await user.click(start);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Abbrechen" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    expect(start).toHaveFocus();
  });

  it("merkt sich „Später“", async () => {
    const user = userEvent.setup();
    const first = renderCard();
    await user.click(await screen.findByRole("button", { name: "Später" }));
    expect(screen.queryByRole("region", { name: "Mit KI aufräumen" })).not.toBeInTheDocument();
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("true");
    first.unmount();

    const { container, client } = renderCard();
    await settingsLoaded(client);
    expect(container).toBeEmptyDOMElement();
  });
});
