import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DocumentAiFilingSection,
  type DocumentAiFilingSectionProps,
} from "../components/documents/DocumentAiFilingSection";

/**
 * KI-Ablage eines Dokuments (Detailansicht): Stand, Journal, Hinweis auf ein
 * mögliches Duplikat und Rückgängig. Gefälscht wird `fetch`, damit auch
 * geprüft wird, welche Anfrage die Ansicht schickt.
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

function change(overrides: Record<string, unknown>) {
  return {
    id: "change-1",
    run_id: "run-1",
    seq: 1,
    kind: "title",
    document_id: "doc-1",
    collection_id: null,
    before: null,
    after: null,
    created_at: "2026-12-07T09:30:00Z",
    revert_status: null,
    reverts_change_id: null,
    reverted: null,
    document_title: "Beitragsbescheid Musterkasse 2026",
    collection_name: null,
    ...overrides,
  };
}

let calls: { method: string; path: string }[] = [];
let requests: unknown[] = [];
let reverted = false;

function respond(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  });
}

function filingState() {
  return {
    outcome: reverted ? "reverted" : "applied",
    reason: null,
    run_id: "run-1",
    possible_duplicate_of: "doc-original",
    possible_duplicate_title: "Beitragsbescheid Musterkasse 2026 (Scan)",
    checked_at: "2026-12-07T09:30:00Z",
    can_revert: !reverted,
    changes: [
      change({
        id: "change-title",
        kind: "title",
        before: { title: "scan_0042" },
        after: { title: "Beitragsbescheid Musterkasse 2026" },
        reverted: reverted ? "applied" : null,
      }),
      change({
        id: "change-akte",
        seq: 2,
        kind: "membership_added",
        collection_id: "akte-1",
        collection_name: "Versicherungen",
        reverted: reverted ? "conflict" : null,
      }),
      change({
        id: "change-tags",
        seq: 3,
        kind: "tags_added",
        after: { tags: ["Krankenversicherung"] },
        reverted: "applied",
      }),
      change({ id: "change-revert", seq: 4, kind: "revert", reverts_change_id: "change-tags" }),
    ],
  };
}

beforeEach(() => {
  calls = [];
  requests = [];
  reverted = false;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input.toString(),
        "http://test.local",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname });
      if (url.pathname === "/v1/documents/doc-1/ai-filing" && method === "GET")
        return respond(filingState());
      if (url.pathname === "/v1/documents/doc-1/ai-filing/revert" && method === "POST") {
        reverted = true;
        return respond({ applied: 1, conflicts: 1, skipped: 0 });
      }
      if (url.pathname === "/v1/documents/ai-filing/requests" && method === "POST") {
        requests.push(JSON.parse(String(init?.body)));
        return respond({ run_id: "run-2", requested: 1, task_id: "task-1" });
      }
      return respond({ detail: "not_found" }, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSection(props: Partial<DocumentAiFilingSectionProps> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onOpenDocument = vi.fn();
  const rendered = render(
    <QueryClientProvider client={client}>
      <DocumentAiFilingSection
        documentId="doc-1"
        outcome="applied"
        canEdit
        onOpenDocument={onOpenDocument}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { ...rendered, client, onOpenDocument };
}

describe("DocumentAiFilingSection", () => {
  it("zeigt Stand und Journal und markiert schon Zurückgenommenes", async () => {
    renderSection();
    const section = screen.getByRole("region", { name: "KI-Ablage" });
    expect(within(section).getByText("Von der KI bearbeitet")).toBeInTheDocument();
    const list = await within(section).findByRole("list", { name: "Änderungen der KI" });
    const items = within(list).getAllByRole("listitem");
    // Der Ruecknahme-Eintrag selbst steht nicht in der Liste.
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Titel „scan_0042“ → „Beitragsbescheid Musterkasse 2026“");
    expect(items[1]).toHaveTextContent("In Akte „Versicherungen“ einsortiert");
    expect(items[2]).toHaveTextContent("Tags Krankenversicherung · zurückgenommen");
    expect(items[2]).toHaveClass("document-ai-change--reverted");
  });

  it("öffnet das mögliche Duplikat über die Navigation der Detailansicht", async () => {
    const user = userEvent.setup();
    const { onOpenDocument } = renderSection();
    expect(
      await screen.findByText(
        /Möglicherweise ein Duplikat von „Beitragsbescheid Musterkasse 2026 \(Scan\)“/,
      ),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "„Beitragsbescheid Musterkasse 2026 (Scan)“ öffnen" }),
    );
    expect(onOpenDocument).toHaveBeenCalledWith("doc-original");
  });

  it("nimmt die Änderungen am Dokument zurück, meldet das Ergebnis und lädt neu", async () => {
    const user = userEvent.setup();
    const { client } = renderSection();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await user.click(await screen.findByRole("button", { name: "Rückgängig" }));

    expect(
      await screen.findByText("1 zurückgenommen, 1 blieb, weil inzwischen geändert."),
    ).toHaveAttribute("role", "status");
    expect(calls).toContainEqual({ method: "POST", path: "/v1/documents/doc-1/ai-filing/revert" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["household-documents", "household-1"] });
    // Nach dem Neuladen gibt es nichts mehr zurueckzunehmen.
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Rückgängig" })).not.toBeInTheDocument(),
    );
    expect(screen.getByText(/blieb, weil inzwischen geändert$/)).toBeInTheDocument();
  });

  it("zeigt ohne Schreibrecht kein Rückgängig", async () => {
    renderSection({ canEdit: false });
    await screen.findByRole("list", { name: "Änderungen der KI" });
    expect(screen.queryByRole("button", { name: "Rückgängig" })).not.toBeInTheDocument();
  });

  it("legt ein zurückgenommenes Dokument nur auf Anfrage erneut ab", async () => {
    reverted = true;
    const user = userEvent.setup();
    renderSection({ outcome: "reverted" });
    await screen.findByRole("list", { name: "Änderungen der KI" });
    expect(screen.queryByRole("button", { name: "Rückgängig" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Erneut ablegen lassen" }));

    expect(await screen.findByText("1 Dokument an die KI-Ablage übergeben.")).toHaveAttribute(
      "role",
      "status",
    );
    expect(requests).toEqual([{ document_ids: ["doc-1"] }]);
  });

  it("bietet bei abgelegten Dokumenten und ohne Schreibrecht kein erneutes Ablegen an", async () => {
    const { unmount } = renderSection();
    await screen.findByRole("list", { name: "Änderungen der KI" });
    expect(screen.queryByRole("button", { name: "Erneut ablegen lassen" })).not.toBeInTheDocument();
    unmount();
    reverted = true;
    renderSection({ outcome: "reverted", canEdit: false });
    await screen.findByRole("list", { name: "Änderungen der KI" });
    expect(screen.queryByRole("button", { name: "Erneut ablegen lassen" })).not.toBeInTheDocument();
  });

  it("fragt bei einem wartenden Dokument nichts ab", () => {
    renderSection({ outcome: "requested" });
    expect(screen.getByText("Wartet auf die KI-Ablage")).toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it("zeigt ohne KI-Ablage nichts", () => {
    const { container } = renderSection({ outcome: null });
    expect(container).toBeEmptyDOMElement();
    expect(calls).toEqual([]);
  });

  it("nennt den Grund, aus dem die KI ein Dokument übersprungen hat", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        respond({
          outcome: "skipped",
          reason: "health_suggestion_open",
          run_id: "run-1",
          possible_duplicate_of: null,
          possible_duplicate_title: null,
          checked_at: null,
          changes: [],
          can_revert: false,
        }),
      ),
    );
    renderSection({ outcome: "skipped" });
    expect(screen.getByText("KI-Ablage übersprungen")).toBeInTheDocument();
    expect(
      await screen.findByText(/wartet noch auf deine Entscheidung im Eingang/),
    ).toBeInTheDocument();
    expect(screen.getByText("Die KI hat an diesem Dokument nichts geändert.")).toBeInTheDocument();
  });
});
