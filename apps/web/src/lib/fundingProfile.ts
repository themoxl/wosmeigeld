import { parseAmountToMinorUnits } from "./money";

export type YesNoUnknown = "" | "yes" | "no";

export interface FundingProfileDraft {
  applicantType: string;
  applicationDate: string;
  incomeEuro: string;
  childrenCount: string;
  disabilityPercent: string;
  selfOccupied: YesNoUnknown;
  existingHomeowner: YesNoUnknown;
}

function triState(value: unknown): YesNoUnknown {
  return value === true ? "yes" : value === false ? "no" : "";
}

export function fundingProfileDraft(facts: Record<string, unknown>): FundingProfileDraft {
  return {
    applicantType: typeof facts.applicant_type === "string" ? facts.applicant_type : "",
    applicationDate: typeof facts.application_date === "string" ? facts.application_date : "",
    incomeEuro:
      facts.household_income_year_minor == null
        ? ""
        : String(Number(facts.household_income_year_minor) / 100).replace(".", ","),
    childrenCount: facts.children_count == null ? "" : String(facts.children_count),
    disabilityPercent:
      facts.disability_severity_percent == null ? "" : String(facts.disability_severity_percent),
    selfOccupied: triState(facts.self_occupied),
    existingHomeowner: triState(facts.existing_homeowner),
  };
}

export function collectFundingProfileFacts(
  original: Record<string, unknown>,
  draft: FundingProfileDraft,
): Record<string, never> {
  // Zusätzliche, programmspezifische Angaben bleiben erhalten. Nur die
  // tatsächlich sichtbaren Felder werden ersetzt bzw. bewusst freigelassen.
  const next = { ...original };
  const set = (key: string, value: unknown) => {
    if (value === undefined || value === "") delete next[key];
    else next[key] = value;
  };
  const integer = (raw: string, label: string, max = Number.MAX_SAFE_INTEGER) => {
    if (!raw.trim()) return undefined;
    const parsed = Number(raw.trim());
    if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > max)
      throw new Error(
        `${label}: Bitte eine ganze Zahl${max < Number.MAX_SAFE_INTEGER ? ` zwischen 0 und ${max}` : " ab 0"} eingeben.`,
      );
    return parsed;
  };
  set("applicant_type", draft.applicantType);
  set("application_date", draft.applicationDate);
  const income = draft.incomeEuro.trim() ? parseAmountToMinorUnits(draft.incomeEuro) : null;
  if (draft.incomeEuro.trim() && (income === null || !Number.isSafeInteger(income) || income < 0))
    throw new Error("Jahreshaushaltseinkommen: Bitte einen gültigen Betrag ab 0 eingeben.");
  set("household_income_year_minor", income ?? undefined);
  set("children_count", integer(draft.childrenCount, "Anzahl Kinder"));
  set("disability_severity_percent", integer(draft.disabilityPercent, "Grad der Behinderung", 100));
  set("self_occupied", draft.selfOccupied ? draft.selfOccupied === "yes" : undefined);
  set(
    "existing_homeowner",
    draft.existingHomeowner ? draft.existingHomeowner === "yes" : undefined,
  );
  return next as Record<string, never>;
}
