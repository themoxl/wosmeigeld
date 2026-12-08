import { COLLECTION_MAX_DEPTH, type DocumentCollection } from "./documentsApi";

/**
 * Akten-Baum im Browser: aus der flachen, schon RLS-gefilterten Liste des
 * Servers. Fehlt ein Elternteil (unsichtbar oder gelöscht), steht die Akte
 * oben - so geht nichts verloren, und nichts verrät eine unsichtbare Akte.
 */
export interface CollectionNode {
  collection: DocumentCollection;
  depth: number;
  children: CollectionNode[];
}

function byName(left: DocumentCollection, right: DocumentCollection): number {
  return (
    left.name.localeCompare(right.name, "de", { sensitivity: "base" }) ||
    left.id.localeCompare(right.id)
  );
}

export function buildCollectionTree(collections: readonly DocumentCollection[]): CollectionNode[] {
  const ids = new Set(collections.map((item) => item.id));
  const children = new Map<string | null, DocumentCollection[]>();
  for (const item of collections) {
    const parent = item.parent_id && ids.has(item.parent_id) ? item.parent_id : null;
    const list = children.get(parent) ?? [];
    list.push(item);
    children.set(parent, list);
  }
  const seen = new Set<string>();
  const build = (parent: string | null, depth: number): CollectionNode[] =>
    [...(children.get(parent) ?? [])].sort(byName).flatMap((collection) => {
      // Schutz gegen Zyklen in fehlerhaften Daten: jede Akte genau einmal.
      if (seen.has(collection.id)) return [];
      seen.add(collection.id);
      return [{ collection, depth, children: build(collection.id, depth + 1) }];
    });
  const roots = build(null, 0);
  // Was in einem Zyklus hängt, erscheint oben statt gar nicht.
  const orphans = collections
    .filter((item) => !seen.has(item.id))
    .sort(byName)
    .map((collection) => {
      seen.add(collection.id);
      return { collection, depth: 0, children: [] };
    });
  return [...roots, ...orphans];
}

/** Alle Knoten in Anzeige-Reihenfolge (Tiefensuche). */
export function flattenTree(nodes: readonly CollectionNode[]): CollectionNode[] {
  return nodes.flatMap((node) => [node, ...flattenTree(node.children)]);
}

/** Die Akte selbst und alle sichtbaren Unterakten. */
export function descendantIds(
  collections: readonly DocumentCollection[],
  rootId: string,
): Set<string> {
  const result = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const item of collections) {
      if (item.parent_id && result.has(item.parent_id) && !result.has(item.id)) {
        result.add(item.id);
        grew = true;
      }
    }
  }
  return result;
}

/** Vorfahren von oben nach unten (aus `path` oder der Liste). */
export function ancestorsOf(
  collections: readonly DocumentCollection[],
  collection: DocumentCollection,
): { id: string; name: string }[] {
  if (collection.path) return collection.path;
  const byId = new Map(collections.map((item) => [item.id, item]));
  const result: { id: string; name: string }[] = [];
  const seen = new Set([collection.id]);
  let parentId = collection.parent_id ?? null;
  while (parentId && byId.has(parentId) && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    result.unshift({ id: parent.id, name: parent.name });
    parentId = parent.parent_id ?? null;
  }
  return result;
}

/** „Eltern / Kind / Akte“. */
export function collectionPathLabel(
  collection: Pick<DocumentCollection, "name" | "path">,
  separator = " / ",
): string {
  return [...(collection.path ?? []).map((item) => item.name), collection.name].join(separator);
}

export function collectionDepth(collection: Pick<DocumentCollection, "path">): number {
  return (collection.path ?? []).length + 1;
}

/** Kennzeichen einer Akte für Listen und Auswahl. */
export function collectionMarkers(collection: DocumentCollection): string[] {
  const markers: string[] = [];
  if (collection.health_person_id)
    markers.push(`privat · ${collection.health_person_name ?? "Person"}`);
  if (collection.kind === "smart") markers.push("intelligent");
  if (collection.origin === "ai") markers.push("von der KI angelegt");
  if (collection.reimbursement_source) markers.push("Quelle für Erstattungen");
  return markers;
}

/**
 * Mögliche übergeordnete Akten für `collection` (oder eine neue Akte):
 * nur manuelle, nicht sie selbst oder ihre Unterakten, mit Platz in der Tiefe.
 * Eine private Akte bleibt bei ihrer Person (allgemeine Eltern sind erlaubt).
 */
export function parentOptions(
  collections: readonly DocumentCollection[],
  collection?: DocumentCollection,
  personId?: string | null,
): CollectionNode[] {
  const excluded = collection ? descendantIds(collections, collection.id) : new Set<string>();
  const subtreeDepth = collection ? subtreeHeight(collections, collection.id) : 1;
  const person = collection ? (collection.health_person_id ?? null) : (personId ?? null);
  return flattenTree(buildCollectionTree(collections)).filter(
    ({ collection: item, depth }) =>
      item.kind === "manual" &&
      !excluded.has(item.id) &&
      depth + 1 + subtreeDepth <= COLLECTION_MAX_DEPTH &&
      (!item.health_person_id || item.health_person_id === person),
  );
}

/** Ebenen des Teilbaums unter (und mit) der Akte. */
function subtreeHeight(collections: readonly DocumentCollection[], rootId: string): number {
  const children = collections.filter((item) => item.parent_id === rootId);
  return 1 + Math.max(0, ...children.map((child) => subtreeHeight(collections, child.id)));
}

/** Filter nach Name; Vorfahren der Treffer bleiben sichtbar. */
export function filterTree(nodes: readonly CollectionNode[], query: string): CollectionNode[] {
  const needle = query.trim().toLocaleLowerCase("de");
  if (!needle) return [...nodes];
  return nodes.flatMap((node) => {
    const children = filterTree(node.children, query);
    const hit = node.collection.name.toLocaleLowerCase("de").includes(needle);
    return hit || children.length ? [{ ...node, children: hit ? node.children : children }] : [];
  });
}
