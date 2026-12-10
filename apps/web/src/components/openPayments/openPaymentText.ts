import { parseAmountToMinorUnits } from "../../lib/money";
import type {
  OpenPayment,
  OpenPaymentDueState,
  OpenPaymentKind,
  OpenPaymentUpdateInput,
} from "../../lib/openPaymentsApi";
import type { PaperlessStatus, PaymentVerdict } from "../../lib/paperlessApi";

// Texte und kleine Umrechnungen der offenen Zahlungen - an einer Stelle,
// damit Zeile, Seitenleiste und Formular dieselben Wörter benutzen.

export const KIND_LABELS: Record<OpenPaymentKind, string> = {
  transfer: "Überweisen",
  direct_debit: "Lastschrift",
  already_paid: "Laut Dokument bezahlt",
};

export const KIND_OPTIONS: { value: OpenPaymentKind; label: string }[] = [
  { value: "transfer", label: "Überweisen" },
  { value: "direct_debit", label: "Lastschrift (wird abgebucht)" },
  { value: "already_paid", label: "Laut Dokument schon bezahlt" },
];

/** Reihenfolge und Überschriften im Register "Offen". */
export const OPEN_SECTIONS: { state: OpenPaymentDueState; label: string; hint?: string }[] = [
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

export const VERDICT_LABELS: Record<PaymentVerdict, string> = {
  transfer: "Überweisen",
  direct_debit: "Wird abgebucht",
  already_paid: "Schon bezahlt",
  reminder: "Mahnung",
  no_payment: "Keine Zahlung",
};

export const PAPERLESS_STATUS_BADGE: Record<PaperlessStatus, { label: string; modifier: string }> =
  {
    active: { label: "Verbunden", modifier: "positive" },
    auth_failed: { label: "Schlüssel abgelehnt", modifier: "error" },
    unreachable: { label: "Nicht erreichbar", modifier: "warning" },
    error: { label: "Fehler", modifier: "error" },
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
export function doneText(payment: OpenPayment, formatDate: (value: string) => string): string {
  if (payment.status === "paid") {
    const when = payment.paid_on ? ` am ${formatDate(payment.paid_on)}` : "";
    if (payment.paid_via === "document") return `laut Dokument bezahlt${when}`;
    if (payment.paid_via === "manual") return `bezahlt${when} (ohne Buchung)`;
    return `bezahlt${when}`;
  }
  if (payment.status === "dismissed") {
    return `erledigt am ${formatDate(payment.updated_at)}`;
  }
  return "offen";
}

/** Betrag fürs Eingabefeld und für die Zwischenablage: 123456 -> "1234,56". */
export function minorToInput(minor: number): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  return `${sign}${Math.trunc(abs / 100)},${String(abs % 100).padStart(2, "0")}`;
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

// ---------------------------------------------------------------------------
// Formular: Entwurf (Texte der Eingabefelder) <-> Werte für die API
// ---------------------------------------------------------------------------

export interface PaymentDraft {
  title: string;
  creditor_name: string;
  creditor_iban: string;
  creditor_bic: string;
  amount: string;
  invoice_number: string;
  invoice_date: string;
  due_date: string;
  payment_reference: string;
  kind: OpenPaymentKind;
}

export interface PaymentValues {
  title: string;
  creditor_name: string | null;
  creditor_iban: string | null;
  creditor_bic: string | null;
  amount_minor: number | null;
  invoice_number: string | null;
  invoice_date: string | null;
  due_date: string | null;
  payment_reference: string | null;
  kind: OpenPaymentKind;
}

export const EMPTY_DRAFT: PaymentDraft = {
  title: "",
  creditor_name: "",
  creditor_iban: "",
  creditor_bic: "",
  amount: "",
  invoice_number: "",
  invoice_date: "",
  due_date: "",
  payment_reference: "",
  kind: "transfer",
};

export function draftOf(payment: OpenPayment): PaymentDraft {
  return {
    title: payment.title,
    creditor_name: payment.creditor_name ?? "",
    creditor_iban: payment.creditor_iban ?? "",
    creditor_bic: payment.creditor_bic ?? "",
    amount: payment.amount_minor === null ? "" : minorToInput(payment.amount_minor),
    invoice_number: payment.invoice_number ?? "",
    invoice_date: payment.invoice_date ?? "",
    due_date: payment.due_date ?? "",
    payment_reference: payment.payment_reference ?? "",
    kind: payment.kind,
  };
}

function text(value: string): string | null {
  return value.trim() || null;
}

function compactUpper(value: string): string | null {
  return value.replace(/\s+/g, "").toUpperCase() || null;
}

/** Prüft, was der Browser prüfen kann; IBAN/BIC-Prüfziffern prüft der Server. */
export function parseDraft(
  draft: PaymentDraft,
): { values: PaymentValues; error: null } | { values: null; error: string } {
  const title = draft.title.trim();
  if (!title) return { values: null, error: "Bitte einen Titel angeben." };
  let amount: number | null = null;
  if (draft.amount.trim()) {
    amount = parseAmountToMinorUnits(draft.amount.replace(/€/g, ""));
    if (amount === null) {
      return { values: null, error: "Den Betrag bitte als Zahl angeben, z. B. 123,45." };
    }
    if (amount <= 0) return { values: null, error: "Der Betrag muss größer als 0 sein." };
  }
  return {
    error: null,
    values: {
      title,
      creditor_name: text(draft.creditor_name),
      creditor_iban: compactUpper(draft.creditor_iban),
      creditor_bic: compactUpper(draft.creditor_bic),
      amount_minor: amount,
      invoice_number: text(draft.invoice_number),
      invoice_date: draft.invoice_date || null,
      due_date: draft.due_date || null,
      payment_reference: text(draft.payment_reference),
      kind: draft.kind,
    },
  };
}

/**
 * Nur geänderte Felder: der Server verwirft bei Betrag, Frist und Nummer
 * einen offenen Buchungsvorschlag - ein unverändertes Feld soll das nicht
 * auslösen.
 */
export function changesOf(payment: OpenPayment, values: PaymentValues): OpenPaymentUpdateInput {
  const changes: OpenPaymentUpdateInput = {};
  if (values.title !== payment.title) changes.title = values.title;
  if (values.kind !== payment.kind) changes.kind = values.kind;
  if (values.creditor_name !== payment.creditor_name) changes.creditor_name = values.creditor_name;
  if (values.creditor_iban !== payment.creditor_iban) changes.creditor_iban = values.creditor_iban;
  if (values.creditor_bic !== payment.creditor_bic) changes.creditor_bic = values.creditor_bic;
  if (values.amount_minor !== payment.amount_minor) changes.amount_minor = values.amount_minor;
  if (values.invoice_number !== payment.invoice_number) {
    changes.invoice_number = values.invoice_number;
  }
  if (values.invoice_date !== payment.invoice_date) changes.invoice_date = values.invoice_date;
  if (values.due_date !== payment.due_date) changes.due_date = values.due_date;
  if (values.payment_reference !== payment.payment_reference) {
    changes.payment_reference = values.payment_reference;
  }
  return changes;
}
