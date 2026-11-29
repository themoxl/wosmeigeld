import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentAutomation } from "../components/documents/DocumentAutomation";
import type { AutomationRule } from "../lib/documentAutomationApi";

const session = vi.hoisted(() => ({ role: "owner" }));
vi.mock("../auth/AuthProvider", () => ({ useAuth: () => ({ accessToken: "token" }) }));
vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({ selectedHouseholdId: "hh", selectedHousehold: { role: session.role } }),
}));

const stamp = "2026-11-29T10:00:00Z";
const rule: AutomationRule = {
  id: "rule-a",
  name: "Stadtwerke",
  active: true,
  match_doc_type: "invoice",
  match_tag: null,
  match_text: "Musterstadt",
  collection_id: "collection-a",
  collection_name: "Energie",
  add_tags: ["Strom"],
  created_at: stamp,
  updated_at: stamp,
};
const collection = { id: "collection-a", name: "Energie", kind: "manual" };
const requests: { method: string; path: string; body: unknown }[] = [];

function answer(data: unknown, code = 200): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify(data), {
      status: code,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function mount(documentId?: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <DocumentAutomation documentId={documentId} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  requests.length = 0;
  session.role = "owner";
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://test.local");
      const method = init?.method ?? "GET";
      const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
      requests.push({ method, path: url.pathname, body });
      if (url.pathname === "/v1/documents/automation") {
        return method === "POST" ? answer({ ...rule, ...body }, 201) : answer([rule]);
      }
      if (url.pathname === "/v1/documents/automation/rule-a/preview") {
        return answer({
          rule,
          has_more: true,
          documents: [
            {
              id: "doc-a",
              title: "Rechnung A",
              updated_at: stamp,
              current_tags: [],
              add_tags: ["Strom"],
              add_to_collection: true,
              tag_limit_reached: false,
            },
            {
              id: "doc-b",
              title: "Rechnung B",
              updated_at: stamp,
              current_tags: [],
              add_tags: ["Strom"],
              add_to_collection: true,
              tag_limit_reached: false,
            },
            {
              id: "blocked",
              title: "Rechnung voll",
              updated_at: stamp,
              current_tags: [],
              add_tags: ["Strom"],
              add_to_collection: true,
              tag_limit_reached: true,
            },
          ],
        });
      }
      if (url.pathname === "/v1/documents/automation/rule-a/apply")
        return answer({ document_count: 1, collection_count: 1, tags_count: 1 });
      if (url.pathname === "/v1/documents/collections")
        return answer([collection, { id: "smart", name: "Smart", kind: "smart" }]);
      if (url.pathname === "/v1/documents/doc-a")
        return answer({ id: "doc-a", doc_type: "invoice", tags: ["Privat"] });
      return answer({ detail: "not_found" }, 404);
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("DocumentAutomation", () => {
  it("shows a read-only preview and applies only explicitly selected rows", async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByText("Stadtwerke");
    await user.click(screen.getByRole("button", { name: "Vorschau" }));
    await screen.findByText("Rechnung A");
    expect(screen.getByRole("button", { name: "0 Änderungen bestätigen" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /Rechnung voll/ })).toBeDisabled();
    expect(requests.filter((item) => item.method === "POST")).toHaveLength(0);
    await user.click(screen.getByRole("checkbox", { name: /Rechnung A/ }));
    await user.click(screen.getByRole("button", { name: "1 Änderung bestätigen" }));
    await waitFor(() =>
      expect(requests.find((item) => item.path.endsWith("/apply"))?.body).toEqual({
        expected_rule_updated_at: stamp,
        documents: [
          { id: "doc-a", updated_at: stamp, add_to_collection: true, add_tags: ["Strom"] },
        ],
      }),
    );
    expect(await screen.findByText(/1 Dokument bearbeitet/)).toBeInTheDocument();
  });

  it("prefills a rule from a filed document but does not save it until confirmed", async () => {
    const user = userEvent.setup();
    mount("doc-a");
    await user.click(screen.getByRole("button", { name: "Regel merken" }));
    expect(await screen.findByLabelText("Regelname")).toHaveValue("Ablage Energie");
    expect(screen.getByLabelText("Dokumenttyp")).toHaveValue("invoice");
    expect(screen.getByLabelText("Vorhandener Tag")).toHaveValue("Privat");
    expect(screen.getByLabelText("In manuelle Akte")).toHaveValue("collection-a");
    expect(screen.queryByRole("option", { name: "Smart" })).not.toBeInTheDocument();
    expect(requests.filter((item) => item.method === "POST")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Regel speichern" }));
    await waitFor(() =>
      expect(requests.find((item) => item.method === "POST")?.body).toMatchObject({
        name: "Ablage Energie",
        match_doc_type: "invoice",
        match_tag: "Privat",
        collection_id: "collection-a",
      }),
    );
  });

  it("hides write controls from a viewer", async () => {
    session.role = "viewer";
    const user = userEvent.setup();
    mount();
    await screen.findByText("Stadtwerke");
    expect(screen.queryByRole("button", { name: "Neue Regel" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Löschen" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Vorschau" }));
    await screen.findByText("Rechnung A");
    expect(screen.queryByRole("button", { name: /Änderungen bestätigen/ })).not.toBeInTheDocument();
  });
});
