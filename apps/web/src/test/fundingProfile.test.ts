import { describe, expect, it } from "vitest";
import { collectFundingProfileFacts, fundingProfileDraft } from "../lib/fundingProfile";

describe("Förderprofil", () => {
  it("behält unbekannt als unbekannt, ohne Nein oder 0 zu raten", () => {
    expect(collectFundingProfileFacts({}, fundingProfileDraft({}))).toEqual({});
  });

  it("unterscheidet explizite Null und Nein und behält programmspezifische Felder", () => {
    const original = {
      household_income_year_minor: 0,
      children_count: 0,
      self_occupied: false,
      existing_homeowner: true,
      future_field: "behalten",
    };
    const draft = fundingProfileDraft(original);
    expect(draft.incomeEuro).toBe("0");
    expect(draft.selfOccupied).toBe("no");
    expect(collectFundingProfileFacts(original, draft)).toEqual(original);
    expect(
      collectFundingProfileFacts(original, { ...draft, existingHomeowner: "" }),
    ).not.toHaveProperty("existing_homeowner");
  });

  it("weist ungültige Eingaben ab, statt sie still zu verwerfen", () => {
    const empty = fundingProfileDraft({});
    expect(() => collectFundingProfileFacts({}, { ...empty, incomeEuro: "falsch" })).toThrow();
    expect(() => collectFundingProfileFacts({}, { ...empty, childrenCount: "1,5" })).toThrow();
    expect(() => collectFundingProfileFacts({}, { ...empty, disabilityPercent: "101" })).toThrow();
  });
});
