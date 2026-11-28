import { createContext, useContext } from "react";
import type { AITask } from "../lib/aiTaskTypes";
import { useStoredState } from "./useStoredState";

type SeenTasks = Record<string, string>;
type SeenActivity = {
  isSeen: (task: AITask) => boolean;
  markSeen: (tasks: AITask[]) => void;
};

export const AiActivitySeenContext = createContext<SeenActivity>({
  isSeen: () => false,
  markSeen: () => {},
});

function activityVersion(task: AITask) {
  return `${task.status}:${task.attempt_count}:${task.completed_at ?? task.updated_at}`;
}

export function useAiActivitySeenState(userId: string | undefined, householdId: string | null) {
  const [seenByScope, setSeenByScope] = useStoredState<Record<string, SeenTasks>>(
    "wosmeigeld.ai-activity.seen",
    {},
  );
  const scope = `${userId ?? ""}:${householdId ?? ""}`;
  const seen = seenByScope?.[scope] ?? {};
  return {
    isSeen: (task: AITask) => seen[task.id] === activityVersion(task),
    markSeen: (tasks: AITask[]) => {
      setSeenByScope({
        ...seenByScope,
        [scope]: {
          ...seen,
          ...Object.fromEntries(tasks.map((task) => [task.id, activityVersion(task)])),
        },
      });
    },
  } satisfies SeenActivity;
}

export function useAiActivitySeen() {
  return useContext(AiActivitySeenContext);
}
