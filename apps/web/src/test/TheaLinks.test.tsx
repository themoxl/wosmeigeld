import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { AssistantMessageList } from "../components/assistant/AssistantMessageList";
import { TheaLinks, VISIBLE_LINKS } from "../components/thea/TheaLinks";
import { safeTheaLink, safeTheaLinks } from "../lib/assistantLinks";
import { applyStreamEvent, createLiveRun, liveLinks } from "../lib/assistantLive";
import type { ChatDetail } from "../lib/assistantTypes";

// Verweise unter Antworten von Thea (docs/THEA.md 4.1/4.2): nur interne
// Pfade auf die Routen aus 4.1 werden gezeigt, alles andere verworfen.

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({ session: { access_token: "tok" } }),
}));
vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({ selectedHouseholdId: "hh-1" }),
}));

describe("safeTheaLink", () => {
  it.each([
    ["/fixkosten?contract_id=8f0c", "Vertrag"],
    ["/fixkosten?contract_id=8f0c&richtung=einnahmen", "Vertrag"],
    ["/erstattungen?case_id=c1", "Fall"],
    ["/erstattungen?document_id=d1", "Beleg"],
    ["/versicherungen?policy_id=p1", "Police"],
    ["/versicherungen?claim_id=s1", "Schaden"],
    ["/buchungen?transaction_id=t1", "Buchung"],
    ["/dokumente?document_id=h1", "Dokument"],
    ["/dokumente?collection_id=c1", "Sammlung"],
    ["/review", null],
    ["/erstattungen", null],
    ["/versicherungen", null],
    ["/vorhaben", null],
    ["/vorhaben/00000000-0000-0000-0000-000000000001?tab=kosten", "Vorhaben"],
    ["/foerderungen?program_id=00000000-0000-0000-0000-000000000001", "Förderung"],
    ["/foerderungen?tab=pruefung&project_id=p1&scenario_id=s1", "Fördercheck"],
    ["/lebensmittel?dish_id=d1", "Gericht"],
    ["/lebensmittel?tab=gerichte", null],
    ["/lebensmittel?tab=essensplan&week_start=2026-11-23", "Essensplan"],
  ])("lässt %s durch", (path, kind) => {
    expect(safeTheaLink({ label: "Ziel", path })).toEqual({ label: "Ziel", path, kind });
  });

  it.each([
    "https://evil.example/fixkosten",
    "//evil.example/review",
    "/\\evil.example/review",
    "javascript:alert(1)",
    "fixkosten?contract_id=1",
    "/einstellungen",
    "/vorhaben/kein-uuid",
    "/fixkosten/../einstellungen",
    "/review extra",
    "/buchungen\n?transaction_id=1",
    "",
  ])("verwirft %j", (path) => {
    expect(safeTheaLink({ label: "Ziel", path })).toBeNull();
  });

  it("verwirft kaputte Formen und leere Beschriftungen", () => {
    expect(safeTheaLink(null)).toBeNull();
    expect(safeTheaLink({ path: "/review" })).toBeNull();
    expect(safeTheaLink({ label: "   ", path: "/review" })).toBeNull();
    expect(safeTheaLink({ label: 3, path: "/review" })).toBeNull();
  });

  it("entdoppelt nach Pfad in der Reihenfolge des ersten Auftretens", () => {
    expect(
      safeTheaLinks([
        { label: "B", path: "/buchungen?transaction_id=1" },
        { label: "Fremd", path: "https://evil.example/" },
        { label: "R", path: "/review" },
        { label: "B nochmal", path: "/buchungen?transaction_id=1" },
      ]).map((link) => link.label),
    ).toEqual(["B", "R"]);
    expect(safeTheaLinks(undefined)).toEqual([]);
  });
});

function renderLinks(links: unknown[]) {
  return render(
    <MemoryRouter>
      <TheaLinks links={links} />
    </MemoryRouter>,
  );
}

describe("TheaLinks", () => {
  it("zeigt interne Verweise als Router-Links und verwirft externe", () => {
    renderLinks([
      { label: "Streaming", path: "/fixkosten?contract_id=8f0c" },
      { label: "Phishing", path: "https://evil.example/fixkosten" },
      { label: "Review-Inbox", path: "/review" },
      { label: "Hintertür", path: "//evil.example/review" },
    ]);
    const list = screen.getByRole("list", { name: "Verweise" });
    const links = within(list).getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(within(list).getByRole("link", { name: "Vertrag Streaming" })).toHaveAttribute(
      "href",
      "/fixkosten?contract_id=8f0c",
    );
    expect(within(list).getByRole("link", { name: "Review-Inbox" })).toHaveAttribute(
      "href",
      "/review",
    );
    expect(screen.queryByText("Phishing")).not.toBeInTheDocument();
    expect(screen.queryByText("Hintertür")).not.toBeInTheDocument();
  });

  it("zeigt nichts, wenn kein Verweis übrig bleibt", () => {
    const { container } = renderLinks([{ label: "Fremd", path: "https://evil.example" }]);
    expect(container).toBeEmptyDOMElement();
  });

  it("zeigt höchstens einige Verweise und klappt den Rest auf", () => {
    const links = Array.from({ length: VISIBLE_LINKS + 3 }, (_, index) => ({
      label: `Buchung ${index + 1}`,
      path: `/buchungen?transaction_id=t${index + 1}`,
    }));
    renderLinks(links);
    expect(screen.getAllByRole("link")).toHaveLength(VISIBLE_LINKS);
    const more = screen.getByRole("button", { name: "+3 weitere" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(screen.getAllByRole("link")).toHaveLength(VISIBLE_LINKS + 3);
    expect(screen.getByRole("button", { name: "weniger" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });
});

describe("Verweise unter einer Antwort", () => {
  it("zeigt ChatMessage.links unter der Antwort", () => {
    const chat: ChatDetail = {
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
          content: "Der Vertrag Streaming kostet 12,99 €.",
          status: "done",
          run_id: "run-1",
          created_at: "2026-11-28T10:00:00Z",
          error_code: null,
          error_message: null,
          numbers: null,
          context_meter: null,
          run_summary: null,
          links: [
            { label: "Streaming", path: "/fixkosten?contract_id=8f0c" },
            { label: "Fremd", path: "https://evil.example/" },
          ],
          proposals: [],
        },
      ],
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <AssistantMessageList
            chat={chat}
            live={null}
            liveRunId={null}
            onRetry={() => undefined}
            retryPending={false}
            retryError={null}
            onCancelRun={() => undefined}
            onReconnect={() => undefined}
            onOpenCompact={() => undefined}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const list = screen.getByRole("list", { name: "Verweise der Antwort" });
    expect(within(list).getAllByRole("link")).toHaveLength(1);
    expect(within(list).getByRole("link", { name: "Vertrag Streaming" })).toBeInTheDocument();
  });
});

describe("Live-Strom: Verweise und Vorschlagskarten", () => {
  it("sammelt tool_result.links, Karten und ihren Zustand", () => {
    let live = createLiveRun("run-1");
    live = applyStreamEvent(live, {
      type: "tool",
      seq: 1,
      key: "W1",
      name: "list_contracts",
      args: {},
    });
    live = applyStreamEvent(live, {
      type: "tool_result",
      seq: 2,
      key: "W1",
      status: "ok",
      row_count: 1,
      preview: "…",
      links: [{ label: "Streaming", path: "/fixkosten?contract_id=8f0c" }],
    });
    // aeltere Zeile ohne links
    live = applyStreamEvent(live, { type: "tool", seq: 3, key: "W2", name: "inbox", args: {} });
    live = applyStreamEvent(live, {
      type: "tool_result",
      seq: 4,
      key: "W2",
      status: "ok",
      row_count: 0,
      preview: "",
    });
    live = applyStreamEvent(live, {
      type: "proposal",
      seq: 5,
      id: "P1",
      key: "W1",
      kind: "assign_contract",
      title: "Zuordnen",
      explanation: "Bisher: keiner.",
      params: { path: { transaction_id: "t1" }, body: { target_contract_id: "c1" } },
      links: [{ label: "Streaming", path: "/fixkosten?contract_id=8f0c" }],
      state: "open",
    });
    expect(liveLinks(live)).toEqual([{ label: "Streaming", path: "/fixkosten?contract_id=8f0c" }]);
    expect(live.tools.find((tool) => tool.key === "W2")?.links).toEqual([]);
    expect(live.proposals.map((card) => [card.id, card.state])).toEqual([["P1", "open"]]);

    live = applyStreamEvent(live, {
      type: "proposal_state",
      seq: 6,
      id: "P1",
      state: "accepted",
      at: "2026-11-28T10:15:00+00:00",
    });
    expect(live.proposals[0]?.state).toBe("accepted");
    expect(live.lastSeq).toBe(6);
  });
});
