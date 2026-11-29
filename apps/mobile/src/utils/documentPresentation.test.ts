import type { HouseholdDocumentLink } from "../api/documents";
import { documentEntityHref } from "./documentPresentation";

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
