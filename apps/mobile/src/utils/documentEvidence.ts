import type { HouseholdDocumentExtraction } from "../api/documents";
import { formatDueDate } from "./dates";

const FIELDS = {
  provider: "Anbieter",
  contract_number: "Vertragsnummer",
  amount_minor: "Betrag",
  interval: "Zahlweise",
  start_date: "Vertragsbeginn",
  minimum_term_months: "Mindestlaufzeit (Monate)",
  notice_period_days: "Kündigungsfrist (Tage)",
  notice_period_text: "Kündigungsfrist laut Dokument",
  price_guarantee_until: "Preisgarantie bis",
  next_cancellation_date: "Nächster Kündigungstermin",
} as const;

const DATES = new Set(["start_date", "price_guarantee_until", "next_cancellation_date"]);
const INTERVALS: Record<string, string> = {
  monthly: "Monatlich",
  quarterly: "Vierteljährlich",
  half_yearly: "Halbjährlich",
  yearly: "Jährlich",
};

type Box = [number, number, number, number];
type Location = { page: number; box: Box | null; approximate: boolean };
export type ExtractionField = {
  key: string;
  label: string;
  value: string | number;
  location: Location | null;
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readBox(value: unknown): Box | null {
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    !value.every((n) => typeof n === "number" && n >= 0 && n <= 1)
  ) {
    return null;
  }
  const [x0, y0, x1, y1] = value as Box;
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null;
}

function firstLocation(evidence: unknown, pageCount: number): Location | null {
  const { locations } = record(evidence);
  if (!Array.isArray(locations)) return null;
  for (const location of locations) {
    const { page_number: page, box, method } = record(location);
    if (typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= pageCount) {
      return {
        page,
        box: readBox(box),
        approximate: typeof method === "string" && method.startsWith("vision"),
      };
    }
  }
  return null;
}

export function documentExtractionFields(
  extraction: HouseholdDocumentExtraction,
  pageCount: number,
): ExtractionField[] {
  const values = record(extraction.confirmed_fields ?? extraction.fields);
  const evidence = record(extraction.field_evidence);
  return Object.entries(FIELDS).flatMap(([key, label]) => {
    let value = values[key];
    if (typeof value === "string" && value.trim()) {
      if (DATES.has(key) && /^\d{4}-\d{2}-\d{2}$/.test(value)) value = formatDueDate(value);
      if (key === "interval" && typeof value === "string") value = INTERVALS[value] ?? value;
    } else if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      return [];
    }
    if (typeof value !== "number" && typeof value !== "string") return [];
    return [{ key, label, value, location: firstLocation(evidence[key], pageCount) }];
  });
}

/** Ungedrehte PDF-Fundstellen auf das vom Server gedrehte Seitenbild abbilden. */
export function displayedDocumentBox(box: Box, rotation: number): Box {
  const [x0, y0, x1, y1] = box;
  if (rotation === 90) return [1 - y1, x0, 1 - y0, x1];
  if (rotation === 180) return [1 - x1, 1 - y1, 1 - x0, 1 - y0];
  if (rotation === 270) return [y0, 1 - x1, y1, 1 - x0];
  return box;
}
