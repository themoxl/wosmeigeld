import { useState } from "react";
import type {
  ReimbursementAllocation,
  ReimbursementTransactionCandidate,
} from "../../lib/reimbursementsApi";
import { formatMinorUnitsAsEuro, parseAmountToMinorUnits } from "../../lib/money";
import { DetailPanel } from "../DetailPanel";

/** Nur das, was der Bankabgleich vom Vorgang wirklich braucht. Bewusst nicht
 *  der volle Vorgangstyp aus der Seite - sonst zoege die Komponente die Seite
 *  hinter sich her, die sie selbst einbindet. */
export interface BankReconciliationCase {
  id: string;
  person_name: string;
  provider_name: string;
  invoice_date: string;
  expected_minor: number;
  reimbursed_minor: number;
  outstanding_minor: number;
  unverified_reimbursed_minor?: number;
}

export interface BankReconciliationPanelProps {
  cases: BankReconciliationCase[];
  selectedCaseId: string | null;
  selectedCase?: BankReconciliationCase | null;
  onSelectCase: (caseId: string | null) => void;
  candidates: ReimbursementTransactionCandidate[];
  allocations: ReimbursementAllocation[];
  loadingDetail?: boolean;
  busy?: boolean;
  error?: string | null;
  onAllocate: (caseId: string, transactionId: string, amountMinor: number) => void;
  onRemoveAllocation: (caseId: string, allocationId: string) => void;
}

/**
 * Die Stelle, an der aus einer erwarteten Erstattung eine eingegangene wird.
 *
 * Bis hierher endete der Weg an der Erwartung: der Vorgang wusste, dass Geld
 * kommen soll, aber nichts verband ihn mit der Zahlung, die tatsaechlich auf
 * dem Konto landete. Die API konnte den Abgleich vollstaendig - nur rief ihn
 * niemand auf.
 *
 * Zwei Regeln bestimmen den Aufbau: eine Buchung kann mehrere Vorgaenge decken
 * (Sammelueberweisung), und eine Zuordnung muss zuruecknehmbar sein. Beides
 * waere mit einem simplen "passt/passt nicht" nicht abbildbar.
 */
export function BankReconciliationPanel({
  cases,
  selectedCaseId,
  selectedCase = null,
  onSelectCase,
  candidates,
  allocations,
  loadingDetail = false,
  busy = false,
  error = null,
  onAllocate,
  onRemoveAllocation,
}: BankReconciliationPanelProps) {
  const selected = cases.find((item) => item.id === selectedCaseId) ?? selectedCase;

  if (cases.length === 0 && !selected) {
    return (
      <section className="card" aria-labelledby="bank-reconcile-heading">
        <h2 className="card-heading" id="bank-reconcile-heading">
          Bankabgleich
        </h2>
        <p className="food-fill-note">
          Kein Vorgang wartet auf eine Zahlung. Sobald eine Erstattung erwartet wird, erscheint sie
          hier zusammen mit den passenden Kontobewegungen.
        </p>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="bank-reconcile-heading">
      <div className="page-header">
        <div>
          <h2 className="card-heading" id="bank-reconcile-heading">
            Bankabgleich
          </h2>
          <p className="card-body">Offene und teilweise eingegangene Erstattungen.</p>
        </div>
        <div className="explorer-total">
          <span className="explorer-total__value">
            {formatMinorUnitsAsEuro(cases.reduce((sum, item) => sum + item.outstanding_minor, 0))}
          </span>
          <span className="explorer-total__label">offen · {cases.length} Vorgänge</span>
        </div>
      </div>

      <ul className="reimbursement-bank-list" aria-label="Offene Erstattungen">
        {cases.map((item) => {
          const isSelected = item.id === selectedCaseId;
          return (
            <li key={item.id} className="reimbursement-bank-entry">
              <div className="reimbursement-bank-entry__heading">
                <strong>{item.provider_name}</strong>
                <span>
                  {item.person_name} · Rechnung vom {item.invoice_date}
                </span>
              </div>
              <dl className="reimbursement-bank-entry__amounts">
                <div>
                  <dt>Erwartet</dt>
                  <dd>{formatMinorUnitsAsEuro(item.expected_minor)}</dd>
                </div>
                <div>
                  <dt>Erhalten</dt>
                  <dd>{formatMinorUnitsAsEuro(item.reimbursed_minor)}</dd>
                </div>
                <div>
                  <dt>Offen</dt>
                  <dd>{formatMinorUnitsAsEuro(item.outstanding_minor)}</dd>
                </div>
              </dl>
              {Boolean(item.unverified_reimbursed_minor) && (
                <p className="reimbursement-bank-entry__evidence">
                  Altwert {formatMinorUnitsAsEuro(item.unverified_reimbursed_minor ?? 0)} ohne
                  Banknachweis.
                </p>
              )}
              <button
                type="button"
                className="btn-secondary"
                aria-expanded={isSelected}
                onClick={() => onSelectCase(isSelected ? null : item.id)}
              >
                {isSelected ? "Zuordnung schließen" : "Zahlungen zuordnen"}
              </button>
            </li>
          );
        })}
      </ul>

      {selected && (
        <DetailPanel
          key={selected.id}
          title={selected.provider_name}
          subtitle={`Zahlungen zuordnen · ${selected.person_name}`}
          size="wide"
          className="reimbursement-bank-panel"
          onClose={() => onSelectCase(null)}
        >
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <CaseReconciler
            item={selected}
            candidates={candidates}
            allocations={allocations}
            loading={loadingDetail}
            busy={busy}
            onAllocate={onAllocate}
            onRemoveAllocation={onRemoveAllocation}
          />
        </DetailPanel>
      )}
    </section>
  );
}

interface CaseReconcilerProps {
  item: BankReconciliationCase;
  candidates: ReimbursementTransactionCandidate[];
  allocations: ReimbursementAllocation[];
  loading: boolean;
  busy: boolean;
  onAllocate: (caseId: string, transactionId: string, amountMinor: number) => void;
  onRemoveAllocation: (caseId: string, allocationId: string) => void;
}

function CaseReconciler({
  item,
  candidates,
  allocations,
  loading,
  busy,
  onAllocate,
  onRemoveAllocation,
}: CaseReconcilerProps) {
  return (
    <div className="reimbursement-bank-detail">
      <h3 className="card-heading">Offen: {formatMinorUnitsAsEuro(item.outstanding_minor)}</h3>

      {allocations.length > 0 && (
        <>
          <p className="card-body">Bereits zugeordnet</p>
          <ul className="reimbursement-bank-list" aria-label="Bereits zugeordnet">
            {allocations.map((allocation) => (
              <li key={allocation.id} className="reimbursement-bank-entry">
                <div className="reimbursement-bank-entry__heading">
                  <strong>{allocation.payee_label || "—"}</strong>
                  <span>{allocation.booked_date}</span>
                </div>
                <dl className="reimbursement-bank-entry__amounts">
                  <div>
                    <dt>Buchung gesamt</dt>
                    <dd>{formatMinorUnitsAsEuro(Math.abs(allocation.transaction_amount_minor))}</dd>
                  </div>
                  <div>
                    <dt>Diesem Vorgang</dt>
                    <dd>{formatMinorUnitsAsEuro(allocation.amount_minor)}</dd>
                  </div>
                </dl>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => onRemoveAllocation(item.id, allocation.id)}
                >
                  Zuordnung entfernen
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      <p className="card-body">Passende Kontobewegungen</p>

      {loading ? (
        <p className="food-fill-note">Kontobewegungen werden gesucht …</p>
      ) : candidates.length === 0 ? (
        <p className="food-fill-note">
          Keine passende Eingangsbuchung. Nach dem nächsten Kontoimport erneut prüfen.
        </p>
      ) : (
        <ul className="reimbursement-bank-list" aria-label="Passende Kontobewegungen">
          {candidates.map((candidate) => (
            <CandidateEntry
              key={candidate.transaction_id}
              caseId={item.id}
              outstandingMinor={item.outstanding_minor}
              candidate={candidate}
              busy={busy}
              onAllocate={onAllocate}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

interface CandidateEntryProps {
  caseId: string;
  outstandingMinor: number;
  candidate: ReimbursementTransactionCandidate;
  busy: boolean;
  onAllocate: (caseId: string, transactionId: string, amountMinor: number) => void;
}

function CandidateEntry({
  caseId,
  outstandingMinor,
  candidate,
  busy,
  onAllocate,
}: CandidateEntryProps) {
  // Vorbelegt mit dem, was beide Seiten hergeben: mehr als offen ist waere
  // eine Ueberzahlung, mehr als frei ist weist die Datenbank ohnehin ab. Der
  // haeufige Fall ist damit ein Klick, der seltene eine Korrektur.
  const suggestedMinor = Math.min(candidate.remaining_minor, outstandingMinor);
  const [amountInput, setAmountInput] = useState(() => minorToInput(suggestedMinor));
  const [lastSuggested, setLastSuggested] = useState(suggestedMinor);

  // Beim Rendern nachziehen statt im Effect: aendert sich der freie Rest,
  // weil anderswo zugeordnet wurde, muss der Vorschlag mitgehen - sonst
  // stuende im Feld ein Betrag, den die Buchung nicht mehr hergibt. Ein
  // Effect wuerde hier eine zusaetzliche Renderrunde ausloesen.
  if (lastSuggested !== suggestedMinor) {
    setLastSuggested(suggestedMinor);
    setAmountInput(minorToInput(suggestedMinor));
  }

  const parsed = parseAmountToMinorUnits(amountInput);
  const invalid = parsed === null || parsed <= 0 || parsed > candidate.remaining_minor;

  return (
    <li className="reimbursement-bank-entry">
      <div className="reimbursement-bank-entry__heading">
        <strong>{candidate.payee_label || candidate.note || "—"}</strong>
        <span>{candidate.booked_date}</span>
      </div>
      <dl className="reimbursement-bank-entry__amounts">
        <div>
          <dt>Noch frei</dt>
          <dd>{formatMinorUnitsAsEuro(candidate.remaining_minor)}</dd>
        </div>
      </dl>
      <div className="reimbursement-bank-entry__evidence">
        {candidate.evidence.length > 0 ? (
          <ul className="food-proposal__reasons">
            {candidate.evidence.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        ) : (
          <span className="txn-muted">Betrag und Zeitraum passen ungefähr</span>
        )}
      </div>
      <div>
        <div className="reimbursement-bank-entry__actions">
          <label className="form-field">
            <span className="form-label">Betrag</span>
            <input
              className="form-input"
              aria-label={`Betrag für ${candidate.payee_label ?? "Buchung"}`}
              inputMode="decimal"
              value={amountInput}
              disabled={busy}
              onChange={(event) => setAmountInput(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn-primary"
            disabled={busy || invalid}
            onClick={() => onAllocate(caseId, candidate.transaction_id, parsed as number)}
          >
            Zuordnen
          </button>
        </div>
        {invalid && (
          <p className="form-error">
            Betrag muss über 0 liegen und darf die freien{" "}
            {formatMinorUnitsAsEuro(candidate.remaining_minor)} nicht überschreiten.
          </p>
        )}
      </div>
    </li>
  );
}

function minorToInput(minor: number): string {
  return (minor / 100).toFixed(2).replace(".", ",");
}
