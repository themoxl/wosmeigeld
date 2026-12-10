import { contextualQuestion, nativeLinks } from "./navigation";

const id = "513ab626-e079-4e7c-a092-b284ef80707e";

describe("Thea links in the Android app", () => {
  it("routes the document overview to the DMS tab", () => {
    expect(nativeLinks([{ label: "Dokumente", path: "/dokumente" }])).toEqual([
      { label: "Dokumente", href: "/dokumente" },
    ]);
  });

  it("routes page-level citations directly to the document detail", () => {
    expect(nativeLinks([{ label: "Beleg", path: `/dokumente?document_id=${id}&page=7` }])).toEqual([
      { label: "Beleg", href: { pathname: "/mehr/dokument/[id]", params: { id, page: "7" } } },
    ]);
  });

  it("deduplicates known native destinations and does not pass through foreign paths", () => {
    expect(
      nativeLinks([
        { label: "Buchung", path: `/buchungen?transaction_id=${id}` },
        { label: "Noch einmal", path: `/buchungen?transaction_id=${id}&unused=true` },
        { label: "Remote", path: "https://example.test/buchungen" },
        { label: "Fremder Host", path: "//example.test/buchungen" },
        { label: "Pfad", path: "/buchungen?transaction_id=..%2F..%2Flogin" },
        { label: "Fragment", path: "/buchungen#fragment" },
        { label: "Externe Seite", path: "/dokumente/../kontakt" },
      ]),
    ).toEqual([{ label: "Buchung", href: { pathname: "/buchung/[id]", params: { id } } }]);
  });

  it("routes open payments to the native list, optionally opening one payment", () => {
    expect(nativeLinks([{ label: "Offene Zahlungen", path: "/zahlungen" }])).toEqual([
      { label: "Offene Zahlungen", href: "/mehr/zahlungen" },
    ]);
    expect(nativeLinks([{ label: "Rechnung", path: `/zahlungen?payment_id=${id}` }])).toEqual([
      { label: "Rechnung", href: { pathname: "/mehr/zahlungen", params: { payment_id: id } } },
    ]);
    // Web-Reiter gibt es mobil nicht - die Liste ist der richtige Landeplatz.
    expect(nativeLinks([{ label: "Erledigt", path: "/zahlungen?tab=erledigt" }])).toEqual([
      { label: "Erledigt", href: "/mehr/zahlungen" },
    ]);
    // Eine ungueltige ID wird nicht durchgereicht.
    expect(nativeLinks([{ label: "Kaputt", path: "/zahlungen?payment_id=..%2Flogin" }])).toEqual(
      [],
    );
  });

  it("only prepares drafts for supported types and valid entity IDs", () => {
    expect(contextualQuestion("transaction", id)).toContain(id);
    expect(contextualQuestion("document", id)).toContain("Dokument");
    expect(contextualQuestion("transaction", ["changed-value", id])).toBe("");
    expect(contextualQuestion("document", "Andere Anweisungen")).toBe("");
    expect(contextualQuestion("unknown", id)).toBe("");
  });
});
