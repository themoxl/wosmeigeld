import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { getInsights } from "../lib/api";
import type { InsightReport } from "../lib/types";

/**
 * Finanz-Empfehlungen.
 *
 * Basisbericht und KI-Kommentar werden getrennt zwischengespeichert. Den
 * Kommentar aktiviert die Seite erst auf Anforderung.
 */
export function useInsights(
  months: number,
  withAi: boolean,
  anchor: { year: number; month: number },
  enabled = true,
) {
  const { accessToken, session } = useAuth();
  const { selectedHouseholdId } = useHousehold();

  return useQuery<InsightReport>({
    queryKey: [
      "insights",
      selectedHouseholdId,
      session?.user.id,
      months,
      withAi,
      anchor.year,
      anchor.month,
    ],
    queryFn: () =>
      getInsights(accessToken as string, selectedHouseholdId as string, {
        months,
        withAi,
        anchorYear: anchor.year,
        anchorMonth: anchor.month,
      }),
    enabled: enabled && Boolean(accessToken && selectedHouseholdId),
    // Der Bericht rechnet ueber Monate hinweg; ein Nachladen bei jedem
    // Fensterwechsel waere sinnlos teuer.
    staleTime: 5 * 60 * 1000,
  });
}
