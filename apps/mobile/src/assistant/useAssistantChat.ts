import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import {
  cancelRun,
  compactChat,
  createChat,
  deleteChat,
  getAvailability,
  getChat,
  getRun,
  listChats,
  retryRun,
  sendMessage,
  updateChat,
  type AssistantContext,
  type Chat,
  type Message,
} from "./api";
import { useAnswerStream } from "./useAnswerStream";

export type AssistantScope = AssistantContext & { userId: string };

function isActive(message: Message) {
  return message.status === "queued" || message.status === "running";
}

function addMessages(chat: Chat, ...incoming: Message[]): Chat {
  const messages = new Map(chat.messages.map((message) => [message.id, message]));
  for (const message of incoming) messages.set(message.id, message);
  return { ...chat, messages: [...messages.values()].sort((a, b) => a.seq - b.seq) };
}

export function useAssistantChat(scope: AssistantScope, showLive: boolean) {
  const client = useQueryClient();
  const keys = ["thea", scope.userId, scope.householdId] as const;
  const listKey = [...keys, "list"] as const;
  const detailKey = (id: string | null) => [...keys, "chat", id] as const;
  const [chatId, setChatId] = useState<string | null>(null);
  const [focused, setFocused] = useState(true);
  const sendLock = useRef(false);
  // Bei einem verlorenen Antwortpaket liefert derselbe request_id die
  // vorhandene Antwort. Absichtlich nur im Speicher, ohne Chattext auf Platte.
  // Der Schluessel umfasst Text und Anhaenge: andere Anhaenge = neue Frage.
  const pending = useRef<{ draft: string; requestId: string; chatId: string | null } | null>(null);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );

  const availability = useQuery({
    queryKey: [...keys, "availability"],
    queryFn: ({ signal }) => getAvailability(scope, signal),
    staleTime: 20_000,
    refetchInterval: focused ? 45_000 : false,
    retry: false,
    gcTime: 60_000,
  });
  const list = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) => listChats(scope, signal),
    staleTime: 15_000,
    gcTime: 60_000,
  });
  const detail = useQuery({
    queryKey: detailKey(chatId),
    queryFn: ({ signal }) => getChat(scope, chatId as string, signal),
    enabled: chatId !== null && focused,
    staleTime: 0,
    gcTime: 60_000,
    refetchInterval: (query) =>
      focused &&
      (query.state.data?.active_compaction_run_id || query.state.data?.messages.some(isActive))
        ? 2_000
        : false,
  });
  const chat = detail.data;
  const activeMessage = chat?.messages.find(isActive);
  const activeRunId = activeMessage?.run_id ?? chat?.active_compaction_run_id ?? null;
  const refreshDetail = detail.refetch;
  const onStreamEnd = useCallback(() => {
    void refreshDetail();
  }, [refreshDetail]);
  const liveAnswer = useAnswerStream(
    scope,
    showLive && focused ? (activeMessage?.run_id ?? null) : null,
    onStreamEnd,
  );
  const run = useQuery({
    queryKey: [...keys, "run", activeRunId],
    queryFn: ({ signal }) => getRun(scope, activeRunId as string, signal),
    enabled: focused && activeRunId !== null,
    refetchInterval: 5_000,
    retry: false,
    gcTime: 0,
    select: (data) => ({
      calls: data.totals?.tool_calls ?? 0,
      status: data.status,
      // Der Lauf wartet begrenzt, bis angehaengte Dokumente gelesen sind.
      waitingForAttachments:
        [...(data.events ?? [])].reverse().find((event) => event.kind.startsWith("attachments_"))
          ?.kind === "attachments_wait",
    }),
  });

  const refresh = async (id: string) => {
    await Promise.all([
      client.invalidateQueries({ queryKey: detailKey(id) }),
      client.invalidateQueries({ queryKey: listKey }),
    ]);
  };

  const send = useMutation({
    networkMode: "always",
    mutationFn: async ({ text, documentIds }: { text: string; documentIds: string[] }) => {
      // Mutation wiederholt nur die idempotente Nachricht, nie automatisch
      // das vorher nötige Anlegen eines Chats.
      const draft = JSON.stringify([text, documentIds]);
      const attempt =
        pending.current?.draft === draft && (pending.current.chatId === chatId || chatId === null)
          ? pending.current
          : { draft, requestId: randomUUID(), chatId };
      pending.current = attempt;
      if (!attempt.chatId) {
        const created = await createChat(scope);
        attempt.chatId = created.id;
        client.setQueryData(detailKey(created.id), created);
        setChatId(created.id);
        void client.invalidateQueries({ queryKey: listKey });
      }
      const id = attempt.chatId;
      const result = await sendMessage(scope, id, {
        content: text,
        request_id: attempt.requestId,
        ...(documentIds.length > 0 ? { document_ids: documentIds } : {}),
      });
      return { id, result };
    },
    onSuccess: async ({ id, result }) => {
      pending.current = null;
      await client.cancelQueries({ queryKey: detailKey(id) });
      client.setQueryData<Chat>(detailKey(id), (current) =>
        current ? addMessages(current, result.user_message, result.assistant_message) : current,
      );
      await refresh(id);
    },
    onSettled: () => {
      sendLock.current = false;
    },
  });

  const runAction = useMutation({
    networkMode: "always",
    mutationFn: async (input: { id: string; runId: string; action: "cancel" | "retry" }) => {
      if (input.action === "cancel") {
        await cancelRun(scope, input.runId);
        return;
      }
      const result = await retryRun(scope, input.runId);
      await client.cancelQueries({ queryKey: detailKey(input.id) });
      client.setQueryData<Chat>(detailKey(input.id), (current) =>
        current ? addMessages(current, result.user_message, result.assistant_message) : current,
      );
    },
    onSettled: (_data, _error, { id }) => refresh(id),
  });

  const compaction = useMutation({
    networkMode: "always",
    mutationFn: async (id: string) => {
      const response = await compactChat(scope, id);
      await client.cancelQueries({ queryKey: detailKey(id) });
      client.setQueryData<Chat>(detailKey(id), (current) =>
        current ? { ...current, active_compaction_run_id: response.run_id } : current,
      );
    },
    onSettled: (_result, _error, id) => refresh(id),
  });

  const rename = useMutation({
    networkMode: "always",
    mutationFn: ({ id, title }: { id: string; title: string }) => updateChat(scope, id, { title }),
    onSuccess: async (updated) => {
      client.setQueryData(detailKey(updated.id), updated);
      await refresh(updated.id);
    },
  });
  const remove = useMutation({
    networkMode: "always",
    mutationFn: (id: string) => deleteChat(scope, id),
    onSuccess: async (_, deletedId) => {
      if (chatId === deletedId) {
        pending.current = null;
        setChatId(null);
      }
      client.removeQueries({ queryKey: detailKey(deletedId), exact: true });
      await client.invalidateQueries({ queryKey: listKey });
    },
  });

  function select(id: string | null) {
    pending.current = null;
    send.reset();
    runAction.reset();
    compaction.reset();
    setChatId(id);
  }

  async function submit(text: string, documentIds: string[] = []) {
    if (sendLock.current || activeRunId || compaction.isPending || runAction.isPending)
      return false;
    sendLock.current = true;
    await send.mutateAsync({ text, documentIds });
    return true;
  }

  return {
    availability,
    list,
    detail,
    chatId,
    chat,
    activeRunId,
    activeMessage,
    liveAnswer,
    run,
    send,
    submit,
    runAction,
    compaction,
    rename,
    remove,
    select,
    refresh,
  };
}
