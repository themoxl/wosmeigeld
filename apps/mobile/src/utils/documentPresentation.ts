import type { Href } from "expo-router";
import type { HouseholdDocumentDetail, HouseholdDocumentLink } from "../api/documents";
import type { AccentTone } from "../theme";

export const DOCUMENT_STATUS_TONE: Record<HouseholdDocumentDetail["status"], AccentTone> = {
  pending: "neutral",
  processing: "info",
  ready: "positive",
  failed: "warning",
};

/** Nur tatsächlich vorhandene native Detail-Routen, keine Web-URL oder
 * unsichtbaren Linkziele weiterreichen. */
export function documentEntityHref(link: HouseholdDocumentLink): Href | null {
  if (!link.entity_label) return null;
  const id = link.entity_id;
  switch (link.entity_type) {
    case "contract":
      return { pathname: "/vertrag/[id]", params: { id } };
    case "transaction":
      return { pathname: "/buchung/[id]", params: { id } };
    case "insurance_policy":
      return { pathname: "/versicherung/[id]", params: { id } };
    case "project":
      return { pathname: "/vorhaben/[id]", params: { id } };
    default:
      return null;
  }
}

export const DOCUMENT_LINK_LABEL: Record<HouseholdDocumentLink["entity_type"], string> = {
  contract: "Vertrag",
  transaction: "Buchung",
  insurance_policy: "Police",
  insurance_claim: "Schadenfall",
  asset: "Vermögen",
  project: "Vorhaben",
  debt: "Darlehen",
  dish: "Gericht",
  funding_program_version: "Förderprogramm-Version",
};
