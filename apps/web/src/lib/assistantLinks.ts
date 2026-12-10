// Verweise unter Antworten von Thea (docs/THEA.md 4.1/4.2).
//
// Der Server baut die Pfade nur in app/assistant/links.py und laesst nur
// interne Routen durch. Die Oberflaeche prueft trotzdem selbst: ein Verweis
// wird nur gezeigt, wenn er mit genau einem "/" beginnt und auf eine der
// Routen aus 4.1 zeigt. Alles andere (fremde Hosts, "//", "javascript:",
// unbekannte Seiten) wird verworfen - nie ein Link, den das Modell erfunden
// haben koennte.

import type { AssistantLink } from "./assistantTypes";

/** Routen aus docs/THEA.md 4.1 */
export const THEA_LINK_ROUTES = [
  "/fixkosten",
  "/erstattungen",
  "/versicherungen",
  "/buchungen",
  "/dokumente",
  "/review",
  "/vorhaben",
  "/foerderungen",
  "/lebensmittel",
  "/zahlungen",
] as const;

const ROUTES = new Set<string>(THEA_LINK_ROUTES);
/** Lange Beschriftungen kuerzen, damit ein Chip eine Zeile bleibt. */
const MAX_LABEL = 60;
const SAFE_ORIGIN = "https://thea.invalid";

export interface TheaLink {
  label: string;
  /** Pfad samt Query, wie ihn react-router bekommt */
  path: string;
  /** Art des Ziels fuer die kleine Vorsilbe ("Vertrag", "Fall" …), sonst null */
  kind: string | null;
}

function kindOf(pathname: string, params: URLSearchParams): string | null {
  if (PROJECT_ROUTE.test(pathname)) return "Vorhaben";
  switch (pathname) {
    case "/fixkosten":
      return params.has("contract_id") ? "Vertrag" : null;
    case "/erstattungen":
      if (params.has("case_id")) return "Fall";
      if (params.has("document_id")) return "Beleg";
      // folder_id: alte Verweise auf private Belegordner (heute Akten, gleiche IDs).
      if (params.has("collection_id") || params.has("folder_id")) return "Akte";
      return null;
    case "/versicherungen":
      if (params.has("policy_id")) return "Police";
      if (params.has("claim_id")) return "Schaden";
      return null;
    case "/buchungen":
      return params.has("transaction_id") ? "Buchung" : null;
    case "/dokumente":
      if (params.has("document_id")) return "Dokument";
      if (params.has("collection_id")) return "Akte";
      return null;
    case "/foerderungen":
      return params.has("program_id")
        ? "Förderung"
        : params.get("tab") === "pruefung"
          ? "Fördercheck"
          : null;
    case "/zahlungen":
      return params.has("payment_id") ? "Zahlung" : null;
    case "/lebensmittel":
      if (params.has("dish_id")) return "Gericht";
      if (params.get("tab") === "essensplan") return "Essensplan";
      return null;
    default:
      return null;
  }
}

const PROJECT_ROUTE = /^\/vorhaben\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Rueckstrich, Leer- und Steuerzeichen: in einem Router-Pfad nie gewollt. */
function hasUnsafeChar(text: string): boolean {
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || char === "\\") return true;
  }
  return false;
}

/** Ein Verweis, sofern er intern ist und zu einer bekannten Route gehoert; sonst null. */
export function safeTheaLink(link: unknown): TheaLink | null {
  if (!link || typeof link !== "object") return null;
  const { label, path } = link as Partial<AssistantLink>;
  if (typeof path !== "string" || typeof label !== "string") return null;
  // Genau ein fuehrender Schraegstrich; kein "//host", kein "/\host", keine
  // Steuer- oder Leerzeichen (Browser bereinigen sie sonst stillschweigend).
  if (!path.startsWith("/") || path.startsWith("//") || hasUnsafeChar(path)) return null;
  let url: URL;
  try {
    url = new URL(path, SAFE_ORIGIN);
  } catch {
    return null;
  }
  if (
    url.origin !== SAFE_ORIGIN ||
    (!ROUTES.has(url.pathname) && !PROJECT_ROUTE.test(url.pathname))
  )
    return null;
  const text = label.trim();
  if (!text) return null;
  return {
    label: text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1)}…` : text,
    path: `${url.pathname}${url.search}`,
    kind: kindOf(url.pathname, url.searchParams),
  };
}

/** Nur gueltige Verweise, gleicher Pfad einmal, Reihenfolge des ersten Auftretens. */
export function safeTheaLinks(links: readonly unknown[] | null | undefined): TheaLink[] {
  if (!Array.isArray(links)) return [];
  const seen = new Set<string>();
  const result: TheaLink[] = [];
  for (const raw of links) {
    const link = safeTheaLink(raw);
    if (!link || seen.has(link.path)) continue;
    seen.add(link.path);
    result.push(link);
  }
  return result;
}
