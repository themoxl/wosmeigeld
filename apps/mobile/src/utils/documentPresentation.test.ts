import type { HouseholdDocumentLink } from "../api/documents";
import {
  collectionMarkers,
  collectionPathLabel,
  collectionSummary,
  collectionTraits,
  documentDuplicateNotice,
  documentEntityHref,
  documentHealthBadge,
  isHealthDocument,
  sortCollectionsByPath,
  titleSourceNote,
} from "./documentPresentation";

function link(
  entity_type: HouseholdDocumentLink["entity_type"],
  entity_label: string | null = "Beispiel",
): HouseholdDocumentLink {
  return {
    id: "link",
    document_id: "document",
    entity_type,
    entity_id: "target",
    entity_label,
    role: null,
    created_by: null,
    created_at: "2026-11-29T12:00:00Z",
  };
}

describe("mobile DMS Linkziele", () => {
  it.each([
    ["contract", "/vertrag/[id]"],
    ["transaction", "/buchung/[id]"],
    ["insurance_policy", "/versicherung/[id]"],
    ["project", "/vorhaben/[id]"],
  ] as const)("öffnet %s in der bestehenden Detailroute", (type, pathname) => {
    expect(documentEntityHref(link(type))).toEqual({ pathname, params: { id: "target" } });
  });
  it("öffnet keine unbekannten oder nicht sichtbaren Ziele", () => {
    expect(documentEntityHref(link("contract", null))).toBeNull();
    expect(documentEntityHref(link("funding_program_version"))).toBeNull();
    expect(documentEntityHref(link("dish"))).toBeNull();
  });
});

describe("mobile DMS Gesundheitsbelege", () => {
  it("zeigt Gesundheitsbelege mit und ohne Personenname", () => {
    expect(documentHealthBadge({ health_person_id: "p1", health_person_name: " Alex " })).toEqual({
      label: "Gesundheitsbeleg · Alex",
      tone: "cyan",
    });
    expect(documentHealthBadge({ health_person_id: "p1", health_person_name: null })?.label).toBe(
      "Gesundheitsbeleg",
    );
  });
  it("kennzeichnet Vorschläge der Erkennung", () => {
    const suggestion = { health_person_id: null, health_suggested: true };
    expect(documentHealthBadge(suggestion)?.label).toBe("Möglicher Gesundheitsbeleg");
    expect(isHealthDocument(suggestion)).toBe(true);
  });
  it("behandelt Dokumente älterer Server als allgemein", () => {
    expect(documentHealthBadge({})).toBeNull();
    expect(isHealthDocument({})).toBe(false);
    expect(isHealthDocument({ health_person_id: "p1" })).toBe(true);
  });
});

function akte(name: string, ...parents: string[]) {
  return { id: name, name, path: parents.map((parent) => ({ id: parent, name: parent })) };
}

describe("mobile DMS Akten-Baum", () => {
  it("zeigt den vollen Pfad einer Akte", () => {
    expect(collectionPathLabel(akte("Zahnarzt", "Gesundheit", "Testperson Beispiel"))).toBe(
      "Gesundheit / Testperson Beispiel / Zahnarzt",
    );
    expect(collectionPathLabel(akte("Versicherungen"))).toBe("Versicherungen");
    // Ältere Server liefern keinen Pfad.
    expect(collectionPathLabel({ name: " Steuer " })).toBe("Steuer");
  });

  it("sortiert Ebene für Ebene, Unterakten direkt nach der Elternakte", () => {
    const sorted = sortCollectionsByPath([
      akte("Steuer"),
      akte("Zahnarzt", "Gesundheit"),
      akte("Gesundheit"),
      akte("Gesundheit Extra"),
      akte("Augenarzt", "Gesundheit"),
      akte("Ärztehaus"),
    ]);
    expect(sorted.map(collectionPathLabel)).toEqual([
      "Ärztehaus",
      "Gesundheit",
      "Gesundheit / Augenarzt",
      "Gesundheit / Zahnarzt",
      "Gesundheit Extra",
      "Steuer",
    ]);
  });

  it("verändert die übergebene Liste nicht", () => {
    const list = [akte("B"), akte("A")];
    sortCollectionsByPath(list);
    expect(list.map((item) => item.name)).toEqual(["B", "A"]);
  });

  it("kennzeichnet private und von der KI angelegte Akten", () => {
    expect(
      collectionMarkers({
        health_person_id: "person-1",
        health_person_name: " Testperson Beispiel ",
        origin: "ai",
      }),
    ).toEqual([
      { label: "privat · Testperson Beispiel", tone: "cyan" },
      { label: "KI", tone: "purple" },
    ]);
    expect(collectionMarkers({ health_person_id: "person-1", health_person_name: null })).toEqual([
      { label: "privat", tone: "cyan" },
    ]);
    expect(collectionMarkers({ origin: "migration" })).toEqual([]);
    expect(collectionMarkers({})).toEqual([]);
  });

  it("beschreibt Art und Kennzeichen ohne Anzahl", () => {
    expect(collectionTraits({ kind: "smart", origin: "ai" })).toBe("Intelligent · KI");
    expect(collectionTraits({ kind: "manual", origin: "user" })).toBe("");
  });

  it("fasst Anzahl inkl. Unterakten, Art und Kennzeichen zusammen", () => {
    expect(
      collectionSummary({
        kind: "manual",
        document_count: 1,
        total_count: 4,
        health_person_id: "person-1",
        health_person_name: "Testperson Beispiel",
        origin: "ai",
      }),
    ).toBe("4 Dokumente · privat · Testperson Beispiel · KI");
    // Ältere Server: nur direkte Dokumente.
    expect(collectionSummary({ kind: "smart", document_count: 1 })).toBe(
      "1 Dokument · Intelligent",
    );
  });
});

describe("mobile DMS Duplikate und Titelherkunft", () => {
  it("nennt das Original eines Duplikats", () => {
    expect(
      documentDuplicateNotice({
        duplicate_of_id: "doc-1",
        duplicate_of_title: "Police Musterkasse",
      }),
    ).toBe("Duplikat von „Police Musterkasse“");
  });

  it("verrät kein unsichtbares Original", () => {
    expect(documentDuplicateNotice({ duplicate_of_id: "doc-1", duplicate_of_title: null })).toBe(
      "Duplikat eines Dokuments, das du nicht sehen kannst",
    );
    expect(documentDuplicateNotice({ duplicate_of_id: "doc-1", duplicate_of_title: "  " })).toBe(
      "Duplikat eines Dokuments, das du nicht sehen kannst",
    );
  });

  it("zeigt ohne Duplikat keinen Hinweis", () => {
    expect(documentDuplicateNotice({ duplicate_of_id: null, duplicate_of_title: null })).toBeNull();
    expect(documentDuplicateNotice({})).toBeNull();
  });

  it("nennt die Herkunft eines Titels nur bei KI oder Nutzer", () => {
    expect(titleSourceNote({ title_source: "model" })).toBe("Titel von der KI");
    expect(titleSourceNote({ title_source: "user" })).toBe("Titel von dir");
    expect(titleSourceNote({ title_source: "file" })).toBeNull();
    expect(titleSourceNote({ title_source: null })).toBeNull();
    expect(titleSourceNote({})).toBeNull();
  });
});
