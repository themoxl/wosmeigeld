import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import type { OpenPayment, OpenPaymentMatch } from "../../lib/openPaymentsApi";
import { OpenPaymentMatchLine } from "./OpenPaymentMatchLine";
import { KIND_LABELS, countText, doneText, dueText, warningView } from "./openPaymentText";

export interface OpenPaymentsTableProps {
  /** Eindeutig je Abschnitt, für die Verknüpfung von Überschrift und Tabelle. */
  sectionId: string;
  title: string;
  hint?: string;
  payments: OpenPayment[];
  canEdit: boolean;
  selectedId: string | null;
  /** Die eine Zeile, die per Tab erreichbar ist (rovierender Tabindex). */
  focusId: string | null;
  busyIds: ReadonlySet<string>;
  formatDate: (value: string) => string;
  registerRow: (paymentId: string, node: HTMLTableRowElement | null) => void;
  onOpen: (paymentId: string) => void;
  onMove: (paymentId: string, step: 1 | -1) => void;
  onToggleReview: (payment: OpenPayment) => void;
  onConfirmMatch: (payment: OpenPayment, match: OpenPaymentMatch) => void;
  onRejectMatch: (payment: OpenPayment, match: OpenPaymentMatch) => void;
}

function sum(payments: OpenPayment[]): number {
  return payments.reduce((total, payment) => total + (payment.amount_minor ?? 0), 0);
}

/**
 * Ein Abschnitt der Prüfliste (z. B. "Überfällig"): eine Zeile je Zahlung
 * mit Haken "geprüft", Empfänger, Betrag und Frist. Ein Klick öffnet die
 * Zahlung samt Dokument in der Seitenleiste. Bewusst ohne "Alle bestätigen":
 * geprüft wird Zeile für Zeile.
 */
export function OpenPaymentsTable({
  sectionId,
  title,
  hint,
  payments,
  canEdit,
  selectedId,
  focusId,
  busyIds,
  formatDate,
  registerRow,
  onOpen,
  onMove,
  onToggleReview,
  onConfirmMatch,
  onRejectMatch,
}: OpenPaymentsTableProps) {
  const headingId = `${sectionId}-heading`;
  const total = sum(payments);
  const withoutAmount = payments.filter((payment) => payment.amount_minor === null).length;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTableRowElement>, payment: OpenPayment) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      onMove(payment.id, event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      onOpen(payment.id);
    } else if (event.key === " " && canEdit) {
      event.preventDefault();
      onToggleReview(payment);
    }
  };

  return (
    <section className="open-payments-section" aria-labelledby={headingId}>
      <header className="open-payments-section__header">
        <h3 id={headingId}>
          {title} <span className="open-payments-section__count">{payments.length}</span>
        </h3>
        <span className="open-payments-section__sum">
          {formatMinorUnitsAsEuro(total)}
          {withoutAmount > 0 ? ` · ${countText(withoutAmount, "ohne Betrag", "ohne Betrag")}` : ""}
        </span>
      </header>
      {hint && <p className="open-payments-section__hint">{hint}</p>}
      <div className="open-payments-scroll">
        <table className="open-payments-table" aria-labelledby={headingId}>
          <thead>
            <tr>
              <th scope="col" className="is-check" aria-label="Geprüft">
                ✓
              </th>
              <th scope="col">Zahlung</th>
              <th scope="col" className="is-money">
                Betrag
              </th>
              <th scope="col" className="is-due">
                Frist
              </th>
            </tr>
          </thead>
          <tbody>
            {payments.map((payment) => {
              const reviewed = Boolean(payment.reviewed_at);
              const busy = busyIds.has(payment.id);
              const due = dueText(payment);
              const name = payment.creditor_name ?? payment.title;
              return (
                <tr
                  key={payment.id}
                  ref={(node) => registerRow(payment.id, node)}
                  tabIndex={payment.id === focusId ? 0 : -1}
                  aria-selected={payment.id === selectedId}
                  className={[
                    "open-payments-row",
                    payment.id === selectedId ? "is-selected" : "",
                    reviewed ? "is-reviewed" : "",
                    `is-${payment.due_state}`,
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  onClick={() => onOpen(payment.id)}
                  onKeyDown={(event) => handleKeyDown(event, payment)}
                >
                  <td className="is-check">
                    <input
                      type="checkbox"
                      checked={reviewed}
                      disabled={!canEdit || busy}
                      aria-label={`${name} geprüft`}
                      onClick={(event) => event.stopPropagation()}
                      onChange={() => onToggleReview(payment)}
                    />
                  </td>
                  <td className="open-payments-cell">
                    <strong>{name}</strong>
                    {payment.creditor_name && payment.title !== payment.creditor_name && (
                      <span className="open-payments-cell__title">{payment.title}</span>
                    )}
                    <ul className="open-payments-chips" aria-label="Merkmale">
                      <li className={`open-payments-chip open-payments-chip--${payment.kind}`}>
                        {KIND_LABELS[payment.kind]}
                      </li>
                      {payment.is_reminder && (
                        <li className="open-payments-chip open-payments-chip--reminder">Mahnung</li>
                      )}
                      <li className="open-payments-chip">
                        {payment.source === "paperless" ? "Paperless" : "von Hand"}
                      </li>
                      {payment.warnings.map((code) => {
                        const warning = warningView(code);
                        return (
                          <li
                            key={code}
                            className={`open-payments-chip open-payments-chip--${warning.tone}`}
                            title={warning.text === code ? undefined : code}
                          >
                            {warning.text}
                          </li>
                        );
                      })}
                    </ul>
                    {payment.review_note && (
                      <em className="open-payments-cell__note" title={payment.review_note}>
                        „{payment.review_note}“
                      </em>
                    )}
                    <OpenPaymentMatchLine
                      payment={payment}
                      canEdit={canEdit}
                      busy={busy}
                      formatDate={formatDate}
                      onConfirm={(match) => onConfirmMatch(payment, match)}
                      onReject={(match) => onRejectMatch(payment, match)}
                    />
                  </td>
                  <td className="is-money">
                    {payment.amount_minor === null ? (
                      <span className="open-payments-unknown">Betrag offen</span>
                    ) : (
                      formatMinorUnitsAsEuro(payment.amount_minor, payment.currency)
                    )}
                    {payment.fee_minor ? (
                      <span className="open-payments-fee">
                        davon {formatMinorUnitsAsEuro(payment.fee_minor, payment.currency)} Gebühr
                      </span>
                    ) : null}
                  </td>
                  <td className="is-due">
                    {payment.status === "open" ? (
                      <>
                        {payment.due_date && <span>{formatDate(payment.due_date)}</span>}
                        {due && <span className="open-payments-due">{due}</span>}
                      </>
                    ) : (
                      <>
                        <span>{doneText(payment, formatDate)}</span>
                        {payment.dismissed_reason && (
                          <span className="open-payments-due">{payment.dismissed_reason}</span>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
