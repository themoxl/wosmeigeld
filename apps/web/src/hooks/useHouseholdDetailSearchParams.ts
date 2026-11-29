import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";

function detailSelection(params: URLSearchParams, detailKeys: readonly string[]) {
  return detailKeys.some((key) => params.has(key))
    ? JSON.stringify(detailKeys.map((key) => params.get(key)))
    : null;
}

/**
 * Alte Detail-IDs beim Haushaltswechsel sofort ausblenden. Im nächsten
 * Schritt die URL bereinigen und dabei andere Filter stehen lassen.
 */
export function useHouseholdDetailSearchParams(
  householdId: string | null,
  detailKeys: readonly string[],
) {
  const [params, setParams] = useSearchParams();
  const selection = detailSelection(params, detailKeys);
  const [scope, setScope] = useState({ householdId, stale: null as string | null });
  const householdChanged = scope.householdId !== householdId;
  if (householdChanged) {
    setScope({ householdId, stale: selection });
  } else if (scope.stale !== null && scope.stale !== selection) {
    setScope({ householdId, stale: null });
  }
  const blocked = householdChanged || (scope.stale !== null && scope.stale === selection);

  useEffect(() => {
    if (!blocked || selection === null) return;
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (detailSelection(current, detailKeys) === selection) {
          for (const key of detailKeys) next.delete(key);
        }
        return next;
      },
      { replace: true },
    );
  }, [blocked, detailKeys, selection, setParams]);

  if (!blocked) return [params, setParams] as const;
  const scoped = new URLSearchParams(params);
  for (const key of detailKeys) scoped.delete(key);
  return [scoped, setParams] as const;
}
