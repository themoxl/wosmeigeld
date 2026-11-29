import { apiFetch } from "./api";

export const SEARCH_SCOPES = {
  all: "Alle Bereiche",
  documents: "Dokumente & Akten",
  contracts: "Verträge",
  transactions: "Buchungen",
  insurance: "Versicherungen",
  projects: "Vorhaben",
  funding: "Förderungen",
  assets: "Vermögen & Schulden",
  dishes: "Gerichte",
  accounts: "Konten",
  goals: "Sparziele",
} as const;

export const SEARCH_KIND_LABELS = {
  document: "Dokumente",
  collection: "Akten",
  contract: "Verträge",
  transaction: "Buchungen",
  insurance_policy: "Policen",
  insurance_claim: "Schäden",
  project: "Vorhaben",
  funding_program: "Förderprogramme",
  asset: "Vermögen & Verbindlichkeiten",
  debt_plan: "Darlehen",
  dish: "Gerichte",
  account: "Konten",
  goal: "Sparziele",
} as const;

export type SearchScope = keyof typeof SEARCH_SCOPES;
export type SearchKind = keyof typeof SEARCH_KIND_LABELS;

export interface SearchHit {
  id: string;
  kind: SearchKind;
  title: string;
  subtitle?: string | null;
  path: string;
}
export interface SearchGroup {
  kind: SearchKind;
  items: SearchHit[];
  has_more: boolean;
}
export interface SearchResult {
  query: string;
  scope: SearchScope;
  groups: SearchGroup[];
}

export function searchGlobal(
  token: string,
  householdId: string,
  query: string,
  scope: SearchScope,
  signal?: AbortSignal,
): Promise<SearchResult> {
  const params = new URLSearchParams({ q: query, scope, per_domain: "5" });
  return apiFetch<SearchResult>(`/v1/search?${params}`, { token, householdId, signal });
}

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function unsafePathChars(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return character === "\\" || code <= 0x20 || code === 0x7f;
  });
}
/** Nur bekannte interne Zielseiten mit der ID des konkreten Treffers. Kein HTML/externes Ziel. */
export function safeSearchPath(hit: SearchHit): string | null {
  if (
    typeof hit?.id !== "string" ||
    !UUID_PATTERN.test(hit.id) ||
    typeof hit.path !== "string" ||
    !hit.path.startsWith("/") ||
    hit.path.startsWith("//") ||
    unsafePathChars(hit.path)
  )
    return null;
  try {
    const url = new URL(hit.path, "https://lookup.invalid");
    if (url.origin !== "https://lookup.invalid" || url.hash) return null;
    const match = (routes: string[], idParam: string, extra: string[] = []) =>
      routes.includes(url.pathname) &&
      url.searchParams.get(idParam) === hit.id &&
      url.searchParams.getAll(idParam).length === 1 &&
      Array.from(url.searchParams.keys()).every((key) => key === idParam || extra.includes(key));
    let accepted = false;
    switch (hit.kind) {
      case "document":
        accepted =
          match(["/dokumente"], "document_id", ["page"]) &&
          (!url.searchParams.has("page") ||
            (/^\d{1,3}$/.test(url.searchParams.get("page") ?? "") &&
              Number(url.searchParams.get("page")) >= 1 &&
              Number(url.searchParams.get("page")) <= 500));
        break;
      case "collection":
        accepted = match(["/dokumente"], "collection_id");
        break;
      case "contract":
        accepted =
          match(["/fixkosten"], "contract_id", ["richtung"]) &&
          (!url.searchParams.has("richtung") || url.searchParams.get("richtung") === "einnahmen");
        break;
      case "transaction":
        accepted = match(["/buchungen"], "transaction_id");
        break;
      case "insurance_policy":
        accepted = match(["/versicherungen"], "policy_id");
        break;
      case "insurance_claim":
        accepted = match(["/versicherungen"], "claim_id");
        break;
      case "project":
        accepted = url.pathname === `/vorhaben/${hit.id}` && !url.search;
        break;
      case "funding_program":
        accepted = match(["/foerderungen"], "program_id");
        break;
      case "asset":
        accepted = match(["/vermoegen", "/schulden"], "asset_id");
        break;
      case "debt_plan":
        accepted = match(["/schulden"], "debt_plan_id");
        break;
      case "dish":
        accepted = match(["/lebensmittel"], "dish_id");
        break;
      case "account":
        accepted = match(["/konten"], "account_id");
        break;
      case "goal":
        accepted =
          match(["/sparen"], "goal_id", ["tab"]) && url.searchParams.get("tab") === "goals";
        break;
    }
    return accepted ? `${url.pathname}${url.search}` : null;
  } catch {
    return null;
  }
}
