import type { BankFetchRun } from "../../lib/types";
import { runStatusText } from "./bankText";
import "./bank.css";

/**
 * Laufender Durchlauf. Wartet er auf die Freigabe in der Banking-App, wird
 * das gross angezeigt - sonst laeuft die Frist der Bank ab, waehrend der
 * Hinweis als graue Zeile untergeht.
 */
export function BankRunProgress({ run }: { run: BankFetchRun }) {
  if (run.status === "awaiting_tan") {
    return (
      <div className="bank-approval" role="status">
        <strong>Bitte in der Banking-App freigeben</strong>
        {run.tan_challenge?.trim() && (
          <p className="bank-approval__challenge">{run.tan_challenge}</p>
        )}
        <p className="bank-muted">Sobald die Freigabe da ist, geht es hier von selbst weiter.</p>
      </div>
    );
  }
  return (
    <p className="bank-progress" role="status">
      <span className="bank-spinner" aria-hidden="true" />
      {runStatusText(run)}
    </p>
  );
}
