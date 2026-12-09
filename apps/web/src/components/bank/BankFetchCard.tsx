import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import { useFormatDate } from "../../hooks/useProfile";
import { listAccounts } from "../../lib/api";
import type { BankAccountLink, BankConnection } from "../../lib/types";
import { BankRunProgress } from "./BankRunProgress";
import { errorText, runFailed, runStatusText } from "./bankText";
import { useBankOverview, useRequestBankFetch } from "./useBankConnections";
import "./bank.css";

// Als Objekt statt "/einstellungen?tab=bank": der i18n-Extraktor hielte den
// String sonst wegen "einstellungen" fuer einen Oberflaechentext.
const SETTINGS_PATH = { pathname: "/einstellungen", search: "?tab=bank" };

interface BankFetchCardProps {
  /** Waehlt einen abgerufenen Importlauf im Importzentrum zur Pruefung aus. */
  onReview: (importRunId: string) => void;
}

/**
 * Bankabruf im Importzentrum: je Verbindung der letzte Stand, die Konten, die
 * ein Abruf holt, und der Knopf dazu. Bewusst Beiwerk - kann der Server kein
 * FinTS oder scheitert die Abfrage, erscheint gar nichts und der Datei-Import
 * bleibt unberuehrt.
 */
export function BankFetchCard({ onReview }: BankFetchCardProps) {
  const { accessToken } = useAuth();
  const { selectedHousehold, selectedHouseholdId } = useHousehold();
  const role = selectedHousehold?.role;
  const canWrite = role === "owner" || role === "editor";
  const overview = useBankOverview({ quiet: true }).data;
  const hasConnections = Boolean(overview?.available && overview.connections.length);

  // Derselbe Schluessel wie im Importzentrum und in den Einstellungen: die
  // Kontonamen kommen aus dem Cache, nicht aus einer zweiten Abfrage.
  const accountsQuery = useQuery({
    queryKey: ["accounts", selectedHouseholdId],
    queryFn: () => listAccounts(accessToken as string, selectedHouseholdId as string),
    enabled: Boolean(accessToken && selectedHouseholdId && hasConnections),
  });
  const accountNames = new Map<string, string>();
  for (const account of Array.isArray(accountsQuery.data) ? accountsQuery.data : []) {
    accountNames.set(account.id, account.name);
  }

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
            accountNames={accountNames}
            onReview={onReview}
          />
        ))}
      </ul>
    </section>
  );
}

/** Zugeordnet und mit Haken: genau diese Konten holt ein Abruf. */
function fetchableAccounts(connection: BankConnection): BankAccountLink[] {
  return connection.accounts.filter((link) => link.account_id && link.fetch_enabled);
}

/** Das Konto der App, in dem die Umsaetze landen; sonst die Bezeichnung der Bank. */
function accountTitle(link: BankAccountLink, accountNames: Map<string, string>): string {
  return (link.account_id && accountNames.get(link.account_id)) || link.label?.trim() || "Konto";
}

function fetchButtonLabel(total: number, chosen: number): string {
  if (total <= 1) return "Jetzt abrufen";
  if (chosen === 0) return "Kein Konto gewählt";
  if (chosen === total) return `Alle ${total} Konten abrufen`;
  return `${chosen} von ${total} Konten abrufen`;
}

function BankFetchRow({
  connection,
  canWrite,
  accountNames,
  onReview,
}: {
  connection: BankConnection;
  canWrite: boolean;
  accountNames: Map<string, string>;
  onReview: (importRunId: string) => void;
}) {
  const request = useRequestBankFetch(connection.id);
  const { formatDateTime } = useFormatDate();
  // Abgewaehlt statt gewaehlt: ein Konto, das spaeter dazukommt, ist ohne
  // Zutun dabei - wie beim geplanten Abruf.
  const [deselected, setDeselected] = useState<ReadonlySet<string>>(new Set());
  const run = connection.latest_run;
  const active = run?.is_active ?? false;
  const ready = connection.setup_step === "ready";
  // Je Konto der noch offene Abruf-Import - nicht der letzte Abruf: nach
  // einem Abruf einzelner Konten bleibt so erreichbar, was bei den anderen
  // noch zur Pruefung liegt. Waehrend eines Abrufs nicht: der ersetzt ihn.
  const openImports = active ? [] : connection.accounts.filter((link) => link.open_import_run_id);
  // Ein Abruf einzelner Konten sagt "keine neuen Buchungen" nur fuer diese.
  // Nur nach einem gelungenen Abruf: ein gescheiterter hat nichts abgerufen.
  const partial =
    run?.kind === "fetch" && run.status === "completed" && run.account_link_ids?.length
      ? connection.accounts.filter((link) => run.account_link_ids?.includes(link.id))
      : [];

  const fetchable = fetchableAccounts(connection);
  const selectable = canWrite && fetchable.length > 1;
  const chosen = selectable ? fetchable.filter((link) => !deselected.has(link.id)) : fetchable;
  const busy = active || request.isPending;

  const toggle = (linkId: string, checked: boolean) => {
    setDeselected((current) => {
      const next = new Set(current);
      if (checked) next.delete(linkId);
      else next.add(linkId);
      return next;
    });
  };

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
          {/* Ohne Zeitpunkt sieht ein Abruf, der nach drei Sekunden dasselbe
              meldet wie der davor, aus, als sei nichts passiert. */}
          {!active && run?.kind === "fetch" && run.finished_at && (
            <span className="import-muted">Letzter Abruf: {formatDateTime(run.finished_at)}</span>
          )}
          {partial.length > 0 && (
            <span className="import-muted">
              Abgerufen wurde nur:{" "}
              {partial.map((link) => accountTitle(link, accountNames)).join(", ")}
            </span>
          )}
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
          {openImports.map((link) => (
            <button
              key={link.id}
              type="button"
              className="btn-secondary"
              onClick={() => onReview(link.open_import_run_id as string)}
            >
              {openImports.length === 1
                ? "Zur Prüfung"
                : `Prüfen: ${accountTitle(link, accountNames)}`}
            </button>
          ))}
          {ready && canWrite && (
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || chosen.length === 0}
              // Alle gewaehlt: ohne Liste schicken - "alle" heisst dann, was
              // beim Start des Abrufs eingerichtet ist.
              onClick={() =>
                request.mutate(
                  chosen.length === fetchable.length ? null : chosen.map((link) => link.id),
                )
              }
            >
              {fetchButtonLabel(fetchable.length, chosen.length)}
            </button>
          )}
        </div>
      </div>
      {ready && fetchable.length > 0 && (
        <FetchAccounts
          connection={connection}
          fetchable={fetchable}
          selectable={selectable}
          disabled={busy}
          deselected={deselected}
          accountNames={accountNames}
          onToggle={toggle}
        />
      )}
      {active && run && <BankRunProgress run={run} />}
      {request.isError && (
        <p role="alert" className="status-error">
          {errorText(request.error, "Der Abruf konnte nicht gestartet werden.")}
        </p>
      )}
    </li>
  );
}

/**
 * Was ein Abruf dieser Verbindung holt. Ohne diese Liste weiss niemand, ob
 * "abrufen" alle Konten meint - und mit den Haken laesst sich ein Abruf auf
 * einzelne Konten beschraenken, ohne die Einrichtung anzufassen.
 */
function FetchAccounts({
  connection,
  fetchable,
  selectable,
  disabled,
  deselected,
  accountNames,
  onToggle,
}: {
  connection: BankConnection;
  fetchable: BankAccountLink[];
  selectable: boolean;
  disabled: boolean;
  deselected: ReadonlySet<string>;
  accountNames: Map<string, string>;
  onToggle: (linkId: string, checked: boolean) => void;
}) {
  const { formatDate, formatDateTime } = useFormatDate();
  const others = connection.accounts.length - fetchable.length;
  const total = fetchable.length;

  const rows = fetchable.map((link) => {
    const bankLabel = link.label?.trim() || "";
    const name = accountTitle(link, accountNames);
    const origin = [bankLabel !== name ? bankLabel : "", link.iban_masked ?? ""]
      .filter(Boolean)
      .join(" · ");
    const text = (
      <span className="bank-fetch-account__text">
        <span className="bank-fetch-account__name">{name}</span>
        {origin && <span className="import-muted">{origin}</span>}
        <span className="import-muted">
          {link.fetched_until
            ? `abgerufen bis ${formatDate(link.fetched_until)}`
            : "noch nicht abgerufen"}
        </span>
        {/* finanzblick aktualisiert das Konto selbst - neuer als dessen Stand
            kann kein Abruf sein. Haengt finanzblick hinterher, ist der Stand
            als Warnung markiert (den Grund nennt der Abruf oben), sonst sucht
            man den Fehler beim Abruf. */}
        {link.source_updated_at && (
          <span className={link.source_warning?.trim() ? "bank-warning" : "import-muted"}>
            Stand bei finanzblick: {formatDateTime(link.source_updated_at)}
            {link.source_warning?.trim() ? " – veraltet" : ""}
          </span>
        )}
      </span>
    );
    return (
      <li key={link.id}>
        {selectable ? (
          <label className="bank-fetch-account">
            <input
              type="checkbox"
              checked={!deselected.has(link.id)}
              onChange={(event) => onToggle(link.id, event.target.checked)}
            />
            {text}
          </label>
        ) : (
          <div className="bank-fetch-account">{text}</div>
        )}
      </li>
    );
  });

  const hint = (
    <p className="import-muted">
      {connection.schedule_enabled &&
        (total === 1
          ? `Täglich um ${connection.schedule_time} Uhr wird dieses Konto automatisch abgerufen. `
          : `Täglich um ${connection.schedule_time} Uhr werden automatisch alle ${total} Konten abgerufen. `)}
      {others > 0 && (
        <>
          {others === 1
            ? "1 weiteres Konto dieser Verbindung wird nicht abgerufen"
            : `${others} weitere Konten dieser Verbindung werden nicht abgerufen`}{" "}
          – <Link to={SETTINGS_PATH}>Zuordnung ändern</Link>.
        </>
      )}
    </p>
  );
  const showHint = connection.schedule_enabled || others > 0;

  if (selectable) {
    return (
      <div className="bank-fetch-accounts">
        <fieldset className="bank-fetch-accounts__group" disabled={disabled}>
          <legend className="bank-fetch-accounts__title">Konten für diesen Abruf</legend>
          <ul className="bank-fetch-accounts__list">{rows}</ul>
        </fieldset>
        {showHint && hint}
      </div>
    );
  }
  return (
    <div className="bank-fetch-accounts">
      <div className="bank-fetch-accounts__group">
        <span className="bank-fetch-accounts__title" id={`bank-fetch-accounts-${connection.id}`}>
          Wird abgerufen
        </span>
        <ul
          className="bank-fetch-accounts__list"
          aria-labelledby={`bank-fetch-accounts-${connection.id}`}
        >
          {rows}
        </ul>
      </div>
      {showHint && hint}
    </div>
  );
}
