import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantChat } from "../components/assistant/AssistantChat";
import { TheaGestalt } from "../components/thea/TheaGestalt";
import { TheaPill } from "../components/thea/TheaPill";
import { assistantKeys, useAssistantChat } from "../hooks/useAssistant";
import type { ChatDetail, ChatMessage } from "../lib/assistantTypes";
import {
  THEA_MOOD_TEXT,
  type TheaAvailabilityView,
  type TheaMood,
  UNKNOWN_AVAILABILITY,
  canAskThea,
  deriveTheaMood,
  isTheaShortcut,
  normalizeAvailability,
} from "../lib/assistantThea";

// Zustand von Thea: Verfuegbarkeit (GET /v1/ai/availability, docs/THEA.md
// 4.6) -> Gestalt, Eingabefeld, Hinweise; dazu Pille und Alt+T.

const authState = vi.hoisted(() => ({ userId: undefined as string | undefined }));

vi.mock("../auth/AuthProvider", () => ({
  useAuth: () => ({
    session: { access_token: "tok", user: { id: authState.userId } },
    accessToken: "tok",
  }),
}));
vi.mock("../household/HouseholdProvider", () => ({
  useHousehold: () => ({ selectedHouseholdId: "hh-1" }),
}));

const view = (state: TheaAvailabilityView["state"], extra: Partial<TheaAvailabilityView> = {}) => ({
  ...UNKNOWN_AVAILABILITY,
  state,
  message: "Klartext",
  ...extra,
});

describe("normalizeAvailability", () => {
  it("übernimmt die Antwort des Endpunkts", () => {
    expect(
      normalizeAvailability({
        state: "ready",
        provider: "anthropic",
        model: "claude",
        local: false,
        vision: true,
        context_window: 200000,
        message: "Thea ist bereit.",
        checked_at: "2026-11-28T10:00:00Z",
      }),
    ).toEqual({
      state: "ready",
      provider: "anthropic",
      model: "claude",
      local: false,
      message: "Thea ist bereit.",
    });
  });

  it.each([null, undefined, [], "ready", { state: "kaputt" }, { message: "ohne Zustand" }])(
    "macht aus %j den Zustand unknown",
    (data) => {
      expect(normalizeAvailability(data)).toEqual(UNKNOWN_AVAILABILITY);
    },
  );

  it("lässt das Eingabefeld nur bei aus/nicht eingerichtet weg", () => {
    expect(canAskThea(view("ready"))).toBe(true);
    expect(canAskThea(view("unreachable"))).toBe(true);
    expect(canAskThea(view("unknown"))).toBe(true);
    expect(canAskThea(view("disabled"))).toBe(false);
    expect(canAskThea(view("not_configured"))).toBe(false);
  });
});

describe("deriveTheaMood", () => {
  it.each<[TheaAvailabilityView["state"], boolean, number, TheaMood]>([
    ["ready", false, 0, "bereit"],
    ["unknown", false, 0, "bereit"],
    ["ready", true, 0, "denkt"],
    ["ready", false, 2, "wartet"],
    ["ready", true, 2, "denkt"],
    ["unreachable", false, 0, "schlaeft"],
    ["unreachable", false, 1, "schlaeft"],
    ["unreachable", true, 0, "denkt"],
    ["disabled", false, 0, "aus"],
    ["not_configured", true, 1, "aus"],
  ])("%s, läuft=%s, offene Karten=%s -> %s", (state, running, openProposals, mood) => {
    expect(deriveTheaMood({ availability: view(state), running, openProposals })).toBe(mood);
  });
});

describe("TheaGestalt", () => {
  it.each<TheaMood>(["bereit", "denkt", "wartet", "schlaeft", "aus"])(
    "zeigt den Zustand %s mit Bildbeschreibung",
    (mood) => {
      render(<TheaGestalt mood={mood} size="empty" />);
      const figure = screen.getByRole("img", { name: THEA_MOOD_TEXT[mood] });
      expect(figure).toHaveAttribute("data-mood", mood);
      expect(figure).toHaveClass(`thea-gestalt--${mood}`, "thea-gestalt--empty");
    },
  );

  it("ist neben Text rein schmückend", () => {
    render(<TheaGestalt mood="bereit" size="pill" decorative />);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByTestId("thea-gestalt")).toHaveAttribute("aria-hidden", "true");
  });
});

describe("isTheaShortcut", () => {
  const base = {
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    key: "t",
    code: "KeyT",
    repeat: false,
    isComposing: false,
    target: null as EventTarget | null,
  };

  it("erkennt Alt+T", () => {
    expect(isTheaShortcut(base)).toBe(true);
    expect(isTheaShortcut({ ...base, key: "T" })).toBe(true);
  });

  it("ignoriert AltGr, Strg, Umschalt, Meta und Wiederholung", () => {
    expect(isTheaShortcut({ ...base, ctrlKey: true })).toBe(false);
    expect(isTheaShortcut({ ...base, shiftKey: true })).toBe(false);
    expect(isTheaShortcut({ ...base, metaKey: true })).toBe(false);
    expect(isTheaShortcut({ ...base, altKey: false })).toBe(false);
    expect(isTheaShortcut({ ...base, repeat: true })).toBe(false);
  });

  it("nimmt macOS-Option+T nur außerhalb von Eingabefeldern", () => {
    const textarea = document.createElement("textarea");
    expect(isTheaShortcut({ ...base, key: "†" })).toBe(true);
    expect(isTheaShortcut({ ...base, key: "†", target: textarea })).toBe(false);
    expect(isTheaShortcut({ ...base, key: "t", target: textarea })).toBe(true);
    // Dvorak: physische T-Taste ist ein anderer Buchstabe
    expect(isTheaShortcut({ ...base, key: "y" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Verfuegbarkeit in Panel und Pille
// ---------------------------------------------------------------------------

let availabilityReply: { status: number; body: unknown } = { status: 200, body: {} };

function stubFetch(chatReply?: ChatDetail) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      const reply =
        path === "/v1/ai/availability"
          ? availabilityReply
          : {
              status: 200,
              body: path === "/v1/assistant/chats/chat-1" && chatReply ? chatReply : [],
            };
      const text = JSON.stringify(reply.body);
      return Promise.resolve({
        ok: reply.status < 400,
        status: reply.status,
        headers: new Headers(),
        text: () => Promise.resolve(text),
        json: () => Promise.resolve(reply.body),
      });
    }),
  );
}

function availability(state: string, extra: Record<string, unknown> = {}) {
  availabilityReply = {
    status: 200,
    body: {
      state,
      provider: "local",
      model: "qwen3-8b",
      local: true,
      vision: null,
      context_window: 32768,
      message: `Meldung zu ${state}`,
      checked_at: "2026-11-28T10:00:00Z",
      ...extra,
    },
  };
}

function withProviders(ui: ReactNode, seed?: (client: QueryClient) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(client);
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const renderChat = () =>
  withProviders(<AssistantChat chatId={null} onChatCreated={() => undefined} />);
const welcomeMood = () =>
  screen.getByTestId("thea-welcome").querySelector("[data-mood]")?.getAttribute("data-mood");

describe("Verfügbarkeit im Chat", () => {
  beforeEach(() => {
    stubFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("zeigt bei not_configured eine Erklärung mit Weg in die KI-Einstellungen statt der Eingabe", async () => {
    availability("not_configured");
    renderChat();
    const notice = await screen.findByTestId("thea-off-notice");
    expect(notice).toHaveTextContent("Thea ist noch nicht eingerichtet.");
    expect(notice).toHaveTextContent("Meldung zu not_configured");
    expect(screen.getByRole("link", { name: "Zu den KI-Einstellungen" })).toHaveAttribute(
      "href",
      "/einstellungen?tab=ki",
    );
    expect(screen.queryByRole("textbox", { name: "Frage an Thea" })).not.toBeInTheDocument();
    expect(welcomeMood()).toBe("aus");
  });

  it("nennt bei disabled die ausgeschaltete KI", async () => {
    availability("disabled");
    renderChat();
    expect(await screen.findByTestId("thea-off-notice")).toHaveTextContent(
      "Die KI ist in diesem Haushalt ausgeschaltet.",
    );
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("weist bei unreachable auf den Modellrechner hin, lässt aber fragen", async () => {
    availability("unreachable");
    renderChat();
    const notice = await screen.findByTestId("thea-sleep-notice");
    expect(notice).toHaveTextContent("Modellrechner nicht erreichbar");
    expect(screen.getByRole("textbox", { name: "Frage an Thea" })).toBeEnabled();
    expect(welcomeMood()).toBe("schlaeft");
    fireEvent.click(screen.getByRole("button", { name: "Erneut prüfen" }));
    await waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/v1/ai/availability")),
      ).toHaveLength(2),
    );
  });

  it("kennzeichnet dezent, wenn Daten das Heimnetz verlassen", async () => {
    availability("ready", { local: false, provider: "anthropic", model: "claude-x" });
    renderChat();
    expect(await screen.findByTestId("thea-privacy")).toHaveTextContent(
      "Fragen und gelesene Daten verlassen das Heimnetz (Modell claude-x).",
    );
    expect(screen.getByRole("textbox", { name: "Frage an Thea" })).toBeInTheDocument();
  });

  it("zeigt im Heimnetz kein Kennzeichen", async () => {
    availability("ready");
    renderChat();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByTestId("thea-privacy")).not.toBeInTheDocument();
  });

  it("behandelt 404 des Endpunkts als unbekannt und stört nichts", async () => {
    availabilityReply = { status: 404, body: { detail: "Not Found" } };
    renderChat();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.getByRole("textbox", { name: "Frage an Thea" })).toBeEnabled();
    expect(screen.queryByTestId("thea-off-notice")).not.toBeInTheDocument();
    expect(screen.queryByTestId("thea-sleep-notice")).not.toBeInTheDocument();
    expect(welcomeMood()).toBe("bereit");
  });

  it("bietet die Fragevorschläge zu Fristen, Bescheid und Review-Inbox an", async () => {
    availability("ready");
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Fristen" }));
    expect(screen.getByRole("textbox", { name: "Frage an Thea" })).toHaveValue(
      "Welche Fristen stehen an?",
    );
    expect(screen.queryByRole("button", { name: "Bescheid" })).not.toBeInTheDocument();
  });

  it("bietet einen Fragevorschlag zur Bedienungshilfe an", async () => {
    availability("ready");
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Hilfe" }));
    expect(screen.getByRole("textbox", { name: "Frage an Thea" })).toHaveValue(
      "Wie importiere ich meine Kontoauszüge, und welche Formate gehen?",
    );
  });
});

describe("Thea-Pille", () => {
  beforeEach(() => {
    stubFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("öffnet per Klick und Alt+T und zeigt die Gestalt im Zustand der Verfügbarkeit", async () => {
    availability("unreachable");
    const onToggle = vi.fn();
    withProviders(<TheaPill open={false} onToggle={onToggle} />);
    const pill = screen.getByRole("button", { name: "Thea" });
    expect(pill).toHaveAttribute("aria-keyshortcuts", "Alt+T");
    await waitFor(() => expect(pill).toHaveAttribute("data-mood", "schlaeft"));
    expect(screen.getByTestId("thea-announcement")).toHaveTextContent(THEA_MOOD_TEXT.schlaeft);

    fireEvent.click(pill);
    fireEvent.keyDown(window, { key: "t", code: "KeyT", altKey: true });
    fireEvent.keyDown(window, { key: "t", code: "KeyT", altKey: true, ctrlKey: true });
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it("steht bei offenem Panel nicht da, Alt+T schließt trotzdem", () => {
    availability("ready");
    const onToggle = vi.fn();
    withProviders(<TheaPill open onToggle={onToggle} />);
    expect(screen.queryByRole("button", { name: "Thea" })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "t", code: "KeyT", altKey: true });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

function cachedChat(message: Partial<ChatMessage>): ChatDetail {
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
        content: "",
        status: "done",
        run_id: "run-1",
        created_at: "2026-11-28T10:00:00Z",
        error_code: null,
        error_message: null,
        numbers: null,
        context_meter: null,
        run_summary: null,
        ...message,
      },
    ],
  };
}

describe("Thea-Pille: Zustand aus geladenen Chats", () => {
  beforeEach(() => {
    stubFetch();
    availability("ready");
  });

  afterEach(() => {
    authState.userId = undefined;
    vi.unstubAllGlobals();
  });

  it("zeigt beim Nutzerwechsel im selben Haushalt keine alten Chatdaten", async () => {
    const firstChat = cachedChat({ content: "Privater Chat" });
    authState.userId = "user-1";
    stubFetch(firstChat);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, rerender } = renderHook(() => useAssistantChat("chat-1"), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await waitFor(() => expect(result.current.data).toEqual(firstChat));

    authState.userId = "user-2";
    stubFetch(cachedChat({ content: "Eigener Chat" }));
    rerender();

    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(result.current.data?.messages[0]?.content).toBe("Eigener Chat"));
  });

  it("wartet mit Zähler, solange die letzte Antwort eine offene Karte hat", async () => {
    withProviders(<TheaPill open={false} onToggle={() => undefined} />, (client) => {
      client.setQueryData(
        assistantKeys.chat("hh-1", "chat-1"),
        cachedChat({
          proposals: [
            {
              id: "P1",
              seq: 5,
              key: "W1",
              kind: "set_category",
              title: "Kategorie setzen",
              explanation: "",
              params: {},
              links: [],
              state: "open",
            },
          ],
        }),
      );
    });
    const pill = screen.getByRole("button", { name: "Thea" });
    await waitFor(() => expect(pill).toHaveAttribute("data-mood", "wartet"));
    expect(pill).toHaveAccessibleDescription(
      "Thea wartet auf deine Entscheidung · 1 offener Vorschlag",
    );
  });

  it("denkt, solange ein Lauf aktiv ist, und hält dessen Strom", async () => {
    // Strom, der offen bleibt, ohne etwas zu liefern
    const fetchMock = vi.mocked(fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) =>
      String(input).includes("/v1/assistant/runs/run-1/stream")
        ? Promise.resolve({
            ok: true,
            status: 200,
            body: new ReadableStream<Uint8Array>({ start: () => undefined }),
          } as unknown as Response)
        : base(input, init),
    );
    withProviders(<TheaPill open={false} onToggle={() => undefined} />, (client) => {
      client.setQueryData(assistantKeys.chat("hh-1", "chat-1"), cachedChat({ status: "running" }));
    });
    const pill = screen.getByRole("button", { name: "Thea" });
    expect(pill).toHaveAttribute("data-mood", "denkt");
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/runs/run-1/stream"))).toBe(
        true,
      ),
    );
  });
});
