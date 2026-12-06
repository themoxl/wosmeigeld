import { Link } from "react-router-dom";
import { useHousehold } from "../../household/HouseholdProvider";
import type { BankConnection } from "../../lib/types";
import { BankRunProgress } from "./BankRunProgress";
import { errorText, runFailed, runImportsToReview, runStatusText } from "./bankText";
import { useBankOverview, useRequestBankRun } from "./useBankConnections";
import "./bank.css";

// Als Objekt statt "/einstellungen?tab=bank": der i18n-Extraktor hielte den
// String sonst wegen "einstellungen" fuer einen Oberflaechentext.
const SETTINGS_PATH = { pathname: "/einstellungen", search: "?tab=bank" };

interface BankFetchCardProps {
  /** Waehlt einen abgerufenen Importlauf im Importzentrum zur Pruefung aus. */
  onReview: (importRunId: string) => void;
}

/**
 * Bankabruf im Importzentrum: je Verbindung der letzte Stand und "Jetzt
 * abrufen". Bewusst Beiwerk - kann der Server kein FinTS oder scheitert die
 * Abfrage, erscheint gar nichts und der Datei-Import bleibt unberuehrt.
 */
export function BankFetchCard({ onReview }: BankFetchCardProps) {
  const { selectedHousehold } = useHousehold();
  const role = selectedHousehold?.role;
  const canWrite = role === "owner" || role === "editor";
  const overview = useBankOverview({ quiet: true }).data;

  if (!overview?.available) return null;

  if (overview.connections.length === 0) {
    return (
      <div className="bank-fetch-hint bank-scope">
        <p className="import-muted">
          Umsätze automatisch von der Bank holen: unter{" "}
          <Link to={SETTINGS_PATH}>Einstellungen › Bankverbindungen</Link> einrichten.
        </p>
      </div>
    );
  }

  return (
    <section className="card bank-fetch-card bank-scope" aria-labelledby="bank-fetch-title">
      <div className="import-section-heading">
        <h2 id="bank-fetch-title">Bankabruf</h2>
        <Link to={SETTINGS_PATH} className="import-muted">
          Bankverbindungen verwalten
        </Link>
      </div>
      <ul className="bank-fetch-list">
        {overview.connections.map((connection) => (
          <BankFetchRow
            key={connection.id}
            connection={connection}
            canWrite={canWrite}
            onReview={onReview}
          />
        ))}
      </ul>
    </section>
  );
}

function BankFetchRow({
  connection,
  canWrite,
  onReview,
}: {
  connection: BankConnection;
  canWrite: boolean;
  onReview: (importRunId: string) => void;
}) {
  const request = useRequestBankRun(connection.id);
  const run = connection.latest_run;
  const active = run?.is_active ?? false;
  const ready = connection.setup_step === "ready";
  const toReview = runImportsToReview(run);

  return (
    <li className="bank-fetch-row">
      <div className="bank-fetch-row__main">
        <div className="bank-fetch-row__text">
          <strong>{connection.label}</strong>
          {!active &&
            (run ? (
              <span className={runFailed(run) ? "status-error" : "import-muted"}>
                {runStatusText(run)}
              </span>
            ) : (
              <span className="import-muted">Noch kein Abruf</span>
            ))}
          {/* Fehler und Warnungen je Konto, z. B. "finanzblick hat das Konto
              seit Tagen nicht aktualisiert" - sonst sieht ein leerer Abruf
              aus wie "keine neuen Umsaetze". */}
          {!active &&
            (run?.accounts ?? [])
              .filter((account) => account.error || account.warning?.trim())
              .map((account, index) => (
                <span
                  key={account.bank_account_id ?? index}
                  className={account.error ? "status-error" : "bank-warning"}
                >
                  {account.label?.trim() || "Konto"}: {account.error || account.warning}
                </span>
              ))}
          {!ready && !active && (
            <span className="import-muted">
              Einrichtung noch nicht fertig – <Link to={SETTINGS_PATH}>fortsetzen</Link>
            </span>
          )}
        </div>
        <div className="bank-actions">
          {toReview.map((account) => (
            <button
              key={account.import_run_id}
              type="button"
              className="btn-secondary"
              onClick={() => onReview(account.import_run_id as string)}
            >
              {toReview.length === 1
                ? "Zur Prüfung"
                : `Prüfen: ${account.label?.trim() || "Konto"}`}
            </button>
          ))}
          {ready && canWrite && (
            <button
              type="button"
              className="btn-secondary"
              disabled={active || request.isPending}
              onClick={() => request.mutate("fetch")}
            >
              Jetzt abrufen
            </button>
          )}
        </div>
      </div>
      {active && run && <BankRunProgress run={run} />}
      {request.isError && (
        <p role="alert" className="status-error">
          {errorText(request.error, "Der Abruf konnte nicht gestartet werden.")}
        </p>
      )}
    </li>
  );
}
