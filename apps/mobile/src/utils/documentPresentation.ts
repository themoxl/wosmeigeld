import type { Href } from "expo-router";
import type {
  HouseholdDocumentCollection,
  HouseholdDocumentDetail,
  HouseholdDocumentLink,
} from "../api/documents";
import type { AccentTone } from "../theme";

export const DOCUMENT_STATUS_TONE: Record<HouseholdDocumentDetail["status"], AccentTone> = {
  pending: "neutral",
  processing: "info",
  ready: "positive",
  failed: "warning",
};

type HealthMarker = Pick<
  HouseholdDocumentDetail,
  "health_person_id" | "health_person_name" | "health_suggested"
>;

/** Gesundheitsbeleg oder Vorschlag der Erkennung; ältere Server liefern
 * die Felder nicht, dann gilt das Dokument als allgemein. */
export function isHealthDocument(doc: HealthMarker): boolean {
  return !!doc.health_person_id || !!doc.health_suggested;
}

export function documentHealthBadge(doc: HealthMarker): { label: string; tone: AccentTone } | null {
  if (doc.health_person_id) {
    const name = doc.health_person_name?.trim();
    return { label: name ? `Gesundheitsbeleg · ${name}` : "Gesundheitsbeleg", tone: "cyan" };
  }
  if (doc.health_suggested) return { label: "Möglicher Gesundheitsbeleg", tone: "highlight" };
  return null;
}

type CollectionPath = Pick<HouseholdDocumentCollection, "name" | "path">;

function collectionPathSegments(collection: CollectionPath): string[] {
  return [...(collection.path ?? []).map((item) => item.name), collection.name]
    .map((name) => name.trim())
    .filter(Boolean);
}

/** Voller Pfad einer Akte im Baum: "Eltern / Kind / Akte". */
export function collectionPathLabel(collection: CollectionPath): string {
  return collectionPathSegments(collection).join(" / ");
}

/** Nach Pfad sortiert, Ebene für Ebene: Unterakten folgen direkt auf ihre
 * Elternakte. Gibt eine neue Liste zurück. */
export function sortCollectionsByPath<T extends CollectionPath>(collections: readonly T[]): T[] {
  const keyed = collections.map((item) => ({ item, segments: collectionPathSegments(item) }));
  keyed.sort((a, b) => {
    const length = Math.min(a.segments.length, b.segments.length);
    for (let index = 0; index < length; index += 1) {
      const order = (a.segments[index] ?? "").localeCompare(b.segments[index] ?? "", "de");
      if (order !== 0) return order;
    }
    return a.segments.length - b.segments.length;
  });
  return keyed.map(({ item }) => item);
}

export type CollectionMarker = { label: string; tone: AccentTone };

/** Kennzeichen einer Akte: privat (Akte einer versicherten Person) und von
 * der KI-Ablage angelegt. Ältere Server liefern beides nicht. */
export function collectionMarkers(
  collection: Pick<
    HouseholdDocumentCollection,
    "health_person_id" | "health_person_name" | "origin"
  >,
): CollectionMarker[] {
  const markers: CollectionMarker[] = [];
  if (collection.health_person_id) {
    const name = collection.health_person_name?.trim();
    markers.push({ label: name ? `privat · ${name}` : "privat", tone: "cyan" });
  }
  if (collection.origin === "ai") markers.push({ label: "KI", tone: "purple" });
  return markers;
}

type CollectionTraits = Pick<
  HouseholdDocumentCollection,
  "kind" | "health_person_id" | "health_person_name" | "origin"
>;

/** Art und Kennzeichen einer Akte als Text, z. B. "Intelligent · KI". */
export function collectionTraits(collection: CollectionTraits): string {
  return [
    ...(collection.kind === "smart" ? ["Intelligent"] : []),
    ...collectionMarkers(collection).map((marker) => marker.label),
  ].join(" · ");
}

/** Zweite Zeile im Akten-Filter: Anzahl inkl. Unterakten, Art und Kennzeichen. */
export function collectionSummary(
  collection: CollectionTraits &
    Pick<HouseholdDocumentCollection, "document_count" | "total_count">,
): string {
  const total = collection.total_count ?? collection.document_count;
  const traits = collectionTraits(collection);
  return `${total === 1 ? "1 Dokument" : `${total} Dokumente`}${traits ? ` · ${traits}` : ""}`;
}

/** Hinweis auf ein Duplikat; ist das Original nicht sichtbar, fehlt sein Titel. */
export function documentDuplicateNotice(
  doc: Pick<HouseholdDocumentDetail, "duplicate_of_id" | "duplicate_of_title">,
): string | null {
  if (!doc.duplicate_of_id) return null;
  const title = doc.duplicate_of_title?.trim();
  return title ? `Duplikat von „${title}“` : "Duplikat eines Dokuments, das du nicht sehen kannst";
}

/** Herkunft des Titels, nur wenn er nicht einfach aus dem Dateinamen stammt. */
export function titleSourceNote(doc: Pick<HouseholdDocumentDetail, "title_source">): string | null {
  switch (doc.title_source) {
    case "model":
      return "Titel von der KI";
    case "user":
      return "Titel von dir";
    default:
      return null;
  }
}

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
