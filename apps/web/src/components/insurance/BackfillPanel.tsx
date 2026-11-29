import { formatMinorUnitsAsEuro } from "../../lib/money";
import {
  isPolicyReady,
  FREQUENCY_LABEL,
  type BackfillPreview,
  type Frequency,
  type InsurancePolicy,
  type InsuranceSummary,
} from "../../lib/insuranceApi";

function frequencyLabel(value: string): string {
  return FREQUENCY_LABEL[value as Frequency] ?? value;
}

/** Eine Zeile der Fortschrittsliste. `open` faerbt sie als offenen Punkt -
 *  erledigte Schritte bleiben sichtbar, damit der Fortschritt nachvollziehbar
 *  ist und nicht nur der Rest. */
function Step({ label, open }: { label: string; open: boolean }) {
  return (
    <span className={`insurance-step${open ? " insurance-step--open" : ""}`}>
      <span className="insurance-step-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

export interface BackfillPanelProps {
  preview: BackfillPreview | null;
  policies: InsurancePolicy[];
  summary: InsuranceSummary | null;
  canEdit: boolean;
  busy: boolean;
  error: string | null;
  onRunBackfill: () => void;
  embedded?: boolean;
}

export function BackfillPanel({
  preview,
  policies,
  summary,
  canEdit,
  busy,
  error,
  onRunBackfill,
  embedded = false,
}: BackfillPanelProps) {
  // Ist nichts mehr zu uebernehmen, verschwindet der Abschnitt. Er ist der
  // Einstieg ins Modul, nicht sein Dauerinventar.
  if (!preview || preview.items.length === 0) {
    return null;
  }

  const ready = policies.filter(isPolicyReady).length;
  const total = policies.length + preview.items.length;
  const readyShare = total > 0 ? Math.round((ready / total) * 100) : 0;

  return (
    <section
      className="insurance-block"
      aria-labelledby={embedded ? undefined : "insurance-backfill-title"}
    >
      {!embedded && (
        <div className="insurance-block-head">
          <h2 className="insurance-block-title" id="insurance-backfill-title">
            Bestand übernehmen
          </h2>
        </div>
      )}

      <div className="card insurance-intake">
        <div role="region" aria-label="Vorschau">
          <ul className="insurance-import-list">
            {preview.items.map((item) => (
              <li key={item.contract_id} className="insurance-import-entry">
                <div>
                  <strong>{item.contract_name}</strong>
                  {item.provider_label && (
                    <div className="insurance-policy-label">{item.provider_label}</div>
                  )}
                </div>
                <div className="insurance-amount">
                  <span className="insurance-amount-value">
                    {formatMinorUnitsAsEuro(item.amount_minor)}
                  </span>
                  <span className="insurance-amount-origin">{frequencyLabel(item.frequency)}</span>
                </div>
                <div>
                  {item.suggested_line_key === "unknown" ? (
                    <span className="insurance-task-hint">Sparte offen</span>
                  ) : (
                    <span className="insurance-line-name">{item.suggested_line_label}</span>
                  )}
                  <details className="insurance-import-source">
                    <summary>Grund</summary>
                    <p className="insurance-import-reason">{item.reason}</p>
                  </details>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <p className="insurance-import-reason">
          Beiträge bleiben am Vertrag. Termine gelten bis zur Bestätigung als angenommen.
        </p>

        {canEdit && (
          <button type="button" className="btn-primary" disabled={busy} onClick={onRunBackfill}>
            {busy
              ? "Wird übernommen …"
              : preview.items.length === 1
                ? "1 Vertrag übernehmen"
                : preview.items.length + " Verträge übernehmen"}
          </button>
        )}

        {error && (
          <p className="insurance-error" role="alert">
            {error}
          </p>
        )}

        <details className="insurance-intake-stock">
          <summary>
            {ready} von {total} Policen einsatzbereit
          </summary>
          <div
            className="insurance-intake-bar"
            role="img"
            aria-label={`${ready} von ${total} Policen einsatzbereit`}
          >
            <span className="insurance-intake-bar-done" style={{ width: `${readyShare}%` }} />
          </div>
          <div className="insurance-intake-steps">
            <Step
              label={`${preview.items.length} ${
                preview.items.length === 1 ? "Vertrag" : "Verträge"
              } noch ohne Police`}
              open
            />
            {preview.already_linked_count > 0 && (
              <Step
                label={`${preview.already_linked_count} ${
                  preview.already_linked_count === 1 ? "Vertrag hat" : "Verträge haben"
                } bereits eine Police`}
                open={false}
              />
            )}
            {summary && (
              <>
                <Step
                  label={`${summary.unknown_line_count} ohne Sparte`}
                  open={summary.unknown_line_count > 0}
                />
                <Step
                  label={`${summary.missing_main_due_count} ohne Hauptfälligkeit`}
                  open={summary.missing_main_due_count > 0}
                />
                <Step
                  label={`${summary.unconfirmed_main_due_count} Hauptfälligkeit nur angenommen`}
                  open={summary.unconfirmed_main_due_count > 0}
                />
              </>
            )}
          </div>
        </details>
      </div>
    </section>
  );
}
