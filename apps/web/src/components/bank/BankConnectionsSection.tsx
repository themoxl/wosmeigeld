import { useId, useState, type FormEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import { listAccounts } from "../../lib/api";
import type {
  Account,
  BankConnection,
  BankConnectionCreateInput,
  BankConnectionUpdateInput,
  BankProvider,
} from "../../lib/types";
import { Modal } from "../Modal";
import { BankRunProgress } from "./BankRunProgress";
import {
  AccountMappingTable,
  LastRunSummary,
  MediumChoice,
  PinRenewForm,
  RunActions,
  ScheduleForm,
  SetupStalled,
  TanChoice,
} from "./BankConnectionSteps";
import { connectionBadge, connectionDetails, errorText, usesPassword } from "./bankText";
import {
  useBankOverview,
  useCreateBankConnection,
  useDeleteBankConnection,
  useUpdateBankConnection,
} from "./useBankConnections";
import "./bank.css";

/**
 * Einstellungen › Bankverbindungen: Umsaetze automatisch abrufen - ueber
 * finanzblick (Vorgabe, der Server holt den CSV-Export des buhl:Kontos) oder
 * direkt per FinTS.
 *
 * Anlegen, aendern und entfernen darf nur der Owner - es ist sein
 * Zugang. Abrufen darf jedes Mitglied mit Schreibrecht; das Ergebnis
 * landet ohnehin erst als Import zur Pruefung, gebucht wird nichts von selbst.
 */
export function BankConnectionsSection() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  const role = selectedHousehold?.role;
  const isOwner = role === "owner";
  const canWrite = isOwner || role === "editor";
  const overviewQuery = useBankOverview();
  const overview = overviewQuery.data;
  const [adding, setAdding] = useState(false);

  const accountsQuery = useQuery({
    queryKey: ["accounts", selectedHouseholdId],
    queryFn: () => listAccounts(accessToken as string, selectedHouseholdId as string),
    enabled: Boolean(accessToken && selectedHouseholdId && overview?.connections.length),
  });
  const accounts: Account[] = Array.isArray(accountsQuery.data) ? accountsQuery.data : [];

  // Ein App-Konto bekommt seine Buchungen nur von einem Bankkonto.
  const takenAccounts = new Map<string, string>();
  for (const connection of overview?.connections ?? []) {
    for (const link of connection.accounts) {
      if (link.account_id) takenAccounts.set(link.account_id, link.id);
    }
  }

  let body: ReactNode;
  if (overviewQuery.isPending) {
    body = <p role="status">Bankverbindungen werden geladen…</p>;
  } else if (overviewQuery.isError || !overview) {
    body = (
      <p role="alert" className="status-error">
        {errorText(overviewQuery.error, "Bankverbindungen konnten nicht geladen werden.")}
      </p>
    );
  } else if (!overview.available) {
    body = (
      <>
        <p role="status">
          {overview.unavailable_reason?.trim() ||
            "Der Bankabruf ist auf diesem Server nicht eingerichtet."}
        </p>
        <p className="card-body">
          Bis dahin funktioniert der Import per Datei unter <Link to="/importe">Importe</Link> wie
          gewohnt.
        </p>
      </>
    );
  } else {
    body = (
      <>
        <p className="card-body">
          Die App holt neue Umsätze automatisch ab – über finanzblick oder direkt per FinTS. Sie
          landen unter <Link to="/importe">Importe</Link> zur Prüfung – gebucht wird nichts
          automatisch.
        </p>
        {overview.connections.length === 0 && (
          <p className="card-body">
            Noch keine Bankverbindung eingerichtet.
            {isOwner ? "" : " Einrichten kann sie nur der Owner."}
          </p>
        )}
        {isOwner &&
          (adding ? (
            <AddConnectionForm
              fintsAvailable={overview.fints_available === true}
              fintsUnavailableReason={overview.fints_unavailable_reason ?? null}
              onClose={() => setAdding(false)}
            />
          ) : (
            <div className="bank-actions">
              <button type="button" className="btn-primary" onClick={() => setAdding(true)}>
                Bankverbindung hinzufügen
              </button>
            </div>
          ))}
      </>
    );
  }

  return (
    <div className="bank-stack bank-scope" style={{ marginTop: "var(--space-4)" }}>
      <div className="card bank-stack">
        <h2 className="card-heading" style={{ margin: 0 }}>
          Bankverbindungen
        </h2>
        {body}
      </div>
      {overview?.available &&
        overview.connections.map((connection) => (
          <BankConnectionCard
            key={connection.id}
            connection={connection}
            isOwner={isOwner}
            canWrite={canWrite}
            accounts={accounts}
            accountsLoading={accountsQuery.isPending}
            takenAccounts={takenAccounts}
          />
        ))}
    </div>
  );
}

interface CardProps {
  connection: BankConnection;
  isOwner: boolean;
  canWrite: boolean;
  accounts: Account[];
  accountsLoading: boolean;
  takenAccounts: Map<string, string>;
}

function BankConnectionCard(props: CardProps) {
  const { connection, isOwner } = props;
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const run = connection.latest_run;
  const badge = connectionBadge(connection);
  const titleId = `bank-connection-${connection.id}`;

  return (
    <article className="card bank-stack" aria-labelledby={titleId}>
      <header className="bank-connection__header">
        <div>
          <h3 id={titleId} className="bank-connection__title">
            {connection.label}
          </h3>
          <p className="bank-muted">{connectionDetails(connection)}</p>
        </div>
        <span className={`status-badge status-badge--${badge.modifier}`}>{badge.label}</span>
      </header>

      {run?.is_active && <BankRunProgress run={run} />}

      {/* key: ein neuer Schritt startet mit frischer Auswahl. */}
      <ConnectionStep key={connection.setup_step} {...props} />

      {isOwner && (
        <div className="bank-connection__footer">
          <button
            type="button"
            className="btn-secondary"
            aria-expanded={editing}
            onClick={() => setEditing((open) => !open)}
          >
            Bearbeiten
          </button>
          <button type="button" className="btn-secondary" onClick={() => setRemoving(true)}>
            Entfernen
          </button>
        </div>
      )}
      {isOwner && editing && (
        <EditConnectionForm connection={connection} onClose={() => setEditing(false)} />
      )}
      {removing && (
        <RemoveConnectionModal connection={connection} onClose={() => setRemoving(false)} />
      )}
    </article>
  );
}

function ConnectionStep({
  connection,
  isOwner,
  canWrite,
  accounts,
  accountsLoading,
  takenAccounts,
}: CardProps) {
  const active = connection.latest_run?.is_active ?? false;
  const mapping = (
    <AccountMappingTable
      connection={connection}
      isOwner={isOwner}
      accounts={accounts}
      accountsLoading={accountsLoading}
      takenAccounts={takenAccounts}
    />
  );

  switch (connection.setup_step) {
    case "discovering":
    case "loading_accounts":
      // Laeuft die Einrichtung, sagt der Fortschritt oben alles.
      return active ? null : <SetupStalled connection={connection} isOwner={isOwner} />;
    case "choose_tan":
      return <TanChoice connection={connection} isOwner={isOwner} />;
    case "choose_medium":
      return <MediumChoice connection={connection} isOwner={isOwner} />;
    case "blocked":
      return <PinRenewForm connection={connection} isOwner={isOwner} />;
    case "map_accounts":
      return (
        <>
          <p className="card-body">Ordne jedes Bankkonto einem Konto der App zu.</p>
          {mapping}
          <RunActions
            connection={connection}
            isOwner={isOwner}
            canWrite={canWrite}
            showFetch={false}
          />
        </>
      );
    case "ready":
      return (
        <>
          <RunActions connection={connection} isOwner={isOwner} canWrite={canWrite} showFetch />
          <LastRunSummary connection={connection} />
          {mapping}
          <ScheduleForm connection={connection} isOwner={isOwner} />
        </>
      );
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Anlegen, Bearbeiten, Entfernen (nur Owner)
// ---------------------------------------------------------------------------

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const FINANZBLICK_LABEL = "finanzblick";

/** FinTS: Pruefung vor dem Senden - der Server prueft dasselbe noch einmal. */
function credentialProblem(bankCode: string, serverUrl: string, loginName: string): string | null {
  if (!/^\d{8}$/.test(bankCode)) return "Die Bankleitzahl hat 8 Ziffern.";
  if (!/^https:\/\/\S+$/i.test(serverUrl)) return "Die FinTS-Adresse muss mit https:// beginnen.";
  if (!loginName) return "Bitte den Anmeldenamen angeben.";
  return null;
}

/** finanzblick: Anmeldung mit der E-Mail-Adresse des buhl:Kontos. */
function emailProblem(email: string): string | null {
  return email.includes("@") ? null : "Bitte die E-Mail-Adresse des buhl:Kontos angeben.";
}

function compact(value: string): string {
  return value.replace(/\s+/g, "");
}

interface TextFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: "text" | "email" | "url" | "password";
  inputMode?: "numeric" | "email" | "url";
  hint?: string;
  wide?: boolean;
  mono?: boolean;
  maxLength?: number;
  placeholder?: string;
}

/** Eingabefeld der Formulare; Zugangsdaten nie automatisch ausfuellen lassen. */
function TextField({
  id,
  label,
  value,
  onChange,
  type = "text",
  inputMode,
  hint,
  wide = false,
  mono = false,
  maxLength,
  placeholder,
}: TextFieldProps) {
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className={wide ? "form-field bank-form__wide" : "form-field"}>
      <label className="form-label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className={mono ? "form-input form-input--mono" : "form-input"}
        type={type}
        inputMode={inputMode}
        value={value}
        maxLength={maxLength}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={hintId}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint && (
        <span id={hintId} className="bank-muted">
          {hint}
        </span>
      )}
    </div>
  );
}

interface AddFormProps {
  fintsAvailable: boolean;
  fintsUnavailableReason: string | null;
  onClose: () => void;
}

/**
 * Neue Verbindung. finanzblick steht vorn und ist vorgewaehlt: es braucht
 * nichts auf dem Server, kennt auch Banken ohne FinTS und kommt ohne
 * TAN-Schritte aus. FinTS gibt es nur, wenn der Server es kann.
 */
function AddConnectionForm({ fintsAvailable, fintsUnavailableReason, onClose }: AddFormProps) {
  const create = useCreateBankConnection();
  const ids = useId();
  const [provider, setProvider] = useState<BankProvider>("finanzblick");
  const [label, setLabel] = useState(FINANZBLICK_LABEL);
  const [bankCode, setBankCode] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [loginName, setLoginName] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [pin, setPin] = useState("");
  const [scheduleEnabled, setScheduleEnabled] = useState(true);
  const [scheduleTime, setScheduleTime] = useState("06:00");
  const [error, setError] = useState<string | null>(null);
  const finanzblick = provider === "finanzblick";

  const chooseProvider = (next: BankProvider) => {
    if (next === provider) return;
    setProvider(next);
    // Die Vorgabe "finanzblick" passt nicht zu einer FinTS-Verbindung.
    if (next === "fints" && label === FINANZBLICK_LABEL) setLabel("");
    if (next === "finanzblick" && !label.trim()) setLabel(FINANZBLICK_LABEL);
    // E-Mail und Passwort sind etwas anderes als Anmeldename und PIN.
    setLoginName("");
    setPin("");
    setError(null);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (create.isPending) return;
    const login = loginName.trim();
    const code = compact(bankCode);
    const url = compact(serverUrl);
    const problem =
      (!label.trim() ? "Bitte eine Bezeichnung angeben." : null) ??
      (finanzblick ? emailProblem(login) : credentialProblem(code, url, login)) ??
      (!pin ? (finanzblick ? "Bitte das Passwort angeben." : "Bitte die PIN angeben.") : null) ??
      (!TIME_PATTERN.test(scheduleTime) ? "Uhrzeit bitte als HH:MM angeben." : null);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    const common = {
      label: label.trim(),
      login_name: login,
      pin,
      schedule_enabled: scheduleEnabled,
      schedule_time: scheduleTime,
    };
    // Nur die Felder der gewaehlten Abrufart - FinTS-Felder lehnt der Server
    // fuer finanzblick ab.
    const input: BankConnectionCreateInput = finanzblick
      ? { provider: "finanzblick", ...common }
      : {
          provider: "fints",
          ...common,
          bank_code: code,
          server_url: url,
          customer_id: customerId.trim() || null,
        };
    create.mutate(input, {
      onSuccess: () => onClose(),
      onError: (err) =>
        setError(errorText(err, "Die Bankverbindung konnte nicht angelegt werden.")),
      // Das Geheimnis steht als Variable in der Mutation - danach weg damit.
      onSettled: () => create.reset(),
    });
    // Reines Schreibfeld: nach dem Absenden leer, egal wie der Server antwortet.
    setPin("");
  };

  return (
    <form
      className="bank-stack"
      onSubmit={submit}
      noValidate
      aria-label="Bankverbindung hinzufügen"
    >
      <h3 className="card-heading" style={{ margin: 0 }}>
        Bankverbindung hinzufügen
      </h3>
      <fieldset className="bank-choice" disabled={create.isPending}>
        <legend>Umsätze holen</legend>
        <label className="bank-choice__option">
          <input
            type="radio"
            name={`${ids}-provider`}
            value="finanzblick"
            checked={finanzblick}
            onChange={() => chooseProvider("finanzblick")}
          />
          <span className="bank-choice__text">
            <span>Über finanzblick (empfohlen)</span>
            <span className="bank-muted">
              finanzblick hält die Bankkonten aktuell – auch bei Banken ohne FinTS.
            </span>
          </span>
        </label>
        <label
          className={`bank-choice__option${fintsAvailable ? "" : " bank-choice__option--disabled"}`}
        >
          <input
            type="radio"
            name={`${ids}-provider`}
            value="fints"
            checked={!finanzblick}
            disabled={!fintsAvailable}
            onChange={() => chooseProvider("fints")}
          />
          <span className="bank-choice__text">
            <span>Direkt per FinTS</span>
            <span className="bank-muted">
              {fintsAvailable
                ? "Direkt von der Bank, mit Freigabe in der Banking-App."
                : fintsUnavailableReason?.trim() || "Auf diesem Server nicht eingerichtet."}
            </span>
          </span>
        </label>
      </fieldset>

      <div className="bank-form">
        <TextField
          id={`${ids}-label`}
          label="Bezeichnung"
          value={label}
          maxLength={80}
          placeholder={finanzblick ? undefined : "z. B. Girokonto"}
          onChange={setLabel}
        />
        {finanzblick ? (
          <>
            <TextField
              id={`${ids}-login`}
              label="E-Mail des buhl:Kontos"
              type="email"
              inputMode="email"
              value={loginName}
              maxLength={254}
              onChange={setLoginName}
            />
            <TextField
              id={`${ids}-pin`}
              label="Passwort"
              type="password"
              value={pin}
              maxLength={128}
              onChange={setPin}
            />
          </>
        ) : (
          <>
            <TextField
              id={`${ids}-code`}
              label="Bankleitzahl"
              inputMode="numeric"
              mono
              value={bankCode}
              maxLength={10}
              onChange={setBankCode}
            />
            <TextField
              id={`${ids}-url`}
              label="FinTS-Adresse"
              type="url"
              mono
              wide
              value={serverUrl}
              placeholder="https://…"
              onChange={setServerUrl}
            />
            <TextField
              id={`${ids}-login`}
              label="Anmeldename"
              value={loginName}
              maxLength={64}
              onChange={setLoginName}
            />
            <TextField
              id={`${ids}-customer`}
              label="Kunden-ID (optional)"
              value={customerId}
              maxLength={64}
              hint="nur falls die Bank eine abweichende Kunden-ID nennt"
              onChange={setCustomerId}
            />
            <TextField
              id={`${ids}-pin`}
              label="PIN"
              type="password"
              value={pin}
              maxLength={64}
              onChange={setPin}
            />
          </>
        )}
        <div className="bank-inline bank-form__wide">
          <label className="bank-check">
            <input
              type="checkbox"
              checked={scheduleEnabled}
              onChange={(event) => setScheduleEnabled(event.target.checked)}
            />
            Täglich automatisch abrufen
          </label>
          <div className="form-field">
            <label className="form-label" htmlFor={`${ids}-time`}>
              Uhrzeit
            </label>
            <input
              id={`${ids}-time`}
              className="form-input"
              type="time"
              value={scheduleTime}
              disabled={!scheduleEnabled}
              onChange={(event) => setScheduleTime(event.target.value)}
            />
          </div>
        </div>
      </div>
      {finanzblick ? (
        <ul className="bank-help">
          <li>
            Lege die Bankkonten in finanzblick an, speichere dort die PINs und schalte unter Profil
            › Einstellungen › Umsatzabfrage & Benachrichtigung die automatische Abfrage ein.
          </li>
          <li>
            wosmeigeld holt sich dann jeden Tag die neuen Buchungen von dort – zum Prüfen unter
            Importe.
          </li>
          <li>Das Passwort liegt verschlüsselt auf diesem Server.</li>
          <li>Die Zwei-Faktor-Anmeldung des buhl:Kontos muss dafür aus sein.</li>
        </ul>
      ) : (
        <ul className="bank-help">
          <li>
            Die FinTS-Adresse steht auf der Webseite der Bank, meist unter „FinTS“ oder „HBCI
            PIN/TAN“.
          </li>
          <li>
            Die PIN wird verschlüsselt auf diesem Server gespeichert und nie wieder angezeigt.
          </li>
          <li>
            Unterstützt wird nur die Freigabe in der Banking-App (z. B. pushTAN, SecureGo plus).
          </li>
          <li>
            Abgerufene Umsätze landen unter Importe zur Prüfung – gebucht wird nichts automatisch.
          </li>
        </ul>
      )}
      {error && (
        <p role="alert" className="status-error">
          {error}
        </p>
      )}
      <div className="bank-actions">
        <button type="submit" className="btn-primary" disabled={create.isPending}>
          {create.isPending ? "Wird angelegt…" : "Verbindung anlegen"}
        </button>
        <button type="button" className="btn-secondary" onClick={onClose}>
          Abbrechen
        </button>
      </div>
    </form>
  );
}

/**
 * Zugangsdaten aendern - nur die Felder der eigenen Abrufart (FinTS-Felder
 * lehnt der Server fuer finanzblick ab). Geschickt wird nur, was sich
 * geaendert hat: neue Zugangsdaten setzen die Einrichtung serverseitig
 * zurueck, eine reine Umbenennung soll das nicht ausloesen.
 */
function EditConnectionForm({
  connection,
  onClose,
}: {
  connection: BankConnection;
  onClose: () => void;
}) {
  const update = useUpdateBankConnection(connection.id);
  const ids = useId();
  const finanzblick = connection.provider === "finanzblick";
  const [label, setLabel] = useState(connection.label);
  const [bankCode, setBankCode] = useState(connection.bank_code ?? "");
  const [serverUrl, setServerUrl] = useState(connection.server_url ?? "");
  const [loginName, setLoginName] = useState(connection.login_name);
  const [customerId, setCustomerId] = useState(connection.customer_id ?? "");
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (update.isPending) return;
    const code = compact(bankCode);
    const url = compact(serverUrl);
    const login = loginName.trim();
    const problem =
      (!label.trim() ? "Bitte eine Bezeichnung angeben." : null) ??
      (finanzblick ? emailProblem(login) : credentialProblem(code, url, login));
    if (problem) {
      setError(problem);
      return;
    }
    const input: BankConnectionUpdateInput = {};
    if (label.trim() !== connection.label) input.label = label.trim();
    if (login !== connection.login_name) input.login_name = login;
    if (!finanzblick) {
      if (code !== connection.bank_code) input.bank_code = code;
      if (url !== connection.server_url) input.server_url = url;
      if (customerId.trim() !== (connection.customer_id ?? "")) {
        input.customer_id = customerId.trim() || null;
      }
    }
    if (pin) input.pin = pin;
    setPin("");
    if (Object.keys(input).length === 0) {
      onClose();
      return;
    }
    setError(null);
    update.mutate(input, {
      onSuccess: () => onClose(),
      onError: (err) => setError(errorText(err, "Die Änderung konnte nicht gespeichert werden.")),
      onSettled: () => update.reset(),
    });
  };

  const secretHint = connection.pin_stored
    ? finanzblick
      ? "leer lassen, um das gespeicherte Passwort zu behalten"
      : "leer lassen, um die gespeicherte PIN zu behalten"
    : finanzblick
      ? "kein Passwort gespeichert"
      : "keine PIN gespeichert";

  return (
    <form
      className="bank-stack"
      onSubmit={submit}
      noValidate
      aria-label={`${connection.label} bearbeiten`}
    >
      <div className="bank-form">
        <TextField
          id={`${ids}-label`}
          label="Bezeichnung"
          value={label}
          maxLength={80}
          onChange={setLabel}
        />
        {finanzblick ? (
          <TextField
            id={`${ids}-login`}
            label="E-Mail des buhl:Kontos"
            type="email"
            inputMode="email"
            value={loginName}
            maxLength={254}
            onChange={setLoginName}
          />
        ) : (
          <>
            <TextField
              id={`${ids}-code`}
              label="Bankleitzahl"
              inputMode="numeric"
              mono
              value={bankCode}
              maxLength={10}
              onChange={setBankCode}
            />
            <TextField
              id={`${ids}-url`}
              label="FinTS-Adresse"
              type="url"
              mono
              wide
              value={serverUrl}
              onChange={setServerUrl}
            />
            <TextField
              id={`${ids}-login`}
              label="Anmeldename"
              value={loginName}
              maxLength={64}
              onChange={setLoginName}
            />
            <TextField
              id={`${ids}-customer`}
              label="Kunden-ID (optional)"
              value={customerId}
              maxLength={64}
              onChange={setCustomerId}
            />
          </>
        )}
        <TextField
          id={`${ids}-pin`}
          label={finanzblick ? "Neues Passwort" : "Neue PIN"}
          type="password"
          value={pin}
          maxLength={finanzblick ? 128 : 64}
          hint={secretHint}
          onChange={setPin}
        />
      </div>
      <p className="bank-muted">
        {finanzblick
          ? "Eine neue E-Mail-Adresse startet die Einrichtung neu."
          : "Eine neue Bankleitzahl, FinTS-Adresse, Anmeldename oder Kunden-ID startet die Einrichtung neu."}
      </p>
      {error && (
        <p role="alert" className="status-error">
          {error}
        </p>
      )}
      <div className="bank-actions">
        <button type="submit" className="btn-primary" disabled={update.isPending}>
          {update.isPending ? "Wird gespeichert…" : "Speichern"}
        </button>
        <button type="button" className="btn-secondary" onClick={onClose}>
          Abbrechen
        </button>
      </div>
    </form>
  );
}

function RemoveConnectionModal({
  connection,
  onClose,
}: {
  connection: BankConnection;
  onClose: () => void;
}) {
  const remove = useDeleteBankConnection(connection.id);
  const text = usesPassword(connection.provider)
    ? `„${connection.label}“ wird entfernt – samt gespeichertem Passwort und Kontenzuordnung. Bereits importierte Buchungen bleiben erhalten, das buhl:Konto selbst bleibt unberührt.`
    : `„${connection.label}“ wird entfernt – samt gespeicherter PIN und Kontenzuordnung. Bereits importierte Buchungen bleiben erhalten.`;
  return (
    <Modal title="Bankverbindung entfernen" onClose={onClose}>
      <p className="card-body">{text}</p>
      {remove.isError && (
        <p role="alert" className="status-error">
          {errorText(remove.error, "Die Bankverbindung konnte nicht entfernt werden.")}
        </p>
      )}
      <div className="modal-actions">
        <button type="button" className="btn-secondary" onClick={onClose}>
          Abbrechen
        </button>
        <button
          type="button"
          className="btn-danger"
          disabled={remove.isPending}
          onClick={() => remove.mutate(undefined, { onSuccess: onClose })}
        >
          {remove.isPending ? "Wird entfernt…" : "Entfernen"}
        </button>
      </div>
    </Modal>
  );
}
