import type { OpenPaymentKind } from "../../lib/openPaymentsApi";
import { KIND_OPTIONS, type PaymentDraft } from "./openPaymentText";

type TextKey = Exclude<keyof PaymentDraft, "kind">;

interface FieldSpec {
  key: TextKey;
  label: string;
  /** Schlüssel im `evidence`-Objekt der Zahlung (wörtliches Zitat aus dem Dokument). */
  evidenceKey?: string;
  type?: "text" | "date";
  mono?: boolean;
  wide?: boolean;
  maxLength?: number;
  inputMode?: "decimal" | "text";
  placeholder?: string;
}

const FIELDS: FieldSpec[] = [
  { key: "title", label: "Titel", maxLength: 200, wide: true },
  { key: "creditor_name", label: "Empfänger", evidenceKey: "creditor_name", maxLength: 200 },
  { key: "creditor_iban", label: "IBAN", evidenceKey: "creditor_iban", mono: true, maxLength: 42 },
  { key: "creditor_bic", label: "BIC", evidenceKey: "creditor_bic", mono: true, maxLength: 14 },
  {
    key: "amount",
    label: "Betrag (€)",
    evidenceKey: "amount_minor",
    mono: true,
    inputMode: "decimal",
    placeholder: "z. B. 123,45",
  },
  {
    key: "invoice_number",
    label: "Rechnungsnummer",
    evidenceKey: "invoice_number",
    maxLength: 100,
  },
  { key: "invoice_date", label: "Rechnungsdatum", evidenceKey: "invoice_date", type: "date" },
  { key: "due_date", label: "Fällig am", evidenceKey: "due_date", type: "date" },
  {
    key: "payment_reference",
    label: "Verwendungszweck",
    evidenceKey: "payment_reference",
    maxLength: 300,
    wide: true,
  },
];

interface PaymentFieldsProps {
  idPrefix: string;
  draft: PaymentDraft;
  onChange: (next: PaymentDraft) => void;
  readOnly?: boolean;
  evidence?: Record<string, string>;
}

/**
 * Die Felder einer Zahlung - beim Erfassen und beim Korrigieren dieselben.
 * Unter jedem ausgelesenen Feld steht, was im Dokument stand, damit der
 * Abgleich mit dem Original ohne Suchen geht.
 */
export function PaymentFields({
  idPrefix,
  draft,
  onChange,
  readOnly = false,
  evidence = {},
}: PaymentFieldsProps) {
  const set = (key: TextKey, value: string) => onChange({ ...draft, [key]: value });

  return (
    <div className="open-payments-fields">
      {FIELDS.map((field) => {
        const id = `${idPrefix}-${field.key}`;
        const quote = field.evidenceKey ? evidence[field.evidenceKey] : undefined;
        const quoteId = quote ? `${id}-evidence` : undefined;
        return (
          <div
            key={field.key}
            className={field.wide ? "form-field open-payments-fields__wide" : "form-field"}
          >
            <label className="form-label" htmlFor={id}>
              {field.label}
            </label>
            <input
              id={id}
              className={field.mono ? "form-input form-input--mono" : "form-input"}
              type={field.type ?? "text"}
              inputMode={field.inputMode}
              value={draft[field.key]}
              maxLength={field.maxLength}
              placeholder={readOnly ? undefined : field.placeholder}
              readOnly={readOnly}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={quoteId}
              onChange={(event) => set(field.key, event.target.value)}
            />
            {quote && (
              <span id={quoteId} className="open-payments-evidence">
                Laut Dokument: „{quote}“
              </span>
            )}
          </div>
        );
      })}
      <div className="form-field">
        <label className="form-label" htmlFor={`${idPrefix}-kind`}>
          Art
        </label>
        <select
          id={`${idPrefix}-kind`}
          className="form-input"
          value={draft.kind}
          disabled={readOnly}
          onChange={(event) => onChange({ ...draft, kind: event.target.value as OpenPaymentKind })}
        >
          {KIND_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
