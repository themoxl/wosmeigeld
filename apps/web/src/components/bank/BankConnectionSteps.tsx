import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useFormatDate } from "../../hooks/useProfile";
import type { Account, BankAccountLinkUpdateInput, BankConnection } from "../../lib/types";
import { errorText, runFailed, runStatusText, usesPassword } from "./bankText";
import {
  useCsvMappingProfiles,
  useRequestBankRun,
  useUpdateBankAccountLink,
  useUpdateBankConnection,
} from "./useBankConnections";
import "./bank.css";

// Die einzelnen Schritte einer Bankverbindung (setup_step vom Server). Jeder
// Schritt bringt seine Mutation selbst mit; die Antwort landet ueber
// useBankConnections sofort in der gemeinsamen Uebersicht.

interface StepProps {
  connection: BankConnection;
  isOwner: boolean;
}

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Einrichtung steht (kein Durchlauf aktiv): Meldung des letzten Laufs und neu starten. */
export function SetupStalled({ connection, isOwner }: StepProps) {
  const retry = useRequestBankRun(connection.id);
  const run = connection.latest_run;
  const failed = runFailed(run);
  return (
    <div className="bank-stack">
      {run ? (
        <p className={failed ? "status-error" : "bank-muted"} role={failed ? "alert" : undefined}>
          {runStatusText(run)}
        </p>
      ) : (
        <p className="bank-muted">Die Einrichtung hat noch nicht begonnen.</p>
      )}
      {isOwner ? (
        <div className="bank-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={retry.isPending}
            onClick={() => retry.mutate("setup")}
          >
            {retry.isPending ? "Wird gestartet…" : "Erneut versuchen"}
          </button>
        </div>
      ) : (
        <p className="bank-muted">Fortsetzen kann die Einrichtung nur der Owner.</p>
      )}
      {retry.isError && (
        <p role="alert" className="status-error">
          {errorText(retry.error, "Die Einrichtung konnte nicht gestartet werden.")}
        </p>
      )}
    </div>
  );
}

/**
 * TAN-Verfahren waehlen. Nur Verfahren mit Freigabe in der App (decoupled)
 * funktionieren ohne jemanden, der eine TAN eintippt - die anderen stehen
 * sichtbar, aber gesperrt da, damit klar ist, warum sie fehlen.
 */
export function TanChoice({ connection, isOwner }: StepProps) {
  const update = useUpdateBankConnection(connection.id);
  const usable = connection.tan_options.filter((option) => option.decoupled);
  const [selected, setSelected] = useState(
    () =>
      usable.find((option) => option.code === connection.tan_mechanism)?.code ??
      usable[0]?.code ??
      "",
  );

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selected) update.mutate({ tan_mechanism: selected });
  };

  return (
    <form className="bank-stack" onSubmit={submit}>
      <fieldset className="bank-choice" disabled={!isOwner || update.isPending}>
        <legend>TAN-Verfahren wählen</legend>
        <p className="bank-muted">
          Die Bank bietet mehrere Verfahren an. Unterstützt wird nur die Freigabe in der
          Banking-App.
        </p>
        {connection.tan_options.map((option) => (
          <label
            key={option.code}
            className={`bank-choice__option${option.decoupled ? "" : " bank-choice__option--disabled"}`}
          >
            <input
              type="radio"
              name={`bank-tan-${connection.id}`}
              value={option.code}
              checked={selected === option.code}
              disabled={!option.decoupled}
              onChange={() => setSelected(option.code)}
            />
            <span className="bank-choice__text">
              <span>{option.name}</span>
              <span className="bank-muted">
                {option.decoupled
                  ? "Freigabe in der App"
                  : "verlangt eine eingetippte TAN – nicht unterstützt"}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      {usable.length === 0 && (
        <p role="alert" className="status-error">
          Diese Bank bietet keine Freigabe in der App an – ein automatischer Abruf ist damit nicht
          möglich.
        </p>
      )}
      {isOwner ? (
        <div className="bank-actions">
          <button type="submit" className="btn-primary" disabled={!selected || update.isPending}>
            {update.isPending ? "Wird übernommen…" : "Übernehmen"}
          </button>
        </div>
      ) : (
        <p className="bank-muted">Das TAN-Verfahren wählt der Owner.</p>
      )}
      {update.isError && (
        <p role="alert" className="status-error">
          {errorText(update.error, "Das TAN-Verfahren konnte nicht gespeichert werden.")}
        </p>
      )}
    </form>
  );
}

/**
 * Geraet fuer die Freigabe waehlen. Den Schritt gibt es nur, wenn die Bank
 * Geraete genannt hat - eine leere Liste erledigt der Einrichtungslauf selbst.
 */
export function MediumChoice({ connection, isOwner }: StepProps) {
  const update = useUpdateBankConnection(connection.id);
  const media = connection.tan_media;
  const [selected, setSelected] = useState(
    () => media.find((medium) => medium === connection.tan_medium) ?? media[0] ?? "",
  );

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selected) update.mutate({ tan_medium: selected });
  };

  return (
    <form className="bank-stack" onSubmit={submit}>
      <fieldset className="bank-choice" disabled={!isOwner || update.isPending}>
        <legend>Gerät für die Freigabe wählen</legend>
        <p className="bank-muted">Auf welchem Gerät soll die Freigabe erscheinen?</p>
        {media.map((medium) => (
          <label key={medium} className="bank-choice__option">
            <input
              type="radio"
              name={`bank-medium-${connection.id}`}
              value={medium}
              checked={selected === medium}
              onChange={() => setSelected(medium)}
            />
            <span className="bank-choice__text">{medium}</span>
          </label>
        ))}
      </fieldset>
      {isOwner ? (
        <div className="bank-actions">
          <button type="submit" className="btn-primary" disabled={!selected || update.isPending}>
            {update.isPending ? "Wird übernommen…" : "Übernehmen"}
          </button>
        </div>
      ) : (
        <p className="bank-muted">Das Gerät wählt der Owner.</p>
      )}
      {update.isError && (
        <p role="alert" className="status-error">
          {errorText(update.error, "Das Gerät konnte nicht gespeichert werden.")}
        </p>
      )}
    </form>
  );
}

/**
 * Bank (bzw. finanzblick) hat die PIN/das Passwort abgelehnt oder den Zugang
 * gesperrt. Das neue Geheimnis ist reines Schreibfeld: nach dem Absenden ist
 * es weg - aus dem Feld und aus der Mutation -, egal wie der Server antwortet.
 */
export function PinRenewForm({ connection, isOwner }: StepProps) {
  const update = useUpdateBankConnection(connection.id);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fieldId = `bank-new-pin-${connection.id}`;
  const password = usesPassword(connection.provider);
  const fallback =
    connection.status === "locked"
      ? password
        ? "finanzblick hat den Zugang gesperrt."
        : "Die Bank hat den Zugang gesperrt."
      : password
        ? "finanzblick hat das Passwort abgelehnt."
        : "Die Bank hat die PIN abgelehnt.";

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!pin || update.isPending) return;
    setError(null);
    update.mutate(
      { pin },
      {
        onError: (err) =>
          setError(
            errorText(
              err,
              password
                ? "Das Passwort konnte nicht gespeichert werden."
                : "Die PIN konnte nicht gespeichert werden.",
            ),
          ),
        onSettled: () => update.reset(),
      },
    );
    setPin("");
  };

  return (
    <div className="bank-stack">
      <p role="alert" className="status-error">
        {connection.status_message?.trim() || fallback}
      </p>
      {isOwner ? (
        <form className="bank-inline" onSubmit={submit}>
          <div className="form-field">
            <label className="form-label" htmlFor={fieldId}>
              {password ? "Neues finanzblick-Passwort" : "Neue PIN"}
            </label>
            <input
              id={fieldId}
              className="form-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={pin}
              maxLength={password ? 128 : 64}
              onChange={(event) => setPin(event.target.value)}
            />
          </div>
          <button type="submit" className="btn-primary" disabled={!pin || update.isPending}>
            {update.isPending
              ? "Wird gespeichert…"
              : password
                ? "Passwort speichern"
                : "PIN speichern"}
          </button>
        </form>
      ) : (
        <p className="bank-muted">
          {password
            ? "Ein neues Passwort kann nur der Owner eintragen."
            : "Eine neue PIN kann nur der Owner eintragen."}
        </p>
      )}
      {isOwner && (
        <p className="bank-muted">
          {password
            ? "Mit dem neuen Passwort startet die Einrichtung erneut. Die Zwei-Faktor-Anmeldung des buhl:Kontos muss aus sein."
            : "Mit der neuen PIN startet die Einrichtung erneut. Ein gesperrter Zugang muss vorher bei der Bank entsperrt werden."}
        </p>
      )}
      {error && (
        <p role="alert" className="status-error">
          {error}
        </p>
      )}
    </div>
  );
}

interface AccountMappingProps extends StepProps {
  accounts: Account[];
  accountsLoading: boolean;
  /** App-Konto -> Bankkonto (link id), ueber alle Verbindungen des Haushalts. */
  takenAccounts: Map<string, string>;
}

/**
 * Bankkonto -> Konto der App. "Nicht abrufen" (account_id null) laesst ein
 * Bankkonto aus; der Haken pausiert ein zugeordnetes Konto. Ein App-Konto
 * bekommt seine Buchungen nur von einem Bankkonto - schon vergebene stehen
 * gesperrt in der Liste (der Server prueft trotzdem, 409).
 */
export function AccountMappingTable({
  connection,
  isOwner,
  accounts,
  accountsLoading,
  takenAccounts,
}: AccountMappingProps) {
  const update = useUpdateBankAccountLink(connection.id);
  const { formatDate, formatDateTime } = useFormatDate();
  const busyLinkId = update.isPending ? update.variables?.linkId : null;
  // Spaltenprofile gibt es nur fuer CSV-Quellen; FinTS liefert camt/MT940
  // mit festen Feldern.
  const csvSource = connection.provider === "finanzblick";
  const { profiles } = useCsvMappingProfiles(csvSource);

  const changeAccount = (linkId: string, fetchEnabled: boolean, value: string) => {
    const input: BankAccountLinkUpdateInput = { account_id: value || null };
    // Wer ein Konto zuordnet, will es abrufen - ein frueher ausgeschalteter
    // Haken soll das nicht still verhindern.
    if (value && !fetchEnabled) input.fetch_enabled = true;
    update.mutate({ linkId, input });
  };

  return (
    <div className="bank-stack">
      <div className="bank-table-scroll">
        <table className="bank-table" aria-label={`Konten von ${connection.label}`}>
          <thead>
            <tr>
              <th scope="col">Bankkonto</th>
              <th scope="col">Konto in der App</th>
              {csvSource && <th scope="col">Spalten</th>}
              <th scope="col">Abruf</th>
            </tr>
          </thead>
          <tbody>
            {connection.accounts.map((link) => {
              const name = link.label?.trim() || "Konto";
              const unknownAccount =
                link.account_id !== null && !accounts.some((item) => item.id === link.account_id);
              const busy = busyLinkId === link.id;
              return (
                <tr key={link.id}>
                  <td>
                    <div>{name}</div>
                    {link.iban_masked && <div className="bank-muted">{link.iban_masked}</div>}
                    {link.fetched_until && (
                      <div className="bank-muted">
                        abgerufen bis {formatDate(link.fetched_until)}
                      </div>
                    )}
                    {/* finanzblick aktualisiert das Konto selbst - wie alt dessen
                        Stand ist, bestimmt, wie aktuell ein Abruf sein kann. */}
                    {link.source_updated_at && (
                      <div className="bank-muted">
                        Stand bei finanzblick: {formatDateTime(link.source_updated_at)}
                      </div>
                    )}
                    {link.source_warning?.trim() && (
                      <div className="bank-warning">{link.source_warning}</div>
                    )}
                  </td>
                  <td>
                    <select
                      className="form-input"
                      aria-label={`Konto in der App für ${name}`}
                      value={link.account_id ?? ""}
                      disabled={!isOwner || busy || accountsLoading}
                      onChange={(event) =>
                        changeAccount(link.id, link.fetch_enabled, event.target.value)
                      }
                    >
                      <option value="">Nicht abrufen</option>
                      {unknownAccount && link.account_id && (
                        <option value={link.account_id}>Konto nicht mehr vorhanden</option>
                      )}
                      {accounts.map((account) => {
                        const owner = takenAccounts.get(account.id);
                        const taken = owner !== undefined && owner !== link.id;
                        return (
                          <option key={account.id} value={account.id} disabled={taken}>
                            {account.name}
                            {account.institution ? ` · ${account.institution}` : ""}
                            {taken ? " (schon zugeordnet)" : ""}
                          </option>
                        );
                      })}
                    </select>
                  </td>
                  {csvSource && (
                    <td>
                      <select
                        className="form-input"
                        aria-label={`Spaltenzuordnung für ${name}`}
                        value={link.mapping_profile_id ?? ""}
                        disabled={!isOwner || busy}
                        onChange={(event) =>
                          update.mutate({
                            linkId: link.id,
                            input: { mapping_profile_id: event.target.value || null },
                          })
                        }
                      >
                        <option value="">Automatisch erkennen</option>
                        {link.mapping_profile_id &&
                          !profiles.some((profile) => profile.id === link.mapping_profile_id) && (
                            <option value={link.mapping_profile_id}>Gespeichertes Profil</option>
                          )}
                        {profiles.map((profile) => (
                          <option key={profile.id} value={profile.id}>
                            {profile.name}
                          </option>
                        ))}
                      </select>
                    </td>
                  )}
                  <td>
                    <label className="bank-check">
                      <input
                        type="checkbox"
                        aria-label={`${name} abrufen`}
                        checked={link.account_id !== null && link.fetch_enabled}
                        disabled={!isOwner || busy || link.account_id === null}
                        onChange={(event) =>
                          update.mutate({
                            linkId: link.id,
                            input: { fetch_enabled: event.target.checked },
                          })
                        }
                      />
                      abrufen
                    </label>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!accountsLoading && accounts.length === 0 && (
        <p className="bank-muted">
          Noch kein Konto in der App – zuerst unter <Link to="/konten">Konten</Link> eines anlegen.
        </p>
      )}
      {csvSource && (
        <p className="bank-muted">
          Spalten: „Automatisch erkennen“ oder ein Profil, das du im Importzentrum unter „Spalten
          zuordnen“ gespeichert hast – es gilt dann für jeden Abruf dieses Kontos.
        </p>
      )}
      {!isOwner && <p className="bank-muted">Die Zuordnung ändert nur der Owner.</p>}
      {update.isError && (
        <p role="alert" className="status-error">
          {errorText(update.error, "Die Zuordnung konnte nicht gespeichert werden.")}
        </p>
      )}
    </div>
  );
}

interface RunActionsProps extends StepProps {
  canWrite: boolean;
  /** "Jetzt abrufen" erst, wenn die Einrichtung fertig ist. */
  showFetch: boolean;
}

export function RunActions({ connection, isOwner, canWrite, showFetch }: RunActionsProps) {
  const request = useRequestBankRun(connection.id);
  const active = connection.latest_run?.is_active ?? false;
  if (!(showFetch && canWrite) && !isOwner) return null;
  return (
    <div className="bank-stack">
      <div className="bank-actions">
        {showFetch && canWrite && (
          <button
            type="button"
            className="btn-primary"
            disabled={active || request.isPending}
            onClick={() => request.mutate("fetch")}
          >
            {request.isPending && request.variables === "fetch"
              ? "Wird gestartet…"
              : "Jetzt abrufen"}
          </button>
        )}
        {isOwner && (
          <button
            type="button"
            className="btn-secondary"
            disabled={active || request.isPending}
            onClick={() => request.mutate("setup")}
          >
            Kontenliste neu laden
          </button>
        )}
      </div>
      {request.isError && (
        <p role="alert" className="status-error">
          {errorText(request.error, "Der Abruf konnte nicht gestartet werden.")}
        </p>
      )}
    </div>
  );
}

function reviewCountText(count: number): string {
  return count === 1 ? "1 Umsatz wartet auf Prüfung" : `${count} Umsätze warten auf Prüfung`;
}

/** Letzter abgeschlossener Durchlauf - waehrend einer laeuft, zeigt die Karte den Fortschritt. */
export function LastRunSummary({ connection }: { connection: BankConnection }) {
  const { formatDateTime } = useFormatDate();
  const run = connection.latest_run;
  if (!run) return <p className="bank-muted">Noch kein Abruf.</p>;
  if (run.is_active) return null;

  const failed = runFailed(run);
  const title =
    run.kind === "setup"
      ? "Letzte Einrichtung"
      : run.trigger === "schedule"
        ? "Letzter Abruf (automatisch)"
        : "Letzter Abruf";
  const when = run.finished_at ?? run.started_at ?? run.created_at;
  const accountNotes = (run.accounts ?? []).filter(
    (account) => account.error || account.warning?.trim(),
  );
  const toReview = run.status === "completed" ? (run.to_review ?? 0) : 0;

  return (
    <div className="bank-last-run">
      <p className={failed ? "status-error" : "bank-muted"} role={failed ? "alert" : undefined}>
        {title}, {formatDateTime(when)}: {runStatusText(run)}
      </p>
      {accountNotes.map((account, index) => (
        <p
          key={account.bank_account_id ?? index}
          className={account.error ? "status-error" : "bank-warning"}
        >
          {account.label?.trim() || "Konto"}: {account.error || account.warning}
        </p>
      ))}
      {failed && connection.last_success_at && (
        <p className="bank-muted">
          Zuletzt erfolgreich: {formatDateTime(connection.last_success_at)}
        </p>
      )}
      {toReview > 0 && (
        <p className="bank-muted">
          {reviewCountText(toReview)} – <Link to="/importe">Zur Prüfung</Link>
        </p>
      )}
    </div>
  );
}

/** Taeglicher Abruf: an/aus und Uhrzeit (Zeitzone des Haushalts). */
export function ScheduleForm({ connection, isOwner }: StepProps) {
  const update = useUpdateBankConnection(connection.id);
  const [enabled, setEnabled] = useState(connection.schedule_enabled);
  const [time, setTime] = useState(connection.schedule_time);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dirty = enabled !== connection.schedule_enabled || time !== connection.schedule_time;

  if (!isOwner) {
    return (
      <p className="bank-muted">
        {connection.schedule_enabled
          ? `Täglicher Abruf um ${connection.schedule_time} Uhr.`
          : "Kein automatischer Abruf."}
      </p>
    );
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setMessage(null);
    if (!TIME_PATTERN.test(time)) {
      setError("Uhrzeit bitte als HH:MM angeben.");
      return;
    }
    setError(null);
    update.mutate(
      { schedule_enabled: enabled, schedule_time: time },
      {
        onSuccess: () => setMessage("Zeitplan gespeichert."),
        onError: (err) => setError(errorText(err, "Der Zeitplan konnte nicht gespeichert werden.")),
      },
    );
  };

  const timeId = `bank-schedule-time-${connection.id}`;
  return (
    <form className="bank-stack" onSubmit={submit} noValidate>
      <div className="bank-inline">
        <label className="bank-check">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => {
              setEnabled(event.target.checked);
              setMessage(null);
            }}
          />
          Täglich automatisch abrufen
        </label>
        <div className="form-field">
          <label className="form-label" htmlFor={timeId}>
            Uhrzeit
          </label>
          <input
            id={timeId}
            className="form-input"
            type="time"
            value={time}
            disabled={!enabled}
            onChange={(event) => {
              setTime(event.target.value);
              setMessage(null);
            }}
          />
        </div>
        <button type="submit" className="btn-secondary" disabled={!dirty || update.isPending}>
          {update.isPending ? "Wird gespeichert…" : "Zeitplan speichern"}
        </button>
      </div>
      {message && (
        <p role="status" className="status-success">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="status-error">
          {error}
        </p>
      )}
    </form>
  );
}
