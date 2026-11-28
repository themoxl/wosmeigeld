import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";

/** Sitzung und Rolle fuer die Bausteine des Haushalts-DMS. Viewer und Child
 *  lesen nur - sie bekommen keine Aktionsschaltflaechen statt deaktivierter. */
export function useDocumentsContext() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  const role = selectedHousehold?.role ?? null;
  return {
    token: accessToken ?? "",
    householdId: selectedHouseholdId ?? "",
    enabled: Boolean(accessToken && selectedHouseholdId),
    canEdit: role === "owner" || role === "editor",
  };
}
