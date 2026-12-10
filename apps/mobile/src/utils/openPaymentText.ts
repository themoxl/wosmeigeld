import type {
  OpenPayment,
  OpenPaymentDueState,
  OpenPaymentKind,
  OpenPaymentMatch,
  PaperlessStatus,
} from "../api/types";
import type { AccentTone } from "../theme";
import { formatNumericDate } from "./dates";
import { formatMinorUnits } from "./money";

// Texte und kleine Umrechnungen der offenen Zahlungen - an einer Stelle,
// damit Liste, Detail und Benachrichtigung dieselben Wörter benutzen.
//
// Die Wörter sind aus der Webansicht übernommen
// (apps/web/src/components/openPayments/openPaymentText.ts), damit Web und
// App gleich sprechen. Bewusst kopiert statt importiert: die App bündelt
// keinen Web-Code. Wer dort einen Text ändert, ändert ihn hier mit.

export const KIND_LABELS: Record<OpenPaymentKind, string> = {
  transfer: "Überweisen",
  direct_debit: "Lastschrift",
  already_paid: "Laut Dokument bezahlt",
};

/** Farbton der Art-Pille: Überweisen verlangt etwas, eine Lastschrift nur Aufmerksamkeit. */
export const KIND_TONES: Record<OpenPaymentKind, AccentTone> = {
  transfer: "info",
  direct_debit: "cyan",
  already_paid: "positive",
};

export type OpenSection = {
  state: Exclude<OpenPaymentDueState, "done">;
  label: string;
  hint?: string;
};

/** Reihenfolge und Überschriften der offenen Zahlungen. */
export const OPEN_SECTIONS: OpenSection[] = [
  { state: "overdue", label: "Überfällig" },
  { state: "due_soon", label: "Bald fällig (7 Tage)" },
  { state: "no_due_date", label: "Ohne Frist" },
  { state: "later", label: "Später" },
  {
    state: "expected",
    label: "Wird abgebucht",
    hint: "Lastschriften – nichts zu überweisen, nur im Blick behalten.",
  },
];

export const PAPERLESS_STATUS_BADGE: Record<PaperlessStatus, { label: string; tone: AccentTone }> =
  {
    active: { label: "Verbunden", tone: "positive" },
    auth_failed: { label: "Schlüssel abgelehnt", tone: "warning" },
    unreachable: { label: "Nicht erreichbar", tone: "highlight" },
    error: { label: "Fehler", tone: "warning" },
  };

/** Beschriftung der wörtlichen Zitate aus dem Dokument (`evidence`). */
export const EVIDENCE_LABELS: Record<string, string> = {
  creditor_name: "Empfänger",
  creditor_iban: "IBAN",
  creditor_bic: "BIC",
  amount_minor: "Betrag",
  fee_minor: "Gebühr",
  invoice_number: "Rechnungsnummer",
  invoice_date: "Rechnungsdatum",
  due_date: "Fällig am",
  payment_reference: "Verwendungszweck",
};

const WARNING_TEXTS: Record<string, string> = {
  iban_invalid: "IBAN ungültig – nicht übernommen",
  own_iban: "Eigene IBAN erkannt – nicht übernommen",
  due_date_computed: "Frist aus Zahlungsziel berechnet",
  manual_override: "Von Hand angelegt – Betrag prüfen",
  amount_minor_unit_assumed: "Betrag in Euro angenommen",
  fee_minor_unit_assumed: "Gebühr in Euro angenommen",
  amount_negative: "Negativer Betrag – nicht übernommen",
  amount_minor_invalid: "Betrag nicht lesbar – nicht übernommen",
  due_before_invoice: "Frist vor dem Rechnungsdatum – nicht übernommen",
  due_date_invalid: "Frist nicht lesbar – nicht übernommen",
  due_date_implausible: "Frist unplausibel – nicht übernommen",
  invoice_date_invalid: "Rechnungsdatum nicht lesbar – nicht übernommen",
  invoice_date_implausible: "Rechnungsdatum unplausibel – nicht übernommen",
};

/** Hinweise, die nur erklären, woher ein Wert stammt - kein Fehlerverdacht. */
const NOTE_WARNINGS = new Set(["due_date_computed", "manual_override"]);

export interface WarningView {
  code: string;
  text: string;
  tone: "warning" | "note";
  /** Bei "duplicate_of:<id>": die andere Zahlung. */
  duplicateOf: string | null;
}

/** Lesbarer Text zu einem Maschinenhinweis; unbekannte Kennungen bleiben roh stehen. */
export function warningView(code: string): WarningView {
  if (code.startsWith("duplicate_of:")) {
    return {
      code,
      text: "Möglicherweise doppelt",
      tone: "warning",
      duplicateOf: code.slice("duplicate_of:".length) || null,
    };
  }
  if (code.startsWith("model_input_partial:")) {
    return { code, text: "Dokument nur teilweise gelesen", tone: "warning", duplicateOf: null };
  }
  return {
    code,
    text: WARNING_TEXTS[code] ?? code,
    tone: NOTE_WARNINGS.has(code) ? "note" : "warning",
    duplicateOf: null,
  };
}

function days(count: number): string {
  // Dativ: "seit 1 Tag", "seit 2 Tagen", "in 3 Tagen".
  return count === 1 ? "1 Tag" : `${count} Tagen`;
}

/**
 * Relative Frist aus `days_until_due` (rechnet der Server in der Zeitzone
 * des Haushalts) - "in 3 Tagen", "seit 2 Tagen überfällig".
 */
export function dueText(payment: OpenPayment): string | null {
  if (payment.status !== "open") return null;
  const left = payment.days_until_due;
  if (left === null) {
    return payment.due_state === "expected" ? null : "keine Frist bekannt";
  }
  if (payment.due_state === "expected") {
    if (left < 0) return `Abbuchung seit ${days(-left)} erwartet`;
    if (left === 0) return "Abbuchung heute";
    if (left === 1) return "Abbuchung morgen";
    return `Abbuchung in ${days(left)}`;
  }
  if (left < 0) return `seit ${days(-left)} überfällig`;
  if (left === 0) return "heute fällig";
  if (left === 1) return "morgen fällig";
  return `in ${days(left)}`;
}

/** Stand einer erledigten Zahlung, z. B. "bezahlt am 03.12.2026". */
export function doneText(payment: OpenPayment): string {
  if (payment.status === "paid") {
    const when = payment.paid_on ? ` am ${formatNumericDate(payment.paid_on)}` : "";
    if (payment.paid_via === "document") return `laut Dokument bezahlt${when}`;
    if (payment.paid_via === "manual") return `bezahlt${when} (ohne Buchung)`;
    return `bezahlt${when}`;
  }
  if (payment.status === "dismissed") {
    return `erledigt am ${formatNumericDate(payment.updated_at)}`;
  }
  return "offen";
}

/** Kopfzeile des Details: Gruppe und relative Frist, oder der Erledigt-Stand. */
export function statusLine(payment: OpenPayment): string {
  if (payment.status !== "open") return doneText(payment);
  const section = OPEN_SECTIONS.find((item) => item.state === payment.due_state)?.label;
  return [section, dueText(payment)].filter(Boolean).join(" · ");
}

/** Die gefundene Buchung in einer Zeile: "05.12.2026 89,90 € · Stadtwerke · Girokonto". */
export function bookingText(match: OpenPaymentMatch): string {
  return [
    `${formatNumericDate(match.booked_date)} ${formatMinorUnits(match.amount_minor, match.currency)}`,
    match.payee,
    match.account_name,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Angezeigter Name einer Zahlung: der Empfänger, sonst der Titel. */
export function paymentName(payment: OpenPayment): string {
  return payment.creditor_name ?? payment.title;
}

/** IBAN in Vierergruppen zum Lesen; kopiert wird sie ohne Leerzeichen. */
export function groupIban(iban: string): string {
  return iban.replace(/(.{4})/g, "$1 ").trim();
}

export function countText(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Meldung aus einer Fehlerantwort. Pydantic stellt Prüfmeldungen ein
 * "Value error, " voran - das braucht niemand zu lesen.
 */
export function errorText(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  return message.replace(/(^|; )Value error, /g, "$1").trim() || fallback;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * "vor 5 Minuten", "gestern" - für den letzten Paperless-Abruf, bei dem die
 * Nähe wichtiger ist als die Uhrzeit. Ab einer Woche wird das Datum genannt
 * (gleiche Regel wie apps/web/src/lib/relativeTime.ts).
 */
export function formatRelativeTime(value: string, now: Date = new Date()): string {
  const date = new Date(value);
  const time = date.getTime();
  if (Number.isNaN(time)) return value;
  const diff = now.getTime() - time;
  if (diff < 0) return formatNumericDate(date);
  if (diff < MINUTE) return "gerade eben";
  if (diff < HOUR) {
    const minutes = Math.floor(diff / MINUTE);
    return minutes === 1 ? "vor 1 Minute" : `vor ${minutes} Minuten`;
  }
  if (diff < DAY) {
    const hours = Math.floor(diff / HOUR);
    return hours === 1 ? "vor 1 Stunde" : `vor ${hours} Stunden`;
  }
  if (diff < 7 * DAY) {
    const dayCount = Math.floor(diff / DAY);
    return dayCount === 1 ? "gestern" : `vor ${dayCount} Tagen`;
  }
  return formatNumericDate(date);
}

export type OpenPaymentGroup = OpenSection & { payments: OpenPayment[] };

/**
 * Gliedert die Serverantwort in die offenen Abschnitte (nur die mit Inhalt)
 * und die erledigten Zahlungen. Die Reihenfolge innerhalb eines Abschnitts
 * kommt vom Server (nach Dringlichkeit) und wird hier nicht nachsortiert.
 */
export function groupOpenPayments(items: OpenPayment[]): {
  sections: OpenPaymentGroup[];
  done: OpenPayment[];
} {
  const sections = OPEN_SECTIONS.map((section) => ({
    ...section,
    payments: items.filter((payment) => payment.due_state === section.state),
  })).filter((section) => section.payments.length > 0);
  return { sections, done: items.filter((payment) => payment.due_state === "done") };
}

/** Summe der bekannten Beträge eines Abschnitts (Zahlungen ohne Betrag zählen nicht). */
export function sumAmounts(payments: OpenPayment[]): number {
  return payments.reduce((total, payment) => total + (payment.amount_minor ?? 0), 0);
}
