import { useId, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import { toIsoDateString } from "../../lib/dates";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import {
  listPaymentCandidates,
  type OpenPayment,
  type OpenPaymentPaidInput,
} from "../../lib/openPaymentsApi";
import { Modal } from "../Modal";
import { errorText } from "./openPaymentText";

const WITHOUT_BOOKING = "without-booking";

interface MarkPaidDialogProps {
  payment: OpenPayment;
  formatDate: (value: string) => string;
  onSubmit: (input: OpenPaymentPaidInput) => Promise<unknown>;
  onClose: () => void;
}

/**
 * "Als bezahlt markieren": die Buchung wählen, die es war (beste Treffer
 * zuerst), oder ohne Buchung mit Datum - etwa bar oder von einem Konto, das
 * die App nicht kennt. Vorgewählt ist nichts: entschieden wird bewusst.
 */
export function MarkPaidDialog({ payment, formatDate, onSubmit, onClose }: MarkPaidDialogProps) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const name = useId();
  const [choice, setChoice] = useState<string | null>(null);
  const [paidOn, setPaidOn] = useState(() => toIsoDateString(new Date()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const candidatesQuery = useQuery({
    queryKey: ["open-payment-candidates", selectedHouseholdId, payment.id],
    queryFn: () =>
      listPaymentCandidates(accessToken as string, selectedHouseholdId as string, payment.id),
    enabled: Boolean(accessToken && selectedHouseholdId),
  });
  const candidates = candidatesQuery.data ?? [];

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!choice || busy) return;
    if (choice === WITHOUT_BOOKING && !paidOn) {
      setError("Bitte das Datum der Zahlung angeben.");
      return;
    }
    setBusy(true);
    setError(null);
    onSubmit(choice === WITHOUT_BOOKING ? { paid_on: paidOn } : { transaction_id: choice })
      .then(() => onClose())
      .catch((failure: unknown) => {
        setError(errorText(failure, "Die Zahlung konnte nicht als bezahlt markiert werden."));
        setBusy(false);
      });
  };

  return (
    <Modal title="Als bezahlt markieren" size="wide" onClose={onClose}>
      <form className="open-payments-paid-form" onSubmit={submit} noValidate>
        <p className="card-body">
          {payment.creditor_name ?? payment.title}
          {payment.amount_minor !== null
            ? ` · ${formatMinorUnitsAsEuro(payment.amount_minor, payment.currency)}`
            : ""}
          . Welche Buchung war es?
        </p>
        <fieldset className="open-payments-candidates" disabled={busy}>
          <legend>Buchung wählen</legend>
          {candidatesQuery.isPending ? (
            <p className="card-body" role="status">
              Buchungen werden gesucht …
            </p>
          ) : candidatesQuery.isError ? (
            <p className="status-error" role="alert">
              {errorText(candidatesQuery.error, "Die Buchungen konnten nicht geladen werden.")}
            </p>
          ) : candidates.length === 0 ? (
            <p className="card-body">Keine passende Abbuchung gefunden.</p>
          ) : (
            candidates.map((candidate) => (
              <label key={candidate.transaction_id} className="open-payments-candidate">
                <input
                  type="radio"
                  name={name}
                  value={candidate.transaction_id}
                  checked={choice === candidate.transaction_id}
                  onChange={() => setChoice(candidate.transaction_id)}
                />
                <span className="open-payments-candidate__text">
                  <strong>
                    {formatDate(candidate.booked_date)} ·{" "}
                    {formatMinorUnitsAsEuro(candidate.amount_minor, candidate.currency)}
                  </strong>
                  <span>
                    {[candidate.payee, candidate.account_name].filter(Boolean).join(" · ") ||
                      "ohne Empfänger"}
                  </span>
                  {candidate.purpose && (
                    <span className="open-payments-candidate__purpose">{candidate.purpose}</span>
                  )}
                  <span className="open-payments-candidate__score">
                    {candidate.evidence} · Übereinstimmung {Math.round(candidate.score * 100)} %
                  </span>
                </span>
              </label>
            ))
          )}
          <label className="open-payments-candidate">
            <input
              type="radio"
              name={name}
              value={WITHOUT_BOOKING}
              checked={choice === WITHOUT_BOOKING}
              onChange={() => setChoice(WITHOUT_BOOKING)}
            />
            <span className="open-payments-candidate__text">
              <strong>Ohne Buchung</strong>
              <span>Bar bezahlt oder von einem Konto, das die App nicht kennt.</span>
            </span>
          </label>
          {choice === WITHOUT_BOOKING && (
            <div className="form-field open-payments-candidate__date">
              <label className="form-label" htmlFor={`${name}-date`}>
                Bezahlt am
              </label>
              <input
                id={`${name}-date`}
                className="form-input"
                type="date"
                value={paidOn}
                onChange={(event) => setPaidOn(event.target.value)}
              />
            </div>
          )}
        </fieldset>
        {error && (
          <p className="status-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Abbrechen
          </button>
          <button type="submit" className="btn-primary" disabled={!choice || busy}>
            {busy ? "Wird gespeichert …" : "Als bezahlt markieren"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
