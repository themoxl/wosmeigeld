import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentAiFilingButton } from "../components/documents/DocumentAiFilingButton";

/**
 * Werkzeugleiste "KI-Ablage": Schalter und Umfang (nur Owner), Fortschritt,
 * letzte Läufe mit ihren Änderungen und "Lauf zurücknehmen".
 */

const household = vi.hoisted(() => ({ role: "owner" }));

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ accessToken: "test-token", session: { access_token: "test-token" } }),
}));

vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({
    selectedHouseholdId: "household-1",
    selectedHousehold: { household_id: "household-1", name: "Test", role: household.role },
    dateFormat: "de",
  }),
}));

interface Call {
  method: string;
  path: string;
  body: unknown;
}

let calls: Call[] = [];
let settings: Record<string, unknown> = {};
let runReverted = false;

function respond(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  });
}

function run() {
  return {
    id: "run-1",
    origin: "auto",
    status: runReverted ? "reverted" : "completed",
    model_name: "lokal",
    counts: { processed: 2, applied: 2, folders_created: 1 },
    created_at: "2026-12-07T09:30:00Z",
    completed_at: "2026-12-07T09:35:00Z",
    reverted_at: runReverted ? "2026-12-08T10:00:00Z" : null,
    change_count: 4,
    open_change_count: runReverted ? 0 : 4,
    document_count: 2,
  };
}

function change(overrides: Record<string, unknown>) {
  return {
    run_id: "run-1",
    seq: 1,
    document_id: null,
    collection_id: null,
    before: null,
    after: null,
    created_at: "2026-12-07T09:30:00Z",
    revert_status: null,
    reverts_change_id: null,
    reverted: null,
    document_title: null,
    collection_name: null,
    ...overrides,
  };
}

beforeEach(() => {
  calls = [];
  runReverted = false;
  household.role = "owner";
  settings = {
    enabled: true,
    scope: "all",
    new_folder_share: 0.25,
    enabled_at: "2026-12-01T08:00:00Z",
    can_change: true,
    pending: 3,
    task_id: "task-2",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://test.local",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ method, path: url.pathname, body });
      const path = url.pathname;
      if (path === "/v1/documents/ai-filing/settings") {
        if (method === "PUT") settings = { ...settings, ...(body as object) };
        return respond(settings);
      }
      if (path === "/v1/documents/ai-filing/runs") return respond({ runs: [run()] });
      if (path === "/v1/documents/ai-filing/runs/run-1")
        return respond({
          ...run(),
          changes: [
            change({
              id: "c-akte",
              kind: "collection_created",
              collection_id: "akte-neu",
              collection_name: "Versicherungen › Musterkasse",
            }),
            change({
              id: "c-title",
              seq: 2,
              kind: "title",
              document_id: "doc-1",
              document_title: "Beitragsbescheid Musterkasse 2026",
              before: { title: "scan_0042" },
              after: { title: "Beitragsbescheid Musterkasse 2026" },
            }),
            change({
              id: "c-member",
              seq: 3,
              kind: "membership_added",
              document_id: "doc-1",
              document_title: "Beitragsbescheid Musterkasse 2026",
              collection_name: "Musterkasse",
            }),
            change({
              id: "c-dup",
              seq: 4,
              kind: "duplicate_marked",
              document_id: "doc-2",
              document_title: "Beitragsbescheid Kopie",
            }),
          ],
        });
      if (path === "/v1/documents/ai-filing/requests" && method === "POST")
        return respond({ run_id: "run-9", requested: 2, task_id: "task-2" });
      if (path === "/v1/documents/ai-filing/runs/run-1/revert" && method === "POST") {
        runReverted = true;
        return respond({ applied: 3, conflicts: 1, skipped: 0 });
      }
      if (path === "/v1/ai/tasks/task-2")
        return respond({
          id: "task-2",
          task_type: "document_filing",
          status: "running",
          input: {},
          result_summary: {},
          route_path: "/dokumente",
          current_stage: "document_filing",
          progress_current: 12,
          progress_total: 140,
          status_message: null,
          model_name: null,
          error_message: null,
          cancel_requested: false,
          created_at: "2026-12-08T10:00:00Z",
          events: [],
        });
      return respond({ detail: "not_found" }, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderButton() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onOpenDocument = vi.fn();
  const rendered = render(
    <QueryClientProvider client={client}>
      <DocumentAiFilingButton onOpenDocument={onOpenDocument} />
    </QueryClientProvider>,
  );
  return { ...rendered, client, onOpenDocument };
}

async function openPanel() {
  const user = userEvent.setup();
  const view = renderButton();
  const toggle = screen.getByRole("button", { name: "KI-Ablage" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  const panel = screen.getByRole("region", { name: "KI-Ablage" });
  return { ...view, user, toggle, panel };
}

describe("DocumentAiFilingButton", () => {
  it("klappt das Feld auf und zu und lädt erst beim Öffnen", async () => {
    const { user, toggle, panel } = await openPanel();
    expect(within(panel).getByText(/liest Dokumente im Hintergrund/)).toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "KI-Ablage" })).not.toBeInTheDocument();
  });

  it("zeigt Schalter, Umfang, Wartende und den Fortschritt", async () => {
    const { panel } = await openPanel();
    const toggle = await within(panel).findByRole("switch", { name: "KI-Ablage eingeschaltet" });
    expect(toggle).toBeChecked();
    expect(within(panel).getByRole("combobox", { name: "Umfang" })).toHaveValue("all");
    expect(within(panel).getByText("3 Dokumente warten auf die KI-Ablage.")).toBeInTheDocument();
    expect(await within(panel).findByText("Dokument 12 von 140")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Abbrechen" })).toBeInTheDocument();
  });

  it("schaltet die Ablage aus und ändert den Umfang", async () => {
    const { user, panel } = await openPanel();
    await user.click(await within(panel).findByRole("switch", { name: "KI-Ablage eingeschaltet" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: "PUT",
        path: "/v1/documents/ai-filing/settings",
        body: { enabled: false },
      }),
    );
    await waitFor(() =>
      expect(
        within(panel).getByRole("switch", { name: "KI-Ablage eingeschaltet" }),
      ).not.toBeChecked(),
    );
    await user.selectOptions(within(panel).getByRole("combobox", { name: "Umfang" }), "new");
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: "PUT",
        path: "/v1/documents/ai-filing/settings",
        body: { scope: "new" },
      }),
    );
  });

  it("zeigt ohne Owner-Recht nur den Stand", async () => {
    settings = { ...settings, can_change: false };
    const { panel } = await openPanel();
    expect(
      await within(panel).findByText(/Nur der Owner schaltet die KI-Ablage um/),
    ).toHaveTextContent("Eingeschaltet · Alle Dokumente.");
    expect(within(panel).queryByRole("switch")).not.toBeInTheDocument();
    expect(within(panel).queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("listet Läufe, klappt ihre Änderungen auf und öffnet Dokumente", async () => {
    const { user, panel, onOpenDocument } = await openPanel();
    const runs = await within(panel).findByRole("list");
    const item = (await within(panel).findAllByRole("listitem"))[0]!;
    expect(runs).toContainElement(item);
    expect(item).toHaveTextContent("fertig");
    expect(item).toHaveTextContent(
      "2 Dokumente · 4 Änderungen · 2 gelesen, 2 geändert, 1 neue Akte",
    );

    const expand = within(item).getByRole("button", { name: /automatisch/ });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    await user.click(expand);
    expect(expand).toHaveAttribute("aria-expanded", "true");
    expect(
      await within(item).findByText("Neue Akte „Versicherungen › Musterkasse“"),
    ).toBeInTheDocument();
    expect(
      within(item).getByText("Titel „scan_0042“ → „Beitragsbescheid Musterkasse 2026“"),
    ).toBeInTheDocument();
    expect(within(item).getByText("In Akte „Musterkasse“ einsortiert")).toBeInTheDocument();
    expect(within(item).getByText("Als Duplikat ausgeblendet")).toBeInTheDocument();

    await user.click(
      within(item).getByRole("button", { name: "„Beitragsbescheid Musterkasse 2026“" }),
    );
    expect(onOpenDocument).toHaveBeenCalledWith("doc-1");
  });

  it("nimmt einen Lauf erst nach Bestätigung zurück und meldet das Ergebnis", async () => {
    const { user, panel, client } = await openPanel();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await user.click(await within(panel).findByRole("button", { name: "Lauf zurücknehmen" }));
    const confirm = within(panel).getByRole("group", { name: "Lauf zurücknehmen bestätigen" });
    expect(confirm).toHaveTextContent("4 Änderungen zurücknehmen?");
    expect(calls.some((call) => call.path.endsWith("/revert"))).toBe(false);

    await user.click(within(confirm).getByRole("button", { name: "Ja, zurücknehmen" }));
    expect(
      await within(panel).findByText("3 zurückgenommen, 1 blieb, weil inzwischen geändert."),
    ).toBeInTheDocument();
    expect(calls).toContainEqual({
      method: "POST",
      path: "/v1/documents/ai-filing/runs/run-1/revert",
      body: null,
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["household-documents", "household-1"] });
    // Neu geladen: der Lauf ist zurückgenommen, nichts mehr offen.
    expect(await within(panel).findByText("zurückgenommen")).toBeInTheDocument();
    expect(
      within(panel).queryByRole("button", { name: "Lauf zurücknehmen" }),
    ).not.toBeInTheDocument();
  });

  it("gibt den Posteingang auf Knopfdruck an die KI-Ablage", async () => {
    const { user, panel, client } = await openPanel();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await user.click(
      await within(panel).findByRole("button", { name: "Posteingang jetzt ablegen" }),
    );
    expect(
      await within(panel).findByText("2 Dokumente an die KI-Ablage übergeben."),
    ).toHaveAttribute("role", "status");
    expect(calls).toContainEqual({
      method: "POST",
      path: "/v1/documents/ai-filing/requests",
      body: { inbox: true },
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["household-documents", "household-1"] });
  });

  it("bricht die Bestätigung ab, ohne zurückzunehmen", async () => {
    const { user, panel } = await openPanel();
    await user.click(await within(panel).findByRole("button", { name: "Lauf zurücknehmen" }));
    const confirm = within(panel).getByRole("group", { name: "Lauf zurücknehmen bestätigen" });
    await user.click(within(confirm).getByRole("button", { name: "Abbrechen" }));
    expect(within(panel).getByRole("button", { name: "Lauf zurücknehmen" })).toBeInTheDocument();
    expect(calls.some((call) => call.path.endsWith("/revert"))).toBe(false);
  });

  it("bietet Lesenden weder Zurücknehmen noch Abbrechen an", async () => {
    household.role = "viewer";
    settings = { ...settings, can_change: false };
    const { panel } = await openPanel();
    expect(await within(panel).findByText("Dokument 12 von 140")).toBeInTheDocument();
    await within(panel).findByText(/2 Dokumente · 4 Änderungen/);
    expect(
      within(panel).queryByRole("button", { name: "Lauf zurücknehmen" }),
    ).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Abbrechen" })).not.toBeInTheDocument();
    expect(
      within(panel).queryByRole("button", { name: "Posteingang jetzt ablegen" }),
    ).not.toBeInTheDocument();
  });
});
