import { describe, expect, it } from "vitest";
import {
  ancestorsOf,
  buildCollectionTree,
  collectionMarkers,
  collectionPathLabel,
  descendantIds,
  filterTree,
  flattenTree,
  parentOptions,
} from "../lib/collectionTree";
import type { DocumentCollection } from "../lib/documentsApi";

function akte(
  id: string,
  name: string,
  extra: Partial<DocumentCollection> = {},
): DocumentCollection {
  return {
    id,
    name,
    description: null,
    kind: "manual",
    tag: null,
    doc_type: null,
    query: null,
    document_count: 0,
    created_at: "2026-12-01",
    updated_at: "2026-12-01",
    parent_id: null,
    ...extra,
  };
}

const tree = [
  akte("haus", "Haus"),
  akte("strom", "Strom", { parent_id: "haus", path: [{ id: "haus", name: "Haus" }] }),
  akte("abschlag", "Abschläge", {
    parent_id: "strom",
    path: [
      { id: "haus", name: "Haus" },
      { id: "strom", name: "Strom" },
    ],
  }),
  akte("arzt", "Ärzte", { health_person_id: "p1", health_person_name: "Testperson Beispiel" }),
  akte("smart", "Alles KfW", { kind: "smart", query: "KfW" }),
  akte("waise", "Waise", { parent_id: "unsichtbar" }),
];

describe("collectionTree", () => {
  it("baut den Baum sortiert und stellt Akten ohne sichtbares Elternteil nach oben", () => {
    const roots = buildCollectionTree(tree);
    expect(roots.map((node) => node.collection.name)).toEqual([
      "Alles KfW",
      "Ärzte",
      "Haus",
      "Waise",
    ]);
    expect(flattenTree(roots).map((node) => [node.collection.id, node.depth])).toEqual([
      ["smart", 0],
      ["arzt", 0],
      ["haus", 0],
      ["strom", 1],
      ["abschlag", 2],
      ["waise", 0],
    ]);
  });

  it("übersteht Zyklen in fehlerhaften Daten", () => {
    const cyclic = [akte("a", "A", { parent_id: "b" }), akte("b", "B", { parent_id: "a" })];
    expect(
      flattenTree(buildCollectionTree(cyclic))
        .map((node) => node.collection.id)
        .sort(),
    ).toEqual(["a", "b"]);
  });

  it("liefert Unterakten, Vorfahren, Pfad und Kennzeichen", () => {
    expect([...descendantIds(tree, "haus")].sort()).toEqual(["abschlag", "haus", "strom"]);
    const abschlag = tree[2];
    expect(abschlag && collectionPathLabel(abschlag)).toBe("Haus / Strom / Abschläge");
    const withoutPath = akte("x", "X", { parent_id: "strom" });
    expect(ancestorsOf(tree, withoutPath).map((item) => item.id)).toEqual(["haus", "strom"]);
    const arzt = tree[3];
    expect(arzt && collectionMarkers(arzt)).toEqual(["privat · Testperson Beispiel"]);
    expect(
      collectionMarkers(akte("ki", "KI", { origin: "ai", reimbursement_source: true })),
    ).toEqual(["von der KI angelegt", "Quelle für Erstattungen"]);
  });

  it("bietet als Elternakte nur manuelle Akten außerhalb des eigenen Teilbaums an", () => {
    const haus = tree[0];
    const ids = parentOptions(tree, haus).map((node) => node.collection.id);
    expect(ids).not.toContain("haus");
    expect(ids).not.toContain("strom");
    expect(ids).not.toContain("smart");
    // Private Akten anderer Personen kommen für eine allgemeine Akte nicht infrage.
    expect(ids).not.toContain("arzt");
    expect(parentOptions(tree, undefined, "p1").map((node) => node.collection.id)).toContain(
      "arzt",
    );
  });

  it("filtert nach Namen und lässt die Vorfahren der Treffer stehen", () => {
    const filtered = flattenTree(filterTree(buildCollectionTree(tree), "abschl"));
    expect(filtered.map((node) => node.collection.id)).toEqual(["haus", "strom", "abschlag"]);
  });
});
