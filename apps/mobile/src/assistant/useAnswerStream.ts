import { fetch } from "expo/fetch";
import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { getApiBaseUrl } from "../api/config";
import type { AssistantContext } from "./api";

const MAX_ANSWER = 100_000;
const MAX_EVENT = 512 * 1024;

export type AnswerEvent =
  { type: "call_start" | "tool" | "done" | "error" } | { type: "delta"; text: string };

/** Nur Antworttext lesen. Denktext und Werkzeugparameter bleiben aus der App-Ansicht. */
export function parseAnswerEvent(line: string): AnswerEvent | null {
  try {
    const data: unknown = JSON.parse(line);
    if (!data || typeof data !== "object" || !("type" in data)) return null;
    if (data.type === "delta" && "text" in data && typeof data.text === "string") {
      return { type: "delta", text: data.text };
    }
    if (
      data.type === "call_start" ||
      data.type === "tool" ||
      data.type === "done" ||
      data.type === "error"
    ) {
      return { type: data.type };
    }
  } catch {
    // Eine unlesbare Zeile erschwert den späteren Abruf der fertigen Antwort nicht.
  }
  return null;
}

export function useAnswerStream(
  { accessToken, householdId }: AssistantContext,
  runId: string | null,
  onFinish: () => void,
) {
  const [live, setLive] = useState<{ runId: string; text: string } | null>(null);
  useEffect(() => {
    if (!runId) return;
    const id = runId;
    let connection: AbortController | null = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    async function start() {
      const controller = new AbortController();
      connection = controller;
      const { signal } = controller;
      let text = "";
      let buffer = "";
      setLive({ runId: id, text });
      const flush = () => {
        clearTimeout(timeout);
        timeout = undefined;
        if (!signal.aborted) setLive({ runId: id, text });
      };
      try {
        const response = await fetch(
          `${getApiBaseUrl()}/v1/assistant/runs/${encodeURIComponent(id)}/stream`,
          {
            signal,
            redirect: "error",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "X-Household-Id": householdId,
              Accept: "application/x-ndjson",
            },
          },
        );
        const reader = response.ok ? response.body?.getReader() : null;
        if (!reader) return;
        const decoder = new TextDecoder();
        let finished = false;
        try {
          while (!signal.aborted && !finished) {
            const next = await reader.read();
            if (next.done) break;
            buffer += decoder.decode(next.value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            if (buffer.length > MAX_EVENT) break;
            for (const line of lines) {
              if (line.length > MAX_EVENT) continue;
              const event = parseAnswerEvent(line);
              if (event?.type === "done" || event?.type === "error") {
                finished = true;
                if (!signal.aborted) onFinish();
                break;
              }
              if (event?.type === "call_start" || event?.type === "tool") {
                text = "";
                flush();
              } else if (event?.type === "delta" && text.length < MAX_ANSWER) {
                text += event.text.slice(0, MAX_ANSWER - text.length);
                timeout ??= setTimeout(flush, 125);
              }
            }
          }
        } finally {
          void reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      } catch {
        // Anfrage- und Chatabfragen laufen unabhängig vom Livetext weiter.
      } finally {
        if (!signal.aborted) flush();
      }
    }

    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void start();
      } else {
        connection?.abort();
        clearTimeout(timeout);
        timeout = undefined;
      }
    });
    if (AppState.currentState === "active" || AppState.currentState === null) void start();
    return () => {
      subscription.remove();
      connection?.abort();
      clearTimeout(timeout);
    };
  }, [accessToken, householdId, onFinish, runId]);
  return live?.runId === runId ? (live?.text ?? "") : "";
}
