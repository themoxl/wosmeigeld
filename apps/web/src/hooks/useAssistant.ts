// Datenschicht des KI-Felds: React Query fuer Chatliste, Chat und
// Laufprotokoll, dazu der Live-Zustand eines laufenden Laufs.
//
// Live-Zustand: Die Strom-Ereignisse landen im Query-Cache unter
// assistantKeys.live(...). Den Strom selbst haelt ein Register je
// QueryClient - zeigen Seitenpanel und Seite /assistent denselben Chat, gibt es
// trotzdem nur EINE Verbindung. Wer den Lauf zeigt, haelt den Strom
// (Referenzzaehlung); geht der Letzte, endet er nach kurzer Gnadenfrist
// (React StrictMode baut Effekte doppelt auf, ein Panel schliesst und oeffnet).
// Je Chat wird nur der vorderste aktive Lauf gestreamt; die Browser erlauben
// nur wenige offene Verbindungen je Server.

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import {
  cancelAssistantRun,
  compactAssistantChat,
  createAssistantChat,
  deleteAssistantChat,
  getAssistantChat,
  getAssistantRun,
  listAssistantChats,
  openAssistantRunStream,
  retryAssistantRun,
  sendAssistantMessage,
  setAssistantProposalState,
  updateAssistantChat,
} from "../lib/assistantApi";
import {
  matchesInvalidationRoots,
  prepareProposal,
  proposalErrorCode,
  proposalInvalidationRoots,
} from "../lib/assistantProposals";
import {
  type TheaAvailabilityView,
  type TheaMood,
  deriveTheaMood,
  normalizeAvailability,
} from "../lib/assistantThea";
import { useAIAvailability } from "./useAISettings";
import {
  type LiveRunState,
  applyConnection,
  applyOutcome,
  applyStreamEvent,
  createLiveRun,
} from "../lib/assistantLive";
import { type AssistantStreamOutcome, readAssistantStream } from "../lib/assistantStream";
import type {
  AssistantProposal,
  AssistantStreamEvent,
  ChatCreateInput,
  ChatDetail,
  ChatListItem,
  ChatMessage,
  ChatUpdateInput,
  MessageStatus,
  ReasoningOverride,
  RunLog,
  SendMessageInput,
  SendResponse,
} from "../lib/assistantTypes";

export const assistantKeys = {
  chats: (householdId: string) => ["assistant", householdId, "chats"] as const,
  chat: (householdId: string, chatId: string) =>
    ["assistant", householdId, "chat", chatId] as const,
  run: (householdId: string, runId: string) => ["assistant", householdId, "run", runId] as const,
  live: (householdId: string, runId: string) => ["assistant", householdId, "live", runId] as const,
};

/** Gnadenfrist, bevor ein nicht mehr gezeigter Strom geschlossen wird. */
const RELEASE_GRACE_MS = 2_000;
/** Strom-Ereignisse werden gebuendelt gezeichnet, nicht je Token. */
const LIVE_FLUSH_MS = 80;

export function isActiveStatus(status: MessageStatus | null | undefined): boolean {
  return status === "queued" || status === "running";
}

export function newAssistantRequestId(): string {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `assistant-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function useAssistantContext() {
  const { session } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const token = session?.access_token ?? "";
  const householdId = selectedHouseholdId ?? "";
  return { token, householdId, enabled: Boolean(token && householdId) };
}

// ---------------------------------------------------------------------------
// Cache-Helfer
// ---------------------------------------------------------------------------

function mergeMessages(messages: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map(messages.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((left, right) => left.seq - right.seq);
}

function patchChat(
  queryClient: QueryClient,
  householdId: string,
  chatId: string,
  update: (chat: ChatDetail) => ChatDetail,
) {
  queryClient.setQueryData<ChatDetail>(assistantKeys.chat(householdId, chatId), (current) =>
    current ? update(current) : current,
  );
}

async function applySendResponse(
  queryClient: QueryClient,
  householdId: string,
  chatId: string,
  response: SendResponse,
) {
  // Ein GET des Chats, das vor dem Senden losging, darf die neuen Nachrichten
  // nicht mit seinem aelteren Stand ueberschreiben.
  await queryClient.cancelQueries({ queryKey: assistantKeys.chat(householdId, chatId) });
  patchChat(queryClient, householdId, chatId, (chat) => ({
    ...chat,
    messages: mergeMessages(chat.messages, [response.user_message, response.assistant_message]),
  }));
  // Warteplatz aus der Antwort, bis der Strom den ersten Stand liefert.
  queryClient.setQueryData<LiveRunState | null>(
    assistantKeys.live(householdId, response.run_id),
    (current) =>
      current ??
      createLiveRun(response.run_id, {
        status: response.assistant_message.status,
        queuePosition: response.queue_position,
      }),
  );
}

// ---------------------------------------------------------------------------
// Abfragen
// ---------------------------------------------------------------------------

export function useAssistantChats(active = true) {
  const { token, householdId, enabled } = useAssistantContext();
  return useQuery<ChatListItem[]>({
    queryKey: assistantKeys.chats(householdId),
    queryFn: () => listAssistantChats(token, householdId),
    enabled: enabled && active,
  });
}

/**
 * `background`: nur beobachten (Thea-Pille haelt den Chat eines laufenden
 * Auftrags im Cache), beim Einhaengen nicht neu laden.
 */
export function useAssistantChat(chatId: string | null, options: { background?: boolean } = {}) {
  const { token, householdId, enabled } = useAssistantContext();
  return useQuery<ChatDetail>({
    queryKey: assistantKeys.chat(householdId, chatId ?? ""),
    queryFn: () => getAssistantChat(token, householdId, chatId as string),
    enabled: enabled && Boolean(chatId),
    ...(options.background ? { refetchOnMount: false } : {}),
  });
}

/** Laufprotokoll - erst laden, wenn jemand die Laufkarte aufklappt. */
export function useAssistantRunLog(runId: string | null, open: boolean) {
  const { token, householdId, enabled } = useAssistantContext();
  return useQuery<RunLog>({
    queryKey: assistantKeys.run(householdId, runId ?? ""),
    queryFn: () => getAssistantRun(token, householdId, runId as string),
    enabled: enabled && open && Boolean(runId),
    staleTime: 60_000,
  });
}

// ---------------------------------------------------------------------------
// Aenderungen
// ---------------------------------------------------------------------------

export function useCreateAssistantChat() {
  const { token, householdId } = useAssistantContext();
  const queryClient = useQueryClient();
  return useMutation<ChatDetail, Error, ChatCreateInput>({
    mutationFn: (input) => createAssistantChat(token, householdId, input),
    onSuccess: (chat) => {
      queryClient.setQueryData(assistantKeys.chat(householdId, chat.id), chat);
      void queryClient.invalidateQueries({ queryKey: assistantKeys.chats(householdId) });
    },
  });
}

export function useDeleteAssistantChat() {
  const { token, householdId } = useAssistantContext();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (chatId) => deleteAssistantChat(token, householdId, chatId),
    onSuccess: (_result, chatId) => {
      queryClient.setQueryData<ChatListItem[]>(assistantKeys.chats(householdId), (current) =>
        current?.filter((chat) => chat.id !== chatId),
      );
      queryClient.removeQueries({ queryKey: assistantKeys.chat(householdId, chatId) });
    },
  });
}

/** PATCH eines Chats; der Denken-Schalter springt sofort um und faellt bei Fehler zurueck. */
export function useUpdateAssistantChat() {
  const { token, householdId } = useAssistantContext();
  const queryClient = useQueryClient();
  return useMutation<
    ChatDetail,
    Error,
    { chatId: string; input: ChatUpdateInput },
    { previous: ChatDetail | undefined }
  >({
    mutationFn: ({ chatId, input }) => updateAssistantChat(token, householdId, chatId, input),
    onMutate: ({ chatId, input }) => {
      const key = assistantKeys.chat(householdId, chatId);
      const previous = queryClient.getQueryData<ChatDetail>(key);
      if (previous) queryClient.setQueryData<ChatDetail>(key, { ...previous, ...input });
      return { previous };
    },
    onError: (_error, { chatId }, context) => {
      if (context?.previous) {
        queryClient.setQueryData(assistantKeys.chat(householdId, chatId), context.previous);
      }
    },
    onSuccess: (chat) => {
      queryClient.setQueryData(assistantKeys.chat(householdId, chat.id), chat);
      void queryClient.invalidateQueries({ queryKey: assistantKeys.chats(householdId) });
    },
  });
}

export function useSendAssistantMessage() {
  const { token, householdId } = useAssistantContext();
  const queryClient = useQueryClient();
  return useMutation<SendResponse, Error, { chatId: string; input: SendMessageInput }>({
    mutationFn: ({ chatId, input }) => sendAssistantMessage(token, householdId, chatId, input),
    onSuccess: async (response, { chatId }) => {
      await applySendResponse(queryClient, householdId, chatId, response);
      void queryClient.invalidateQueries({ queryKey: assistantKeys.chats(householdId) });
    },
  });
}

export function useRetryAssistantRun(chatId: string | null) {
  const { token, householdId } = useAssistantContext();
  const queryClient = useQueryClient();
  return useMutation<SendResponse, Error, { runId: string; reasoningOverride?: ReasoningOverride }>(
    {
      mutationFn: ({ runId, reasoningOverride }) =>
        retryAssistantRun(
          token,
          householdId,
          runId,
          reasoningOverride === undefined ? {} : { reasoning_override: reasoningOverride },
        ),
      onSuccess: async (response) => {
        if (chatId) await applySendResponse(queryClient, householdId, chatId, response);
      },
    },
  );
}

export function useCancelAssistantRun(chatId: string | null) {
  const { token, householdId } = useAssistantContext();
  const queryClient = useQueryClient();
  return useMutation<{ status: MessageStatus }, Error, string>({
    mutationFn: (runId) => cancelAssistantRun(token, householdId, runId),
    onSuccess: ({ status }, runId) => {
      if (!chatId) return;
      patchChat(queryClient, householdId, chatId, (chat) => ({
        ...chat,
        messages: chat.messages.map((message) =>
          message.run_id === runId ? { ...message, status } : message,
        ),
      }));
      void queryClient.invalidateQueries({ queryKey: assistantKeys.chat(householdId, chatId) });
    },
  });
}

export function useCompactAssistantChat(chatId: string | null) {
  const { token, householdId } = useAssistantContext();
  return useMutation<{ run_id: string }, Error, { focus?: string }>({
    mutationFn: (input) => compactAssistantChat(token, householdId, chatId as string, input),
  });
}

// ---------------------------------------------------------------------------
// Live-Strom
// ---------------------------------------------------------------------------

interface StreamAuth {
  token: string;
  householdId: string;
  chatId: string;
}

interface StreamEntry {
  refs: number;
  /** Zuletzt gesehene Anmeldung; ein erneuerter Token gilt fuer die naechste Verbindung. */
  auth: StreamAuth;
  /** null = gerade keine Verbindung (verloren, abgeschlossen oder freigegeben) */
  controller: AbortController | null;
  releaseTimer: ReturnType<typeof setTimeout> | null;
}

const registries = new WeakMap<QueryClient, Map<string, StreamEntry>>();

function registryFor(queryClient: QueryClient): Map<string, StreamEntry> {
  let registry = registries.get(queryClient);
  if (!registry) {
    registry = new Map();
    registries.set(queryClient, registry);
  }
  return registry;
}

const entryId = (householdId: string, runId: string) => `${householdId}:${runId}`;

function finishRun(
  queryClient: QueryClient,
  auth: StreamAuth,
  runId: string,
  final: ChatMessage | null,
) {
  const { householdId, chatId } = auth;
  if (final) {
    // Nur eine Nachricht ersetzen, die der Chat schon kennt; alles andere
    // (z. B. eine Verdichtung) kommt mit dem Neuladen.
    patchChat(queryClient, householdId, chatId, (chat) =>
      chat.messages.some((message) => message.id === final.id)
        ? {
            ...chat,
            messages: mergeMessages(chat.messages, [final]),
            context_meter: final.context_meter ?? chat.context_meter,
          }
        : chat,
    );
  }
  void queryClient.invalidateQueries({ queryKey: assistantKeys.chat(householdId, chatId) });
  void queryClient.invalidateQueries({ queryKey: assistantKeys.chats(householdId) });
  void queryClient.invalidateQueries({ queryKey: assistantKeys.run(householdId, runId) });
}

function startRunStream(queryClient: QueryClient, runId: string, entry: StreamEntry) {
  const controller = new AbortController();
  entry.controller = controller;
  const key = assistantKeys.live(entry.auth.householdId, runId);
  const update = (change: (state: LiveRunState) => LiveRunState) =>
    queryClient.setQueryData<LiveRunState | null>(key, (current) =>
      change(current ?? createLiveRun(runId)),
    );

  // Token-Stroeme kommen schneller, als es sich zu zeichnen lohnt: sammeln
  // und hoechstens alle LIVE_FLUSH_MS in den Cache schreiben.
  let pending: AssistantStreamEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    update((state) => batch.reduce(applyStreamEvent, state));
  };

  const current = queryClient.getQueryData<LiveRunState | null>(key);
  void readAssistantStream({
    after: current?.lastSeq ?? null,
    signal: controller.signal,
    open: (after, signal) =>
      openAssistantRunStream(entry.auth.token, entry.auth.householdId, runId, after, signal),
    onEvent: (event) => {
      pending.push(event);
      if (event.type === "delta" || event.type === "think" || event.type === "targs") {
        flushTimer ??= setTimeout(flush, LIVE_FLUSH_MS);
      } else {
        flush();
      }
    },
    onConnection: (connection) => {
      flush();
      update((state) => applyConnection(state, connection));
    },
    onInvalidLine: () => update((state) => ({ ...state, invalidLines: state.invalidLines + 1 })),
  }).then((outcome: AssistantStreamOutcome) => {
    flush();
    if (entry.controller === controller) entry.controller = null;
    update((state) => applyOutcome(state, outcome));
    if (outcome.kind === "done" || outcome.kind === "error") {
      finishRun(
        queryClient,
        entry.auth,
        runId,
        outcome.kind === "done" ? outcome.message : outcome.messageObj,
      );
    }
  });
}

function retainRunStream(queryClient: QueryClient, runId: string, auth: StreamAuth): () => void {
  const registry = registryFor(queryClient);
  const id = entryId(auth.householdId, runId);
  let entry = registry.get(id);
  if (!entry) {
    entry = { refs: 0, auth, controller: null, releaseTimer: null };
    registry.set(id, entry);
  }
  const held = entry;
  held.refs += 1;
  held.auth = auth;
  if (held.releaseTimer) {
    clearTimeout(held.releaseTimer);
    held.releaseTimer = null;
  }
  const live = queryClient.getQueryData<LiveRunState | null>(
    assistantKeys.live(auth.householdId, runId),
  );
  if (!held.controller && !live?.final) startRunStream(queryClient, runId, held);

  return () => {
    held.refs -= 1;
    if (held.refs > 0) return;
    held.releaseTimer = setTimeout(() => {
      held.releaseTimer = null;
      if (held.refs > 0) return;
      held.controller?.abort();
      held.controller = null;
      registry.delete(id);
    }, RELEASE_GRACE_MS);
  };
}

export interface AssistantLiveHandle {
  state: LiveRunState | null;
  /** Neuer Verbindungsversuch nach "Verbindung verloren". */
  reconnect: () => void;
}

/**
 * Live-Zustand eines Laufs. Mit `retain` haelt die Komponente den Strom
 * offen; ohne liest sie nur, was schon im Cache steht.
 */
export function useAssistantLiveRun(
  chatId: string | null,
  runId: string | null,
  retain: boolean,
): AssistantLiveHandle {
  const { token, householdId } = useAssistantContext();
  const queryClient = useQueryClient();
  const { data } = useQuery<LiveRunState | null>({
    queryKey: assistantKeys.live(householdId, runId ?? ""),
    // Wird nie abgefragt: den Inhalt schreibt allein der Strom.
    queryFn: () => null,
    enabled: false,
    initialData: null,
    staleTime: Infinity,
  });

  useEffect(() => {
    if (!retain || !runId || !chatId || !token || !householdId) return undefined;
    return retainRunStream(queryClient, runId, { token, householdId, chatId });
  }, [queryClient, retain, runId, chatId, token, householdId]);

  const reconnect = useCallback(() => {
    if (!runId) return;
    const entry = registryFor(queryClient).get(entryId(householdId, runId));
    if (!entry || entry.controller) return;
    queryClient.setQueryData<LiveRunState | null>(
      assistantKeys.live(householdId, runId),
      (current) =>
        current ? { ...current, connection: "connecting", connectionNote: null } : current,
    );
    startRunStream(queryClient, runId, entry);
  }, [queryClient, householdId, runId]);

  return { state: runId ? (data ?? null) : null, reconnect };
}

// ---------------------------------------------------------------------------
// Thea: Verfuegbarkeit, Vorschlagskarten, Aktivitaet (docs/THEA.md)
// ---------------------------------------------------------------------------

/**
 * Verfuegbarkeit von Thea (GET /v1/ai/availability, 4.6). Selten gefragt:
 * kein Dauerpolling - neu gelesen wird beim Oeffnen (neuer Beobachter) nach
 * Ablauf der staleTime des Hooks und nach dem Speichern der KI-Einstellungen
 * (dort invalidiert). Ein Fehler der Abfrage (z. B. 404 eines aelteren
 * Servers) heisst "unknown" und stoert nichts.
 */
export function useTheaAvailability(): {
  view: TheaAvailabilityView;
  refresh: () => void;
  refreshing: boolean;
} {
  const query = useAIAvailability({ refetchInterval: false });
  const view = useMemo(
    () => normalizeAvailability(query.isError ? null : query.data),
    [query.data, query.isError],
  );
  const { refetch } = query;
  const refresh = useCallback(() => {
    void refetch();
  }, [refetch]);
  return { view, refresh, refreshing: query.isFetching };
}

export interface TheaActivity {
  /** vorderster aktiver Lauf eines geladenen Chats (fuer die Pille) */
  activeRun: { chatId: string; runId: string } | null;
  /** offene Vorschlagskarten der jeweils letzten Antwort geladener Chats */
  openProposals: number;
}

function liveOf(queryClient: QueryClient, householdId: string, runId: string | null) {
  return runId
    ? (queryClient.getQueryData<LiveRunState | null>(assistantKeys.live(householdId, runId)) ??
        null)
    : null;
}

function activitySnapshot(queryClient: QueryClient, householdId: string): string {
  let activeRun: TheaActivity["activeRun"] = null;
  let openProposals = 0;
  if (householdId) {
    const chats = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["assistant", householdId, "chat"] });
    for (const query of chats) {
      const chat = query.state.data as ChatDetail | undefined;
      if (!chat || !Array.isArray(chat.messages)) continue;
      let last: ChatMessage | null = null;
      for (const message of chat.messages) {
        if (message.role !== "assistant") continue;
        last = message;
        if (activeRun || !message.run_id || !isActiveStatus(message.status)) continue;
        const live = liveOf(queryClient, householdId, message.run_id);
        // Abgeschlossen oder vom Server abgelehnt: nicht mehr "denkt".
        if (!live || (!live.final && live.connection !== "lost")) {
          activeRun = { chatId: chat.id, runId: message.run_id };
        }
      }
      if (last) {
        const live = liveOf(queryClient, householdId, last.run_id);
        const cards = live && live.proposals.length ? live.proposals : (last.proposals ?? []);
        openProposals += cards.filter((card) => card.state === "open").length;
      }
    }
  }
  return JSON.stringify({ activeRun, openProposals });
}

/**
 * Was Thea gerade tut - aus dem Query-Cache der geladenen Chats und
 * Live-Laeufe, ohne eigene Abfrage. Als Zeichenkette verglichen, damit
 * useSyncExternalStore nur bei echten Aenderungen neu zeichnet.
 */
export function useTheaActivity(): TheaActivity {
  const queryClient = useQueryClient();
  const { householdId } = useAssistantContext();
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  const snapshot = useSyncExternalStore(subscribe, () =>
    activitySnapshot(queryClient, householdId),
  );
  return useMemo(() => JSON.parse(snapshot) as TheaActivity, [snapshot]);
}

export interface TheaStatus {
  availability: TheaAvailabilityView;
  activity: TheaActivity;
  mood: TheaMood;
  refreshAvailability: () => void;
  refreshingAvailability: boolean;
}

/** Verfuegbarkeit + Aktivitaet -> Zustand der Gestalt (lib/assistantThea.ts). */
export function useTheaStatus(): TheaStatus {
  const { view, refresh, refreshing } = useTheaAvailability();
  const activity = useTheaActivity();
  const mood = deriveTheaMood({
    availability: view,
    running: activity.activeRun !== null,
    openProposals: activity.openProposals,
  });
  return {
    availability: view,
    activity,
    mood,
    refreshAvailability: refresh,
    refreshingAvailability: refreshing,
  };
}

/** Neuer Zustand einer Karte in alle Caches, die sie zeigen. */
function patchProposal(
  queryClient: QueryClient,
  householdId: string,
  runId: string,
  updated: AssistantProposal,
) {
  const merge = (cards: AssistantProposal[] | undefined) =>
    cards?.map((card) =>
      card.id === updated.id
        ? { ...card, ...updated, links: updated.links?.length ? updated.links : card.links }
        : card,
    );
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: ["assistant", householdId, "chat"] })) {
    queryClient.setQueryData<ChatDetail>(query.queryKey, (chat) =>
      chat && chat.messages.some((message) => message.run_id === runId)
        ? {
            ...chat,
            messages: chat.messages.map((message) =>
              message.run_id === runId && message.proposals
                ? { ...message, proposals: merge(message.proposals) }
                : message,
            ),
          }
        : chat,
    );
  }
  queryClient.setQueryData<LiveRunState | null>(assistantKeys.live(householdId, runId), (live) =>
    live ? { ...live, proposals: merge(live.proposals) ?? [] } : live,
  );
  queryClient.setQueryData<RunLog>(assistantKeys.run(householdId, runId), (log) =>
    log && log.proposals ? { ...log, proposals: merge(log.proposals) } : log,
  );
}

/**
 * Karten, deren Aenderung schon gespeichert ist, deren Zustand aber noch nicht
 * gemeldet werden konnte - je QueryClient, damit es auch ein Neuaufbau der
 * Karte uebersteht (Live-Antwort -> gespeicherte Antwort).
 */
const appliedProposals = new WeakMap<QueryClient, Set<string>>();

function appliedSet(queryClient: QueryClient): Set<string> {
  let set = appliedProposals.get(queryClient);
  if (!set) {
    set = new Set();
    appliedProposals.set(queryClient, set);
  }
  return set;
}

const appliedKey = (householdId: string, runId: string, proposalId: string) =>
  `${householdId}:${runId}:${proposalId}`;

export interface AcceptProposalInput {
  runId: string;
  proposal: AssistantProposal;
  /** Die Aenderung ist schon durch, nur das Melden fehlt noch (kein zweiter Aufruf!) */
  alreadyApplied?: boolean;
  /** Wird direkt nach dem erfolgreichen Aufruf der Art gerufen */
  onApplied?: (note: string | null) => void;
}

/**
 * Uebernehmen und Verwerfen einer Vorschlagskarte (docs/THEA.md 4.3).
 *
 * Uebernehmen: Endpunkt der Art mit der Sitzung des Nutzers (Register in
 * lib/assistantProposals.ts), danach betroffene Caches neu laden und erst
 * dann "accepted" melden. Scheitert nur das Melden, ist die Aenderung schon
 * gespeichert - der naechste Klick meldet nur noch (alreadyApplied), statt
 * z. B. eine Erstattung doppelt zuzuordnen.
 */
export function useProposalDecision() {
  const { token, householdId } = useAssistantContext();
  const queryClient = useQueryClient();

  const settle = (runId: string, updated: AssistantProposal) => {
    patchProposal(queryClient, householdId, runId, updated);
    void queryClient.invalidateQueries({ queryKey: assistantKeys.run(householdId, runId) });
  };
  const onDecisionError = (error: Error) => {
    // Schon entschieden (anderes Fenster) oder Karte weg: den wahren Stand holen.
    const code = proposalErrorCode(error);
    if (code === "assistant_proposal_settled" || code === "assistant_not_found") {
      void queryClient.invalidateQueries({ queryKey: ["assistant", householdId, "chat"] });
    }
  };

  const applied = appliedSet(queryClient);
  const wasApplied = useCallback(
    (runId: string, proposalId: string) => applied.has(appliedKey(householdId, runId, proposalId)),
    [applied, householdId],
  );

  const accept = useMutation<AssistantProposal, Error, AcceptProposalInput>({
    mutationFn: async ({ runId, proposal, alreadyApplied, onApplied }) => {
      const key = appliedKey(householdId, runId, proposal.id);
      if (!alreadyApplied && !applied.has(key)) {
        const ready = prepareProposal(proposal);
        if (!ready.ok) throw new Error(ready.reason);
        const result = await ready.run({ token, householdId });
        const roots = proposalInvalidationRoots(proposal.kind);
        void queryClient.invalidateQueries({
          predicate: (query) => matchesInvalidationRoots(query.queryKey, roots),
        });
        // Die Vorschau haengt an allem (main.tsx) - auch wenn nur das Melden scheitert.
        void queryClient.invalidateQueries({ queryKey: ["forecast"] });
        applied.add(key);
        onApplied?.(result.note);
      }
      const updated = await setAssistantProposalState(token, householdId, runId, proposal.id, {
        state: "accepted",
      });
      applied.delete(key);
      return updated;
    },
    retry: false,
    onSuccess: (updated, { runId }) => settle(runId, updated),
    onError: onDecisionError,
  });

  const dismiss = useMutation<AssistantProposal, Error, { runId: string; proposalId: string }>({
    mutationFn: ({ runId, proposalId }) =>
      setAssistantProposalState(token, householdId, runId, proposalId, { state: "dismissed" }),
    retry: false,
    onSuccess: (updated, { runId }) => settle(runId, updated),
    onError: onDecisionError,
  });

  return { accept, dismiss, wasApplied };
}
