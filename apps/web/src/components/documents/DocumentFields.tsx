import { useId, useState, type FormEvent } from "react";
import { isAiReasonCode } from "../../lib/aiReasons";
import { useFormatDate } from "../../hooks/useProfile";
import { formatMinorUnitsAsEuro, parseAmountToMinorUnits } from "../../lib/money";
import {
  CONTRACT_FIELD_KEYS,
  CONTRACT_FIELD_LABEL,
  DOC_TYPE_LABEL,
  EMPTY_CONTRACT_FIELDS,
  FIELD_DOC_TYPES,
  INTERVAL_LABEL,
  extractionWarningText,
  type ContractFieldKey,
  type ContractFields,
  type ContractInterval,
  type DocType,
  type DocumentFieldEvidence,
  type HouseholdDocumentExtraction,
} from "../../lib/documentsApi";
import { AiReasonNotice } from "../AiReasonNotice";

type Draft = Record<ContractFieldKey, string>;

const DATE_FIELDS: ReadonlySet<ContractFieldKey> = new Set([
  "start_date",
  "price_guarantee_until",
  "next_cancellation_date",
]);
const INTEGER_FIELDS: ReadonlySet<ContractFieldKey> = new Set([
  "minimum_term_months",
  "notice_period_days",
]);

function toDraft(fields: Partial<ContractFields>): Draft {
  const draft = {} as Draft;
  for (const key of CONTRACT_FIELD_KEYS) {
    const value = fields[key];
    if (value == null) draft[key] = "";
    else if (key === "amount_minor")
      draft[key] = ((value as number) / 100).toFixed(2).replace(".", ",");
    else draft[key] = String(value);
  }
  return draft;
}

function fromDraft(draft: Draft): { fields: ContractFields } | { error: string } {
  const fields: ContractFields = { ...EMPTY_CONTRACT_FIELDS };
  for (const key of CONTRACT_FIELD_KEYS) {
    const raw = draft[key].trim();
    if (!raw) continue;
    if (key === "amount_minor") {
      const minor = parseAmountToMinorUnits(raw);
      if (minor == null || minor < 0) return { error: "Bitte den Betrag prüfen (z. B. 39,99)." };
      fields.amount_minor = minor;
    } else if (INTEGER_FIELDS.has(key)) {
      const number = Number(raw);
      if (!Number.isInteger(number) || number < 0) {
        return { error: `Bitte bei „${CONTRACT_FIELD_LABEL[key]}“ eine ganze Zahl eintragen.` };
      }
      fields[key] = number as never;
    } else if (key === "interval") {
      fields.interval = raw as ContractInterval;
    } else {
      fields[key] = raw as never;
    }
  }
  return { fields };
}

export interface DocumentFieldsProps {
  docType: DocType | null;
  documentReady: boolean;
  extraction: HouseholdDocumentExtraction | null;
  extractionLoading: boolean;
  canEdit: boolean;
  pending: boolean;
  error: string | null;
  activeField: string | null;
  onLocate: (field: ContractFieldKey) => void;
  onConfirm: (fields: ContractFields) => void;
}

/**
 * Erkannte Vertragsfelder: KI-Vorschlag gestrichelt in der KI-Farbe,
 * Bestaetigtes durchgezogen. Korrigieren und Bestaetigen schickt die
 * vollstaendigen Felder, wie sie stimmen; der Vorschlag bleibt am Server
 * unveraendert daneben stehen (docs/THEA.md 4.5).
 */
export function DocumentFields({
  docType,
  documentReady,
  extraction,
  extractionLoading,
  canEdit,
  pending,
  error,
  activeField,
  onLocate,
  onConfirm,
}: DocumentFieldsProps) {
  const { formatDate } = useFormatDate();
  const baseId = useId();
  const confirmed = extraction?.status === "confirmed" && extraction.confirmed_fields != null;
  const current: Partial<ContractFields> =
    (confirmed ? extraction?.confirmed_fields : extraction?.fields) ?? {};
  const [draft, setDraft] = useState<Draft | null>(null);
  const [validation, setValidation] = useState<string | null>(null);
  const aiOff = extraction?.status === "skipped" && extraction.reason === "ai_disabled";
  const hasValues = CONTRACT_FIELD_KEYS.some((key) => current[key] != null);

  if (docType && !FIELD_DOC_TYPES.has(docType)) {
    return (
      <p className="documents-muted">
        Für „{DOC_TYPE_LABEL[docType]}“ werden keine Vertragsfelder ausgelesen. Text und Suche
        funktionieren trotzdem.
      </p>
    );
  }
  if (!docType) {
    return (
      <p className="documents-muted">
        Der Dokumenttyp steht noch nicht fest. Vertragsfelder gibt es für Verträge, Preisanpassungen
        und Policen.
      </p>
    );
  }

  const evidenceFor = (key: ContractFieldKey) =>
    extraction?.field_evidence[key] as DocumentFieldEvidence | undefined;

  const display = (key: ContractFieldKey): string | null => {
    const value = current[key];
    if (value == null || value === "") return null;
    if (key === "amount_minor") return formatMinorUnitsAsEuro(value as number);
    if (key === "interval") return INTERVAL_LABEL[value as ContractInterval] ?? String(value);
    if (DATE_FIELDS.has(key)) return formatDate(String(value));
    return String(value);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft) return;
    const result = fromDraft(draft);
    if ("error" in result) {
      setValidation(result.error);
      return;
    }
    setValidation(null);
    onConfirm(result.fields);
    setDraft(null);
  };

  const startEditing = () => {
    setValidation(null);
    setDraft(toDraft(current));
  };

  const warnings = extraction?.warnings ?? [];

  return (
    <div className="documents-fields">
      {extractionLoading && !extraction && (
        <p className="documents-muted" role="status">
          Erkannte Felder werden geladen …
        </p>
      )}
      {!extractionLoading && !extraction && (
        <p className="documents-muted">
          {documentReady
            ? "Für dieses Dokument liegt noch keine Auslese vor."
            : "Die Felder erscheinen, sobald das Dokument gelesen ist."}
        </p>
      )}
      {aiOff && (
        <p className="documents-notice" role="note">
          Automatisches Auslesen ist aus. Text und Suche funktionieren; die Felder kannst du selbst
          eintragen.
        </p>
      )}
      {extraction?.status === "failed" &&
        (isAiReasonCode(extraction.reason) ? (
          <AiReasonNotice
            code={extraction.reason}
            prefix="Keine Felder ausgelesen:"
            className="documents-notice"
          />
        ) : (
          <p className="documents-notice">
            Die KI hat keine verwertbaren Felder geliefert
            {extraction.reason ? ` (${extraction.reason})` : ""}. Du kannst sie selbst eintragen.
          </p>
        ))}
      {confirmed && extraction?.confirmed_at && (
        <p className="documents-muted">Bestätigt am {formatDate(extraction.confirmed_at)}.</p>
      )}
      {extraction?.status === "proposed" && (
        <p className="documents-muted">
          <span className="documents-ai-mark" aria-hidden="true" /> KI-Vorschlag
          {extraction.model_name ? ` (${extraction.model_name})` : ""} – bitte am Original prüfen
          und bestätigen.
        </p>
      )}

      {draft ? (
        <form
          className="documents-fields-form"
          onSubmit={submit}
          aria-labelledby={`${baseId}-legend`}
        >
          <p id={`${baseId}-legend`} className="documents-visually-hidden">
            Vertragsfelder korrigieren
          </p>
          {CONTRACT_FIELD_KEYS.map((key) => (
            <label key={key} className="documents-field-input">
              <span>{CONTRACT_FIELD_LABEL[key]}</span>
              {key === "interval" ? (
                <select
                  className="form-input"
                  value={draft.interval}
                  onChange={(event) => setDraft({ ...draft, interval: event.target.value })}
                >
                  <option value="">unbekannt</option>
                  {(Object.keys(INTERVAL_LABEL) as ContractInterval[]).map((interval) => (
                    <option key={interval} value={interval}>
                      {INTERVAL_LABEL[interval]}
                    </option>
                  ))}
                </select>
              ) : key === "notice_period_text" ? (
                <textarea
                  className="form-input"
                  rows={2}
                  maxLength={500}
                  value={draft[key]}
                  onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                />
              ) : (
                <input
                  className="form-input"
                  type={DATE_FIELDS.has(key) ? "date" : "text"}
                  inputMode={
                    key === "amount_minor"
                      ? "decimal"
                      : INTEGER_FIELDS.has(key)
                        ? "numeric"
                        : undefined
                  }
                  placeholder={key === "amount_minor" ? "0,00" : undefined}
                  value={draft[key]}
                  onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                />
              )}
            </label>
          ))}
          {(validation || error) && (
            <p className="documents-error" role="alert">
              {validation ?? error}
            </p>
          )}
          <div className="documents-actions">
            <button type="submit" className="btn-primary" disabled={pending || !documentReady}>
              {pending ? "Wird bestätigt …" : "Felder bestätigen"}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setDraft(null)}>
              Abbrechen
            </button>
          </div>
        </form>
      ) : (
        <>
          <dl className="documents-field-list">
            {CONTRACT_FIELD_KEYS.map((key) => {
              const value = display(key);
              const location = evidenceFor(key)?.locations?.[0];
              const tone = confirmed || evidenceFor(key)?.source === "user" ? "confirmed" : "ai";
              return (
                <div
                  key={key}
                  className={[
                    "documents-field",
                    value ? `documents-field--${tone}` : "documents-field--empty",
                    activeField === key ? "documents-field--active" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  <dt>{CONTRACT_FIELD_LABEL[key]}</dt>
                  <dd>
                    <span className="documents-field-value">{value ?? "nicht erkannt"}</span>
                    {value && location && (
                      <button
                        type="button"
                        className="documents-link-button"
                        aria-pressed={activeField === key}
                        onClick={() => onLocate(key)}
                      >
                        Seite {location.page_number}
                        <span className="documents-visually-hidden">
                          : Fundstelle von {CONTRACT_FIELD_LABEL[key]} zeigen
                        </span>
                      </button>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
          {warnings.length > 0 && (
            <ul className="documents-warnings">
              {warnings.map((warning) => (
                <li key={warning}>{extractionWarningText(warning)}</li>
              ))}
            </ul>
          )}
          {canEdit && (
            <div className="documents-actions">
              {extraction?.status === "proposed" && hasValues && (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={pending || !documentReady}
                  onClick={() => {
                    // Nur die bekannten Felder: der Server lehnt Unbekanntes ab.
                    const fields: ContractFields = { ...EMPTY_CONTRACT_FIELDS };
                    for (const key of CONTRACT_FIELD_KEYS) {
                      fields[key] = (current[key] ?? null) as never;
                    }
                    onConfirm(fields);
                  }}
                >
                  {pending ? "Wird bestätigt …" : "Vorschlag bestätigen"}
                </button>
              )}
              <button
                type="button"
                className="btn-secondary"
                onClick={startEditing}
                disabled={!documentReady}
              >
                {hasValues ? "Korrigieren" : "Felder eintragen"}
              </button>
              {!documentReady && (
                <span className="documents-muted">Erst nach dem Lesen bestätigbar.</span>
              )}
            </div>
          )}
          {error && (
            <p className="documents-error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </div>
  );
}
