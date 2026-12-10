import { formatMinorUnitsAsEuro } from "../../lib/money";
import type { OpenPayment, OpenPaymentMatch } from "../../lib/openPaymentsApi";

interface OpenPaymentMatchLineProps {
  payment: OpenPayment;
  canEdit: boolean;
  busy: boolean;
  formatDate: (value: string) => string;
  onConfirm: (match: OpenPaymentMatch) => void;
  onReject: (match: OpenPaymentMatch) => void;
}

function bookingText(match: OpenPaymentMatch, formatDate: (value: string) => string): string {
  return [
    `${formatDate(match.booked_date)} ${formatMinorUnitsAsEuro(match.amount_minor, match.currency)}`,
    match.payee,
    match.account_name,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Die Buchung zu einer Zahlung: ein Vorschlag des Abgleichs, der einzeln
 * bestätigt oder verworfen wird - oder die bestätigte Buchung.
 */
export function OpenPaymentMatchLine({
  payment,
  canEdit,
  busy,
  formatDate,
  onConfirm,
  onReject,
}: OpenPaymentMatchLineProps) {
  const match = payment.match;
  if (!match) return null;

  if (match.status === "confirmed") {
    return (
      <p className="open-payments-booking">
        Bezahlt{payment.paid_on ? ` am ${formatDate(payment.paid_on)}` : ""} mit Buchung{" "}
        {bookingText(match, formatDate)}
      </p>
    );
  }
  if (payment.status !== "open") return null;

  return (
    <div className="open-payments-match" role="group" aria-label="Gefundene Zahlung">
      <p>
        <strong>Zahlung gefunden:</strong> {bookingText(match, formatDate)}
        {match.evidence ? ` (${match.evidence})` : ""}
      </p>
      {canEdit && (
        <div className="open-payments-match__actions">
          <button
            type="button"
            className="btn-primary btn-inline"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              onConfirm(match);
            }}
          >
            Bestätigen
          </button>
          <button
            type="button"
            className="btn-secondary btn-inline"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              onReject(match);
            }}
          >
            Nicht diese
          </button>
        </div>
      )}
    </div>
  );
}
