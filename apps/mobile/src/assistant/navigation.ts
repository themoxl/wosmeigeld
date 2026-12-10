import type { Href } from "expo-router";
import type { components } from "@finanzplaner/contracts";

type AssistantLink = components["schemas"]["AssistantLink"];
type NativeLink = { label: string; href: Href };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function entityId(value: unknown): string | null {
  return typeof value === "string" && UUID.test(value) ? value : null;
}

export function contextualQuestion(type: unknown, rawId: unknown): string {
  const id = entityId(rawId);
  if (!id) return "";
  switch (type) {
    case "transaction":
      return `Was kannst du mir zu dieser Buchung sagen? (Buchungs-ID: ${id})`;
    case "document":
      return `Fasse dieses Dokument zusammen. Nenne wichtige Beträge, Fristen und die zugehörigen Seiten. (Dokument-ID: ${id})`;
    case "contract":
      return `Was sind die wichtigsten Kosten und Fristen dieses Vertrags? (Vertrags-ID: ${id})`;
    default:
      return "";
  }
}

/** Web-Verweise sind Daten. Native Ziele und Parameter stammen aus dieser Zuordnung. */
function nativeDestination(path: string): Href | null {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  for (let index = 0; index < path.length; index++) {
    const code = path.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return null;
  }
  // RNs URL-Polyfill ist je nach Plattform unvollständig. Pfade hier bewusst
  // literal abgleichen und nur die Query mit URLSearchParams lesen.
  if (path.includes("#")) return null;
  const separator = path.indexOf("?");
  const base = separator < 0 ? path : path.slice(0, separator);
  const params = new URLSearchParams(separator < 0 ? "" : path.slice(separator + 1));
  const projectId = base.startsWith("/vorhaben/") ? entityId(base.slice(10)) : null;
  if (projectId) return { pathname: "/vorhaben/[id]", params: { id: projectId } };

  switch (base) {
    case "/buchungen": {
      const id = entityId(params.get("transaction_id"));
      return id
        ? { pathname: "/buchung/[id]", params: { id } }
        : params.has("transaction_id")
          ? null
          : "/buchungen";
    }
    case "/fixkosten": {
      const id = entityId(params.get("contract_id"));
      return id
        ? { pathname: "/vertrag/[id]", params: { id } }
        : params.has("contract_id")
          ? null
          : "/vertraege";
    }
    case "/dokumente": {
      const id = entityId(params.get("document_id"));
      const rawPage = params.get("page") ?? "";
      const page = /^[1-9]\d{0,2}$/.test(rawPage) && Number(rawPage) <= 500 ? rawPage : null;
      if (id) {
        return {
          pathname: "/mehr/dokument/[id]",
          params: page ? { id, page } : { id },
        };
      }
      return params.has("document_id") || params.has("collection_id") ? null : "/dokumente";
    }
    case "/versicherungen": {
      const id = entityId(params.get("policy_id"));
      return id
        ? { pathname: "/versicherung/[id]", params: { id } }
        : params.has("policy_id") || params.has("claim_id")
          ? null
          : "/mehr/versicherungen";
    }
    case "/zahlungen": {
      const id = entityId(params.get("payment_id"));
      return id
        ? { pathname: "/mehr/zahlungen", params: { payment_id: id } }
        : params.has("payment_id")
          ? null
          : "/mehr/zahlungen";
    }
    case "/review":
      return "/mehr/review";
    case "/vorhaben":
      return "/mehr/vorhaben";
    case "/importe":
      return "/mehr/import";
    case "/einstellungen":
      return params.get("tab") === "ki" ? "/mehr/ki" : "/mehr/einstellungen";
    case "/lebensmittel":
      return params.get("tab") === "essensplan" && !params.has("dish_id")
        ? "/mehr/essensplan"
        : null;
    default:
      return null;
  }
}

export function nativeLinks(links?: readonly AssistantLink[]): NativeLink[] {
  const result = new Map<string, NativeLink>();
  if (!Array.isArray(links)) return [];
  for (const item of links) {
    if (!item || typeof item.path !== "string" || typeof item.label !== "string") continue;
    const label = item.label.trim();
    if (!label) continue;
    const href = nativeDestination(item.path);
    if (!href) continue;
    const key = JSON.stringify(href);
    if (!result.has(key)) {
      result.set(key, { label: label.length > 80 ? `${label.slice(0, 79)}…` : label, href });
    }
  }
  return [...result.values()];
}
