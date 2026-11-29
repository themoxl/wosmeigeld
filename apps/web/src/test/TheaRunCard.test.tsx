import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { RunCard } from "../components/assistant/RunCard";
import type { RunLog } from "../lib/assistantTypes";

// Laufkarte mit den Thea-Feldern: Werkzeugmodus (docs/THEA.md 4.8),
// Verweise je Werkzeugergebnis und Vorschlagskarten (docs/THEA.md 4.2, 4.3).

const api = vi.hoisted(() => ({ getAssistantRun: vi.fn() }));
vi.mock("../lib/assistantApi", () => api);
vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ session: { access_token: "tok" } }),
}));
vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({ selectedHouseholdId: "hh-1" }),
}));

function runLog(overrides: Partial<RunLog> = {}): RunLog {
  return {
    id: "run-1",
    chat_id: "chat-1",
    message_id: "a-1",
    mode: "answer",
    status: "done",
    end_reason: "answer",
    model_configured: "qwen3-8b",
    model_answering: "qwen3-8b",
    window: { loaded: 8192, cap: null, effective: 8192, source: "lmstudio" },
    reasoning_sent: null,
    started_at: "2026-11-28T10:00:00Z",
    finished_at: "2026-11-28T10:00:05Z",
    totals: {
      calls: 2,
      tool_calls: 1,
      prompt_tokens: 3000,
      completion_tokens: 200,
      reasoning_tokens: 0,
      duration_ms: 5000,
    },
    error_code: null,
    error_message: null,
    calls: [],
    tools: [
      {
        key: "W1",
        call_nr: 99,
        tool_name: "contracts",
        args: {},
        status: "ok",
        result_text: "1 Zeile",
        row_count: 1,
        duration_ms: 12,
        links: [
          { label: "Streaming", path: "/fixkosten?contract_id=8f0c" },
          { label: "Fremd", path: "https://evil.example/" },
        ],
      },
    ],
    events: [],
    proposals: [
      {
        id: "P1",
        seq: 9,
        key: "W1",
        kind: "assign_contract",
        title: "Zuordnen",
        explanation: "",
        params: {},
        links: [],
        state: "accepted",
      },
    ],
    tool_mode: "compact",
    open_tool_groups: ["vertraege", "fristen"],
    ...overrides,
  };
}

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RunCard runId="run-1" summary={null} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "KI-Lauf" }));
}

describe("Laufkarte mit Thea-Feldern", () => {
  it("nennt den kompakten Werkzeugmodus mit offenen Gruppen, Verweise und Karten", async () => {
    api.getAssistantRun.mockResolvedValue(runLog());
    renderCard();
    expect(await screen.findByTestId("assistant-run-tool-mode")).toHaveTextContent(
      "Werkzeuge kompakt · offen: Verträge, Fristen",
    );
    const proposals = screen.getByTestId("assistant-run-proposals");
    expect(proposals).toHaveTextContent("P1");
    expect(proposals).toHaveTextContent("assign_contract · aus W1 · übernommen");
    const links = screen.getByRole("list", { name: "Verweise aus W1" });
    expect(within(links).getAllByRole("link")).toHaveLength(1);
  });

  it("zeigt den vollen Modus und kommt ohne die neuen Felder aus", async () => {
    api.getAssistantRun.mockResolvedValue(runLog({ tool_mode: "full" }));
    renderCard();
    expect(await screen.findByText("Werkzeuge: alle")).toBeInTheDocument();
  });

  it("funktioniert mit einem älteren Protokoll ohne Thea-Felder", async () => {
    const legacy = runLog();
    delete legacy.tool_mode;
    delete legacy.open_tool_groups;
    delete legacy.proposals;
    api.getAssistantRun.mockResolvedValue(legacy);
    renderCard();
    expect(await screen.findByTestId("assistant-run-timeline")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant-run-tool-mode")).not.toBeInTheDocument();
    expect(screen.queryByTestId("assistant-run-proposals")).not.toBeInTheDocument();
  });
});
