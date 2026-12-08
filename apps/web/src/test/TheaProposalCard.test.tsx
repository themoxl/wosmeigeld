import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TheaProposals } from "../components/thea/TheaProposalCard";
import { useAssistantChat } from "../hooks/useAssistant";
import type { AssistantProposal, ChatDetail, ProposalState } from "../lib/assistantTypes";

// Vorschlagskarten von Thea (docs/THEA.md 4.3): Register Art -> Aufruf mit
// der Sitzung des Nutzers, danach Zustand melden. Gefaelscht wird nur fetch -
// so pruefen die Tests Methode, Pfad und Koerper genau so, wie sie das Backend
// erreichen.

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ session: { access_token: "tok" }, accessToken: "tok" }),
}));
vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({ selectedHouseholdId: "hh-1" }),
}));

const TX = "5d1e0000-0000-4000-8000-000000000001";
const CONTRACT = "8f0c0000-0000-4000-8000-000000000002";
const CATEGORY = "c4a70000-0000-4000-8000-000000000003";
const CASE = "ca5e0000-0000-4000-8000-000000000004";
const DOC = "d0c00000-0000-4000-8000-000000000005";
const COLLECTION = "c0130000-0000-4000-8000-000000000006";
const OTHER_COLLECTION = "c0130000-0000-4000-8000-000000000007";
const OTHER_DOC = "d0c00000-0000-4000-8000-000000000008";
// Koerper von move_documents_to_collection (POST /v1/documents/organize/move).
const MOVE_BODY = {
  document_ids: [DOC, OTHER_DOC],
  collection_id: COLLECTION,
  from_collection_id: OTHER_COLLECTION,
};
const FILING_AT = "2026-11-29T14:03:12.123456+00:00";
// Koerper von file_document wie ihn das Werkzeug baut (POST /v1/documents/review).
const FILING_BODY = {
  document_ids: [DOC],
  state: "filed",
  changes: {
    expected_updated_at: FILING_AT,
    title: "Stadtwerke – Vertrag · 01.03.2026",
    add_tags: ["Verträge"],
    link: { entity_type: "contract", entity_id: CONTRACT },
    collection_ids: [COLLECTION],
  },
};

interface Call {
  method: string;
  path: string;
  body: unknown;
}

type Reply = { status: number; body: unknown };

const server = {
  calls: [] as Call[],
  proposal: null as AssistantProposal | null,
  /** Antworten je "METHODE pfad"; ein Array wird der Reihe nach verbraucht */
  replies: new Map<string, Reply | Reply[]>(),
};

function proposal(overrides: Partial<AssistantProposal>): AssistantProposal {
  return {
    id: "P1",
    seq: 13,
    key: "W3",
    kind: "assign_contract",
    title: "Buchung „Streamingdienst“ dem Vertrag „Streaming“ zuordnen",
    explanation: "Bisher: keinem Vertrag zugeordnet. Danach: Vertrag „Streaming“.",
    params: { path: { transaction_id: TX }, body: { target_contract_id: CONTRACT } },
    links: [
      { label: "Streamingdienst", path: `/buchungen?transaction_id=${TX}` },
      { label: "Streaming", path: `/fixkosten?contract_id=${CONTRACT}` },
    ],
    state: "open",
    ...overrides,
  };
}

function chatDetail(): ChatDetail {
  return {
    id: "chat-1",
    title: "Thea",
    reasoning_override: null,
    reasoning_capability: "switchable",
    summary: null,
    active_compaction_run_id: null,
    context_meter: null,
    messages: [
      {
        id: "a-1",
        seq: 2,
        role: "assistant",
        content: "Ich schlage eine Zuordnung vor.",
        status: "done",
        run_id: "run-1",
        created_at: "2026-11-28T10:00:00Z",
        error_code: null,
        error_message: null,
        numbers: null,
        context_meter: null,
        run_summary: null,
        links: [],
        proposals: server.proposal ? [server.proposal] : [],
      },
    ],
  };
}

function response({ status, body }: Reply): Response {
  const text = body === undefined ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "Content-Type": "application/json" }),
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function reply(key: string, value: Reply | Reply[]) {
  server.replies.set(key, value);
}

beforeEach(() => {
  server.calls = [];
  server.replies.clear();
  server.proposal = proposal({});
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      server.calls.push({ method, path, body });
      const key = `${method} ${path}`;
      const configured = server.replies.get(key);
      if (configured) {
        const next = Array.isArray(configured) ? configured.shift() : configured;
        if (next) return Promise.resolve(response(next));
      }
      if (method === "GET" && path === "/v1/assistant/chats/chat-1") {
        return Promise.resolve(response({ status: 200, body: chatDetail() }));
      }
      const state = /^\/v1\/assistant\/runs\/run-1\/proposals\/(P\d+)\/state$/.exec(path);
      if (method === "POST" && state && server.proposal) {
        server.proposal = { ...server.proposal, state: (body as { state: ProposalState }).state };
        return Promise.resolve(response({ status: 200, body: server.proposal }));
      }
      // Endpunkte der Arten: Erfolg mit leerem Objekt
      return Promise.resolve(response({ status: 200, body: {} }));
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function Harness() {
  const chat = useAssistantChat("chat-1");
  const message = chat.data?.messages.find((item) => item.role === "assistant");
  if (!message) return <p>lädt …</p>;
  return <TheaProposals runId={message.run_id} proposals={message.proposals} />;
}

function renderCards(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Harness />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return Object.assign(client, { unmountView: view.unmount });
}

const kindCalls = () =>
  server.calls.filter((call) => !call.path.startsWith("/v1/assistant/") && call.method !== "GET");
const stateCalls = () => server.calls.filter((call) => call.path.endsWith("/state"));

describe("Vorschlagskarte von Thea", () => {
  it("zeigt Titel, Erklärung, Verweise und einen gestrichelten offenen Zustand", async () => {
    renderCards();
    const card = await screen.findByTestId("thea-proposal");
    expect(card).toHaveClass("thea-proposal--open");
    expect(
      within(card).getByRole("heading", { name: /dem Vertrag „Streaming“ zuordnen/ }),
    ).toBeInTheDocument();
    expect(within(card).getByText(/Bisher: keinem Vertrag zugeordnet/)).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: /Streaming$/ })).toHaveAttribute(
      "href",
      `/fixkosten?contract_id=${CONTRACT}`,
    );
    expect(within(card).getByRole("button", { name: "Übernehmen" })).toBeEnabled();
    expect(within(card).getByRole("button", { name: "Verwerfen" })).toBeEnabled();
  });

  it.each([
    [
      "set_category",
      { path: { transaction_id: TX }, body: { category_id: CATEGORY, expected_version: 7 } },
      [
        {
          method: "PUT",
          path: `/v1/transactions/${TX}/category`,
          body: { category_id: CATEGORY, expected_version: 7 },
        },
      ],
    ],
    [
      "assign_contract",
      { path: { transaction_id: TX }, body: { target_contract_id: CONTRACT } },
      [
        {
          method: "POST",
          path: `/v1/contracts/transactions/${TX}/reassign`,
          body: { target_contract_id: CONTRACT },
        },
        // wie der Sammelfluss der Vertragsseite: danach Betragsverlauf nachrechnen
        {
          method: "POST",
          path: `/v1/contracts/${CONTRACT}/amount-history/recalculate`,
          body: null,
        },
      ],
    ],
    [
      "allocate_reimbursement",
      {
        path: { case_id: CASE },
        body: { transaction_id: TX, allocation_type: "reimbursement", amount_minor: 4250 },
      },
      [
        {
          method: "POST",
          path: `/v1/reimbursements/cases/${CASE}/allocations`,
          body: { transaction_id: TX, allocation_type: "reimbursement", amount_minor: 4250 },
        },
      ],
    ],
    [
      "link_document_case",
      {
        path: { document_id: DOC },
        body: { case_id: CASE, apply_decision: true, expected_case_version: 3, item_index: 1 },
      },
      [
        {
          method: "POST",
          path: `/v1/reimbursements/documents/${DOC}/case`,
          body: { case_id: CASE, apply_decision: true, expected_case_version: 3, item_index: 1 },
        },
      ],
    ],
    [
      "link_document",
      { path: { document_id: DOC }, body: { entity_type: "contract", entity_id: CONTRACT } },
      [
        {
          method: "POST",
          path: `/v1/documents/${DOC}/links`,
          body: { entity_type: "contract", entity_id: CONTRACT },
        },
      ],
    ],
    [
      "link_document",
      { path: { document_id: DOC }, body: { entity_type: "dish", entity_id: CONTRACT } },
      [
        {
          method: "POST",
          path: `/v1/documents/${DOC}/links`,
          body: { entity_type: "dish", entity_id: CONTRACT },
        },
      ],
    ],
    [
      "link_document",
      {
        path: { document_id: DOC },
        body: { entity_type: "funding_program_version", entity_id: CONTRACT },
      },
      [
        {
          method: "POST",
          path: `/v1/documents/${DOC}/links`,
          body: { entity_type: "funding_program_version", entity_id: CONTRACT },
        },
      ],
    ],
    [
      "add_document_to_collection",
      { path: { collection_id: COLLECTION, document_id: DOC }, body: {} },
      [
        {
          method: "PUT",
          path: `/v1/documents/collections/${COLLECTION}/documents/${DOC}`,
          body: null,
        },
      ],
    ],
    [
      "file_document",
      { body: FILING_BODY },
      [{ method: "POST", path: "/v1/documents/review", body: FILING_BODY }],
    ],
    [
      "file_document",
      { body: { ...FILING_BODY, changes: { expected_updated_at: FILING_AT } } },
      [
        {
          method: "POST",
          path: "/v1/documents/review",
          body: { ...FILING_BODY, changes: { expected_updated_at: FILING_AT } },
        },
      ],
    ],
    [
      "start_document_filing",
      { path: {}, body: { collection_id: COLLECTION, include_subfolders: false } },
      [
        {
          method: "POST",
          path: "/v1/documents/ai-filing/requests",
          body: { collection_id: COLLECTION, include_subfolders: false },
        },
      ],
    ],
    [
      "start_document_filing",
      { path: {}, body: { document_ids: [DOC, OTHER_DOC] } },
      [
        {
          method: "POST",
          path: "/v1/documents/ai-filing/requests",
          body: { document_ids: [DOC, OTHER_DOC] },
        },
      ],
    ],
    [
      "start_document_filing",
      { path: {}, body: { inbox: true } },
      [{ method: "POST", path: "/v1/documents/ai-filing/requests", body: { inbox: true } }],
    ],
    [
      "move_documents_to_collection",
      { path: {}, body: MOVE_BODY },
      [{ method: "POST", path: "/v1/documents/organize/move", body: MOVE_BODY }],
    ],
    [
      "move_documents_to_collection",
      { path: {}, body: { document_ids: [DOC], collection_id: COLLECTION } },
      [
        {
          method: "POST",
          path: "/v1/documents/organize/move",
          body: { document_ids: [DOC], collection_id: COLLECTION },
        },
      ],
    ],
  ])(
    "übernimmt %s mit genau dem Aufruf aus dem Register und meldet danach accepted",
    async (kind, params, expected) => {
      server.proposal = proposal({ kind, params });
      renderCards();
      fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));

      expect(await screen.findByText("✓ übernommen")).toBeInTheDocument();
      expect(kindCalls()).toEqual(expected);
      expect(stateCalls()).toEqual([
        {
          method: "POST",
          path: "/v1/assistant/runs/run-1/proposals/P1/state",
          body: { state: "accepted" },
        },
      ]);
      // erst der Endpunkt der Art, dann das Melden
      const kindIndex = server.calls.findIndex((call) => call.path === expected[0]!.path);
      const stateIndex = server.calls.findIndex((call) => call.path.endsWith("/state"));
      expect(kindIndex).toBeLessThan(stateIndex);
      const card = screen.getByTestId("thea-proposal");
      expect(card).toHaveClass("thea-proposal--accepted");
      expect(within(card).queryByRole("button")).not.toBeInTheDocument();
    },
  );

  it("lässt item_index weg, wenn die Karte keinen hat", async () => {
    server.proposal = proposal({
      kind: "link_document_case",
      params: {
        path: { document_id: DOC },
        body: { case_id: CASE, apply_decision: true, expected_case_version: 2 },
      },
    });
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    await screen.findByText("✓ übernommen");
    expect(kindCalls()[0]!.body).toEqual({
      case_id: CASE,
      apply_decision: true,
      expected_case_version: 2,
    });
  });

  it("zeigt einen Versionskonflikt (409) verständlich, meldet nichts und bleibt bedienbar", async () => {
    server.proposal = proposal({
      kind: "set_category",
      params: {
        path: { transaction_id: TX },
        body: { category_id: CATEGORY, expected_version: 7 },
      },
    });
    reply(`PUT /v1/transactions/${TX}/category`, [
      {
        status: 409,
        body: { detail: "version_conflict", expected_version: 7, current_version: 8, current: {} },
      },
    ]);
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Der Stand hat sich geändert");
    expect(alert).toHaveTextContent("version_conflict");
    expect(stateCalls()).toHaveLength(0);
    const card = screen.getByTestId("thea-proposal");
    expect(card).toHaveClass("thea-proposal--open");
    const accept = within(card).getByRole("button", { name: "Übernehmen" });
    expect(accept).toBeEnabled();

    // Zweiter Versuch geht wieder an den Endpunkt (diesmal mit Erfolg).
    fireEvent.click(accept);
    expect(await screen.findByText("✓ übernommen")).toBeInTheDocument();
    expect(kindCalls()).toHaveLength(2);
  });

  it("erklärt eine Überbuchung (409 transaction_overallocated)", async () => {
    server.proposal = proposal({
      kind: "allocate_reimbursement",
      params: {
        path: { case_id: CASE },
        body: { transaction_id: TX, allocation_type: "reimbursement", amount_minor: 100 },
      },
    });
    reply(`POST /v1/reimbursements/cases/${CASE}/allocations`, {
      status: 409,
      body: { detail: "transaction_overallocated" },
    });
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /schon vollständig zugeordnet.*Personen, die du nicht siehst/,
    );
    expect(stateCalls()).toHaveLength(0);
  });

  it("ruft den Endpunkt nicht doppelt, wenn nur das Melden scheiterte", async () => {
    server.proposal = proposal({
      kind: "allocate_reimbursement",
      params: {
        path: { case_id: CASE },
        body: { transaction_id: TX, allocation_type: "reimbursement", amount_minor: 100 },
      },
    });
    reply("POST /v1/assistant/runs/run-1/proposals/P1/state", [
      { status: 500, body: { detail: "Datenbank weg" } },
    ]);
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Die Änderung ist gespeichert – nur das Festhalten auf der Karte ist fehlgeschlagen",
    );
    expect(kindCalls()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Verwerfen" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Als übernommen festhalten" }));
    expect(await screen.findByText("✓ übernommen")).toBeInTheDocument();
    expect(kindCalls()).toHaveLength(1);
    expect(stateCalls()).toHaveLength(2);
  });

  it("merkt sich eine gespeicherte Änderung auch über einen Neuaufbau der Karte", async () => {
    server.proposal = proposal({
      kind: "allocate_reimbursement",
      params: {
        path: { case_id: CASE },
        body: { transaction_id: TX, allocation_type: "reimbursement", amount_minor: 100 },
      },
    });
    reply("POST /v1/assistant/runs/run-1/proposals/P1/state", [
      { status: 503, body: { detail: "kurz weg" } },
    ]);
    const client = renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    await screen.findByRole("alert");
    client.unmountView();

    renderCards(client);
    fireEvent.click(await screen.findByRole("button", { name: "Als übernommen festhalten" }));
    expect(await screen.findByText("✓ übernommen")).toBeInTheDocument();
    expect(kindCalls()).toHaveLength(1);
  });

  it("verwirft eine Karte, ohne einen Endpunkt der Art zu rufen", async () => {
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Verwerfen" }));
    expect(await screen.findByText("verworfen")).toBeInTheDocument();
    expect(kindCalls()).toHaveLength(0);
    expect(stateCalls()).toEqual([
      {
        method: "POST",
        path: "/v1/assistant/runs/run-1/proposals/P1/state",
        body: { state: "dismissed" },
      },
    ]);
    expect(screen.getByTestId("thea-proposal")).toHaveClass("thea-proposal--dismissed");
  });

  it("zeigt 409 assistant_proposal_settled und lädt den wahren Stand nach", async () => {
    reply("POST /v1/assistant/runs/run-1/proposals/P1/state", [
      {
        status: 409,
        body: {
          detail: {
            code: "assistant_proposal_settled",
            message: "Der Vorschlag ist schon verworfen.",
          },
        },
      },
    ]);
    renderCards();
    const dismiss = await screen.findByRole("button", { name: "Verwerfen" });
    // Ein anderes Fenster hat inzwischen verworfen.
    server.proposal = { ...server.proposal!, state: "dismissed" };
    fireEvent.click(dismiss);
    expect(await screen.findByRole("alert")).toHaveTextContent("schon entschieden");
    expect(await screen.findByText("verworfen")).toBeInTheDocument();
  });

  it("zeigt eine unbekannte Art nur mit Hinweis und ohne Knopf", async () => {
    server.proposal = proposal({ kind: "cancel_contract", params: { path: {}, body: {} } });
    renderCards();
    const card = await screen.findByTestId("thea-proposal");
    expect(within(card).getByText(/kennt die Web-App noch nicht/)).toBeInTheDocument();
    expect(within(card).queryByRole("button")).not.toBeInTheDocument();
  });

  it("bietet keinen Knopf an, wenn die Parameter nicht passen", async () => {
    server.proposal = proposal({
      kind: "assign_contract",
      params: {
        path: { transaction_id: "../../einstellungen" },
        body: { target_contract_id: CONTRACT },
      },
    });
    renderCards();
    const card = await screen.findByTestId("thea-proposal");
    expect(within(card).getByText(/unvollständig/)).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Übernehmen" })).not.toBeInTheDocument();
  });

  it("bietet link_document nur für die vereinbarten Ziele an", async () => {
    server.proposal = proposal({
      kind: "link_document",
      params: { path: { document_id: DOC }, body: { entity_type: "asset", entity_id: CONTRACT } },
    });
    renderCards();
    const card = await screen.findByTestId("thea-proposal");
    expect(within(card).getByText(/unvollständig/)).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Übernehmen" })).not.toBeInTheDocument();
  });

  it.each([
    ["mehrere Dokumente", { body: { ...FILING_BODY, document_ids: [DOC, CONTRACT] } }],
    ["Zustand inbox", { body: { ...FILING_BODY, state: "inbox" } }],
    ["ohne Stand", { body: { ...FILING_BODY, changes: { title: "X" } } }],
    [
      "unbekanntes Feld",
      { body: { ...FILING_BODY, changes: { ...FILING_BODY.changes, notes: "x" } } },
    ],
    [
      "fremdes Ziel",
      {
        body: {
          ...FILING_BODY,
          changes: { ...FILING_BODY.changes, link: { entity_type: "dish", entity_id: CONTRACT } },
        },
      },
    ],
    [
      "Pfad im Akten-Feld",
      { body: { ...FILING_BODY, changes: { ...FILING_BODY.changes, collection_ids: ["../x"] } } },
    ],
    ["Pfadparameter", { path: { document_id: DOC }, body: FILING_BODY }],
  ])("bietet file_document mit krummem Körper (%s) nicht an", async (_name, params) => {
    server.proposal = proposal({ kind: "file_document", params });
    renderCards();
    const card = await screen.findByTestId("thea-proposal");
    expect(within(card).getByText(/unvollständig/)).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Übernehmen" })).not.toBeInTheDocument();
  });

  it("legt bei file_document ein inzwischen geändertes Dokument nicht ab (409)", async () => {
    server.proposal = proposal({ kind: "file_document", params: { body: FILING_BODY } });
    reply("POST /v1/documents/review", {
      status: 409,
      body: { detail: "household_document_review_conflict" },
    });
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(
      await screen.findByText(/Das Dokument wurde seit dem Vorschlag geändert/),
    ).toBeInTheDocument();
    expect(stateCalls()).toEqual([]);
    expect(screen.getByRole("button", { name: "Übernehmen" })).toBeEnabled();
  });

  it("lädt nach file_document Posteingang, Akten und Ziele neu", async () => {
    server.proposal = proposal({ kind: "file_document", params: { body: FILING_BODY } });
    const client = renderCards();
    const spy = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    await screen.findByText("✓ übernommen");
    await waitFor(() => expect(spy).toHaveBeenCalled());
    const predicate = spy.mock.calls
      .map(([filters]) => filters?.predicate)
      .find((value): value is NonNullable<typeof value> => typeof value === "function");
    expect(predicate).toBeDefined();
    const matches = (key: unknown[]) =>
      predicate!({ queryKey: key } as unknown as Parameters<NonNullable<typeof predicate>>[0]);
    expect(matches(["household-documents", "hh-1", "summary"])).toBe(true);
    expect(matches(["household-documents", "hh-1", "collections", "all"])).toBe(true);
    expect(matches(["contracts", "hh-1"])).toBe(true);
    expect(matches(["reimbursement-cases", "hh-1"])).toBe(false);
  });

  it("meldet nach start_document_filing, wie viele Dokumente angefragt sind", async () => {
    server.proposal = proposal({
      kind: "start_document_filing",
      params: { path: {}, body: { inbox: true } },
    });
    reply("POST /v1/documents/ai-filing/requests", {
      status: 200,
      body: { run_id: "run-ki", requested: 12, task_id: "task-ki" },
    });
    const client = renderCards();
    const spy = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(
      await screen.findByText("KI-Ablage gestartet – 12 Dokumente angefragt."),
    ).toBeInTheDocument();
    expect(screen.getByText("✓ übernommen")).toBeInTheDocument();
    await waitFor(() => expect(spy).toHaveBeenCalled());
    const predicate = spy.mock.calls
      .map(([filters]) => filters?.predicate)
      .find((value): value is NonNullable<typeof value> => typeof value === "function");
    expect(predicate).toBeDefined();
    const matches = (key: unknown[]) =>
      predicate!({ queryKey: key } as unknown as Parameters<NonNullable<typeof predicate>>[0]);
    expect(matches(["household-documents", "hh-1", "ai-filing", "settings"])).toBe(true);
    expect(matches(["ai-tasks", "hh-1"])).toBe(true);
    expect(matches(["contracts", "hh-1"])).toBe(false);
  });

  it("sagt bei start_document_filing ohne angefragte Dokumente, dass nichts zu tun war", async () => {
    server.proposal = proposal({
      kind: "start_document_filing",
      params: { path: {}, body: { document_ids: [DOC] } },
    });
    reply("POST /v1/documents/ai-filing/requests", {
      status: 200,
      body: { run_id: null, requested: 0, task_id: null },
    });
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(await screen.findByText(/Kein Dokument angefragt/)).toBeInTheDocument();
  });

  it("meldet nach move_documents_to_collection Verschobenes, Vorhandenes und Übersprungenes", async () => {
    server.proposal = proposal({
      kind: "move_documents_to_collection",
      params: { path: {}, body: MOVE_BODY },
    });
    reply("POST /v1/documents/organize/move", {
      status: 200,
      body: {
        moved: 2,
        unchanged: 1,
        skipped: [{ document_id: OTHER_DOC, reason: "household_document_collection_scope" }],
      },
    });
    const client = renderCards();
    const spy = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    const note = await screen.findByText(/2 Dokumente verschoben\./);
    expect(note).toHaveTextContent("1 Dokument lag schon dort.");
    expect(note).toHaveTextContent("1 Dokument übersprungen");
    await waitFor(() => expect(spy).toHaveBeenCalled());
    const predicate = spy.mock.calls
      .map(([filters]) => filters?.predicate)
      .find((value): value is NonNullable<typeof value> => typeof value === "function");
    const matches = (key: unknown[]) =>
      predicate!({ queryKey: key } as unknown as Parameters<NonNullable<typeof predicate>>[0]);
    expect(matches(["household-documents", "hh-1", "collections", "all"])).toBe(true);
    expect(matches(["transactions", "hh-1"])).toBe(false);
  });

  it("sagt bei move_documents_to_collection ohne Herkunftsakte abgelegt", async () => {
    server.proposal = proposal({
      kind: "move_documents_to_collection",
      params: { path: {}, body: { document_ids: [DOC], collection_id: COLLECTION } },
    });
    reply("POST /v1/documents/organize/move", {
      status: 200,
      body: { moved: 1, unchanged: 0, skipped: [] },
    });
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(await screen.findByText("1 Dokument abgelegt.")).toBeInTheDocument();
  });

  it("erklärt eine verschwundene Akte bei move_documents_to_collection (404)", async () => {
    server.proposal = proposal({
      kind: "move_documents_to_collection",
      params: { path: {}, body: MOVE_BODY },
    });
    reply("POST /v1/documents/organize/move", {
      status: 404,
      body: { detail: "household_document_collection_not_found" },
    });
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Die Akte gibt es nicht mehr oder sie ist nicht mehr sichtbar.",
    );
    expect(stateCalls()).toEqual([]);
  });

  it.each([
    ["zwei Auswahlen", { path: {}, body: { inbox: true, document_ids: [DOC] } }],
    ["keine Auswahl", { path: {}, body: {} }],
    ["Unterakten ohne Akte", { path: {}, body: { inbox: true, include_subfolders: true } }],
    ["unbekanntes Feld", { path: {}, body: { inbox: true, scope: "all" } }],
    ["Pfad in der Dokumentliste", { path: {}, body: { document_ids: ["../x"] } }],
    ["Pfadparameter", { path: { document_id: DOC }, body: { inbox: true } }],
  ])("bietet start_document_filing mit krummem Körper (%s) nicht an", async (_name, params) => {
    server.proposal = proposal({ kind: "start_document_filing", params });
    renderCards();
    const card = await screen.findByTestId("thea-proposal");
    expect(within(card).getByText(/unvollständig/)).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Übernehmen" })).not.toBeInTheDocument();
  });

  it.each([
    ["ohne Dokumente", { path: {}, body: { document_ids: [], collection_id: COLLECTION } }],
    ["ohne Akte", { path: {}, body: { document_ids: [DOC] } }],
    ["Pfad im Akten-Feld", { path: {}, body: { document_ids: [DOC], collection_id: "../x" } }],
    [
      "unbekanntes Feld",
      { path: {}, body: { document_ids: [DOC], collection_id: COLLECTION, title: "X" } },
    ],
    ["Pfadparameter", { path: { collection_id: COLLECTION }, body: MOVE_BODY }],
  ])(
    "bietet move_documents_to_collection mit krummem Körper (%s) nicht an",
    async (_name, params) => {
      server.proposal = proposal({ kind: "move_documents_to_collection", params });
      renderCards();
      const card = await screen.findByTestId("thea-proposal");
      expect(within(card).getByText(/unvollständig/)).toBeInTheDocument();
      expect(within(card).queryByRole("button", { name: "Übernehmen" })).not.toBeInTheDocument();
    },
  );

  it("erklärt ein verschwundenes Ziel bei link_document (404)", async () => {
    server.proposal = proposal({
      kind: "link_document",
      params: {
        path: { document_id: DOC },
        body: { entity_type: "contract", entity_id: CONTRACT },
      },
    });
    reply(`POST /v1/documents/${DOC}/links`, {
      status: 404,
      body: { detail: "household_document_link_target_not_found" },
    });
    renderCards();
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(
      await screen.findByText(/Das Ziel der Verknüpfung gibt es nicht mehr/),
    ).toBeInTheDocument();
    expect(stateCalls()).toEqual([]);
    expect(screen.getByRole("button", { name: "Übernehmen" })).toBeEnabled();
  });

  it("lädt nach link_document Dokumente, Vertrag und Police neu", async () => {
    server.proposal = proposal({
      kind: "link_document",
      params: {
        path: { document_id: DOC },
        body: { entity_type: "contract", entity_id: CONTRACT },
      },
    });
    const client = renderCards();
    const spy = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    await screen.findByText("✓ übernommen");
    await waitFor(() => expect(spy).toHaveBeenCalled());
    const predicate = spy.mock.calls
      .map(([filters]) => filters?.predicate)
      .find((value): value is NonNullable<typeof value> => typeof value === "function");
    expect(predicate).toBeDefined();
    const matches = (key: unknown[]) =>
      predicate!({ queryKey: key } as unknown as Parameters<NonNullable<typeof predicate>>[0]);
    expect(matches(["household-documents", "hh-1", "detail", DOC])).toBe(true);
    expect(matches(["contract-document-check", "hh-1", CONTRACT])).toBe(true);
    expect(matches(["contracts", "hh-1"])).toBe(true);
    expect(matches(["insurance-policies", "hh-1"])).toBe(true);
    expect(matches(["reimbursement-cases", "hh-1"])).toBe(false);
  });

  it("lädt nach dem Übernehmen die betroffenen Caches neu", async () => {
    const client = renderCards();
    const spy = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    await screen.findByText("✓ übernommen");
    await waitFor(() => expect(spy).toHaveBeenCalled());
    const predicate = spy.mock.calls
      .map(([filters]) => filters?.predicate)
      .find((value): value is NonNullable<typeof value> => typeof value === "function");
    expect(predicate).toBeDefined();
    const matches = (key: unknown[]) =>
      predicate!({ queryKey: key } as unknown as Parameters<NonNullable<typeof predicate>>[0]);
    expect(matches(["contracts", "hh-1"])).toBe(true);
    expect(matches(["contract-occurrences", "hh-1"])).toBe(true);
    expect(matches(["transactions", "hh-1"])).toBe(true);
    expect(matches(["reimbursement-cases", "hh-1"])).toBe(false);
  });
});
