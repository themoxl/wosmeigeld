import { ancestorsOf, collectionPathLabel, descendantIds } from "./collectionTree";
import type { DocumentCollection } from "./documentsApi";

/**
 * Akten in Erstattungen: Filter, Zählung und Ablage beim Upload. Alles läuft
 * im Browser über die schon geladenen Belege (`collection_ids` sind die
 * direkten, sichtbaren Akten des DMS-Dokuments) und die eine Akten-Abfrage.
 */

/** Pseudo-Auswahl „Ohne Akte“; steht so auch in der URL (`collection_id=none`). */
export const WITHOUT_COLLECTION = "none";

/** Was die Akten-Logik von einem Beleg braucht. */
export interface CollectionReceipt {
  insured_person_id?: string;
  collection_ids?: readonly string[] | null;
}

/** Ein Name statt des Dateinamens, wo das DMS einen Titel kennt. */
export function receiptLabel(receipt: {
  title?: string | null;
  original_filename: string;
}): string {
  return receipt.title?.trim() || receipt.original_filename;
}

/** „Eltern / Kind / Akte“ - aus `path` oder, falls er fehlt, aus der Liste. */
export function collectionLabel(
  collections: readonly DocumentCollection[],
  collection: DocumentCollection,
): string {
  return collectionPathLabel({ name: collection.name, path: ancestorsOf(collections, collection) });
}

/** Die Akte und ihre sichtbaren Vorfahren (über parent_id, zyklensicher). */
function withAncestors(
  byId: ReadonlyMap<string, DocumentCollection>,
  collectionId: string,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  let current: string | null | undefined = collectionId;
  while (current && byId.has(current) && !seen.has(current)) {
    seen.add(current);
    result.push(current);
    current = byId.get(current)?.parent_id;
  }
  return result;
}

/** Private Akten anderer Personen bleiben aus, wenn eine Person gewählt ist. */
function visibleFor(collection: DocumentCollection, personId: string | null | undefined): boolean {
  return !personId || !collection.health_person_id || collection.health_person_id === personId;
}

/**
 * Akten für den Filter: alle Quellakten samt sichtbarer Unterakten, jede
 * Akte, in der ein geladener Beleg liegt, und die gewählte Akte - jeweils mit
 * ihren Vorfahren, damit die Pfade lesbar bleiben.
 */
export function reimbursementFilterCollections(
  collections: readonly DocumentCollection[],
  receipts: readonly CollectionReceipt[],
  options: { selectedId?: string | null; personId?: string | null } = {},
): DocumentCollection[] {
  const byId = new Map(collections.map((item) => [item.id, item]));
  const wanted = new Set<string>();
  const add = (id: string) => {
    for (const item of withAncestors(byId, id)) wanted.add(item);
  };
  for (const source of collections) {
    if (!source.reimbursement_source || !visibleFor(source, options.personId)) continue;
    for (const id of descendantIds(collections, source.id)) add(id);
  }
  for (const receipt of receipts) {
    for (const id of receipt.collection_ids ?? []) add(id);
  }
  if (options.selectedId && byId.has(options.selectedId)) add(options.selectedId);
  return collections.filter(
    (item) =>
      wanted.has(item.id) && (item.id === options.selectedId || visibleFor(item, options.personId)),
  );
}

/**
 * Belege je Akte, Unterakten eingeschlossen: ein Beleg zählt für jede seiner
 * Akten und deren Vorfahren, aber je Akte nur einmal.
 */
export function reimbursementCollectionCounts(
  collections: readonly DocumentCollection[],
  receipts: readonly CollectionReceipt[],
): Map<string, number> {
  const byId = new Map(collections.map((item) => [item.id, item]));
  const counts = new Map<string, number>();
  for (const receipt of receipts) {
    const hit = new Set<string>();
    for (const id of receipt.collection_ids ?? []) {
      for (const item of withAncestors(byId, id)) hit.add(item);
    }
    for (const id of hit) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/** Belege, die in keiner (sichtbaren) Akte liegen. */
export function isWithoutCollection(receipt: CollectionReceipt): boolean {
  return (receipt.collection_ids ?? []).length === 0;
}

/**
 * Belege der Auswahl: `null` = alle, `WITHOUT_COLLECTION` = ohne Akte, sonst
 * die Akte samt Unterakten. Eine noch unbekannte Akte filtert nach direkter
 * Zugehörigkeit, statt alles zu zeigen.
 */
export function filterReceiptsByCollection<T extends CollectionReceipt>(
  receipts: readonly T[],
  collections: readonly DocumentCollection[],
  selectedId: string | null,
): T[] {
  if (!selectedId) return [...receipts];
  if (selectedId === WITHOUT_COLLECTION) return receipts.filter(isWithoutCollection);
  const scope = descendantIds(collections, selectedId);
  return receipts.filter((receipt) => (receipt.collection_ids ?? []).some((id) => scope.has(id)));
}

/**
 * Akte, in die ein neuer Beleg beim Upload kommt: nur eine gewählte manuelle
 * Akte, und eine private Akte nur für ihre eigene Person.
 */
export function uploadCollectionFor(
  collection: DocumentCollection | null | undefined,
  personId: string,
): DocumentCollection | null {
  if (!collection || collection.kind !== "manual") return null;
  if (collection.health_person_id && collection.health_person_id !== personId) return null;
  return collection;
}
