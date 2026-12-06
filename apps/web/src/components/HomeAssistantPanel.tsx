import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { Modal } from "./Modal";
import { ApiError } from "../lib/api";
import { formatDate, formatDateTime } from "../lib/dates";
import { formatRelativeTime } from "../lib/relativeTime";
import {
  createHomeAssistantToken,
  deleteHomeAssistantToken,
  downloadHomeAssistantPackage,
  fetchHomeAssistantDashboard,
  getHomeAssistantSetup,
  listHomeAssistantTokens,
  revokeHomeAssistantToken,
  testHomeAssistantToken,
  updateHomeAssistantToken,
  type ConnectionTestResult,
  type DashboardCharts,
  type HomeAssistantSetupInfo,
  type HomeAssistantToken,
  type HomeAssistantTokenCreated,
  type HouseholdRole,
} from "../lib/homeAssistantApi";
import {
  DEFAULT_SCOPES,
  LOGIN_SCOPES,
  PRESET_LABELS,
  PREFIX_PATTERN,
  ROLE_LABELS,
  SCOPE_DEFINITIONS,
  STATUS_LABELS,
  WRITE_SCOPES,
  applyPreset,
  checkBaseAddress,
  normalizeScopes,
  presetOf,
  scopeLabel,
  type ScopeDefinition,
  type ScopePreset,
} from "../lib/homeAssistantScopes";
import "./homeAssistantPanel.css";

// Einstellungen → Home Assistant. Vier Schritte: Zugang erstellen,
// Integration installieren, Dashboard übernehmen, Zugänge verwalten.
//
// Der Klartext eines neuen Zugangsschlüssels existiert nur im lokalen
// Zustand dieser Komponente: kein React-Query-Cache (deshalb kein
// useMutation für das Anlegen), kein localStorage, keine Adresse, kein Log.
// Nach "Ausblenden" oder Verlassen der Seite ist er weg - der Server kennt
// nur noch seinen Hash.

const EXPIRY_OPTIONS: { value: string; label: string; days: number | null }[] = [
  { value: "never", label: "Unbegrenzt", days: null },
  { value: "90", label: "90 Tage", days: 90 },
  { value: "365", label: "1 Jahr", days: 365 },
];

const SCOPE_GROUPS: { group: ScopeDefinition["group"]; title: string }[] = [
  { group: "read", title: "Lesen" },
  { group: "ai", title: "KI-Assistentin Thea" },
  { group: "write", title: "Schreiben" },
  { group: "login", title: "Ganze App" },
];

const ERROR_TEXTS: Record<string, string> = {
  ha_write_scope_requires_editor:
    "Schreibrechte kann nur vergeben, wer im Haushalt Editor oder Besitzer ist.",
  ha_unknown_scope: "Eine der gewählten Berechtigungen kennt der Server nicht.",
  ha_scope_dependency: "„Cloud-Anbieter erlauben“ setzt „Thea fragen“ voraus.",
  household_role_readonly: "Dein Zugriff auf diesen Haushalt ist auf Lesen beschränkt.",
  household_owner_required: "Diese Aktion ist dem Besitzer des Haushalts vorbehalten.",
  ha_foreign_token_narrow_only:
    "Fremde Zugänge kannst du nur einschränken. Erweitern kann nur die Person, der der Zugang gehört.",
};

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const known = error.detail ? ERROR_TEXTS[error.detail] : undefined;
    if (known) return known;
    if (error.status === 404) {
      return "Der Server kennt die Home-Assistant-Schnittstelle nicht. Ist wosmeigeld aktuell?";
    }
    return error.message || fallback;
  }
  return fallback;
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** Kurze "Kopiert!"-Rückmeldung je Schaltfläche. */
function useCopyFeedback() {
  const [copied, setCopied] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setFailed(null);
      setCopied(key);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        setCopied((current) => (current === key ? null : current));
      }, 2000);
    } catch {
      setCopied(null);
      setFailed(key);
    }
  };
  return { copied, failed, copy };
}

function StepHeading({ number, children }: { number: number; children: ReactNode }) {
  return (
    <h2 className="card-heading ha-step-heading">
      <span className="ha-step-number" aria-hidden="true">
        {number}
      </span>
      <span>{children}</span>
    </h2>
  );
}

// ---------------------------------------------------------------------------
// Berechtigungsauswahl (Anlegen und Bearbeiten)
// ---------------------------------------------------------------------------

interface ScopePickerProps {
  value: string[];
  onChange: (scopes: string[]) => void;
  canWrite: boolean;
  disabled?: boolean;
  /** Nur-Einschränken-Modus (fremder Zugang): nichts außerhalb dieser Liste wählbar. */
  allowed?: readonly string[];
}

function ScopePicker({ value, onChange, canWrite, disabled = false, allowed }: ScopePickerProps) {
  const baseId = useId();
  const preset = presetOf(value);
  const limit = (scopes: string[]) =>
    allowed ? scopes.filter((scope) => scope === "ha.read" || allowed.includes(scope)) : scopes;

  const toggle = (scope: string, checked: boolean) => {
    const next = checked ? [...value, scope] : value.filter((item) => item !== scope);
    onChange(limit(normalizeScopes(next, canWrite)));
  };

  return (
    <div className="ha-scope-picker">
      <div className="ha-preset" role="group" aria-label="Voreinstellung der Lesefreigaben">
        {(Object.keys(PRESET_LABELS) as ScopePreset[]).map((key) => (
          <button
            key={key}
            type="button"
            className={`ha-preset-button${preset === key ? " ha-preset-button--active" : ""}`}
            aria-pressed={preset === key}
            disabled={disabled}
            onClick={() => {
              if (key !== "custom") onChange(limit(applyPreset(value, key)));
            }}
          >
            {PRESET_LABELS[key]}
          </button>
        ))}
      </div>

      <p className="ha-hint">
        Immer enthalten: Verbindungsstatus, damit Home Assistant die Verbindung prüfen kann.
      </p>

      {SCOPE_GROUPS.map(({ group, title }) => {
        const items = SCOPE_DEFINITIONS.filter((item) => item.group === group);
        const writeLocked = group === "write" && !canWrite;
        return (
          <fieldset
            key={group}
            className={`ha-fieldset${group === "write" || group === "login" ? ` ha-fieldset--${group}` : ""}`}
          >
            <legend>{title}</legend>
            {group === "ai" && (
              <p className="ha-hint">
                Thea antwortet mit dem KI-Anbieter aus Einstellungen → KI. Nutzt der Haushalt einen
                Cloud-Anbieter, braucht es zusätzlich „Cloud-Anbieter erlauben“.
              </p>
            )}
            {group === "write" && (
              <p className="ha-hint">
                {writeLocked
                  ? "Schreibrechte sind nur für Editoren und Besitzer möglich. Mit deiner Rolle kann Home Assistant nur lesen."
                  : "Nur ankreuzen, was Home Assistant wirklich anlegen soll. Überweisungen oder Zahlungen sind grundsätzlich nicht möglich."}
              </p>
            )}
            {group === "login" && (
              <p className="ha-hint">
                Zeigt den ganzen Finanzplaner als Panel in der Seitenleiste von Home Assistant (nur
                für dortige Administratoren). Die Anmeldung gilt nicht nur für die gewählten
                Bereiche, sondern für alles, was du in wosmeigeld darfst. Zusätzlich in Home
                Assistant in den Optionen der Integration einschalten.
              </p>
            )}
            <div className="ha-scope-grid">
              {items.map((item) => {
                const checked = value.includes(item.scope);
                const blockedByRequirement = Boolean(
                  item.requires && !value.includes(item.requires),
                );
                const notAllowed = Boolean(allowed && !checked && !allowed.includes(item.scope));
                const itemDisabled = disabled || writeLocked || blockedByRequirement || notAllowed;
                const hintId = `${baseId}-${item.scope}`;
                return (
                  <label
                    key={item.scope}
                    className={`ha-scope-option${checked ? " ha-scope-option--checked" : ""}${
                      group === "write" || group === "login" ? ` ha-scope-option--${group}` : ""
                    }${itemDisabled ? " ha-scope-option--disabled" : ""}`}
                    title={item.scope}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={itemDisabled}
                      aria-describedby={hintId}
                      onChange={(event) => toggle(item.scope, event.target.checked)}
                    />
                    <span className="ha-scope-text">
                      <strong>{item.label}</strong>
                      <small id={hintId}>{item.hint}</small>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        );
      })}
    </div>
  );
}

function ScopeChips({ scopes }: { scopes: string[] }) {
  const visible = scopes.filter((scope) => scope !== "ha.read");
  if (visible.length === 0) {
    return <span className="ha-muted">Nur Verbindungsstatus</span>;
  }
  return (
    <ul className="ha-chips" aria-label="Berechtigungen">
      {visible.map((scope) => (
        <li
          key={scope}
          className={`ha-chip${WRITE_SCOPES.has(scope) ? " ha-chip--write" : ""}${
            scope === "ha.thea.cloud" ? " ha-chip--cloud" : ""
          }${LOGIN_SCOPES.has(scope) ? " ha-chip--login" : ""}`}
          title={scope}
        >
          {scopeLabel(scope)}
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Schritt 1: Zugang erstellen
// ---------------------------------------------------------------------------

const TEST_FAILURE_TEXTS: Record<Exclude<ConnectionTestResult, { ok: true }>["reason"], string> = {
  network: "Der Server war nicht erreichbar. Läuft wosmeigeld, und stimmt die Adresse?",
  unauthorized: "Der Schlüssel wurde abgelehnt. Wurde er widerrufen oder unvollständig kopiert?",
  forbidden: "Der Schlüssel hat keinen Zugriff mehr auf diesen Haushalt.",
  mismatch: "Der Schlüssel gehört zu einem anderen Haushalt.",
  invalid: "Der Server hat unerwartet geantwortet. Ist wosmeigeld aktuell?",
};

function SecretBox({
  secret,
  householdId,
  onHide,
}: {
  secret: HomeAssistantTokenCreated;
  householdId: string;
  onHide: () => void;
}) {
  const fieldId = useId();
  const { copied, failed, copy } = useCopyFeedback();
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ConnectionTestResult | null>(null);

  const runTest = async () => {
    setTesting(true);
    setResult(null);
    try {
      setResult(await testHomeAssistantToken(secret.token, householdId));
    } finally {
      setTesting(false);
    }
  };

  return (
    <section className="ha-secret" aria-labelledby={`${fieldId}-title`}>
      <div className="ha-secret-header">
        <strong id={`${fieldId}-title`}>Dein Zugangsschlüssel für „{secret.name}“</strong>
        <span className="status-badge status-badge--warning">Nur jetzt sichtbar</span>
      </div>
      <p className="ha-hint">
        Kopiere ihn jetzt und füge ihn in Home Assistant ein. wosmeigeld speichert nur einen
        Fingerabdruck – nach dem Ausblenden kann niemand den Schlüssel erneut anzeigen. Geht er
        verloren, erstellst du einfach einen neuen.
      </p>
      <label className="ha-label" htmlFor={fieldId}>
        Zugangsschlüssel
      </label>
      <input
        id={fieldId}
        className="form-input form-input--mono ha-secret-input"
        value={secret.token}
        readOnly
        autoComplete="off"
        spellCheck={false}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div className="ha-actions">
        <button
          type="button"
          className="btn-primary"
          onClick={() => void copy("secret", secret.token)}
        >
          {copied === "secret" ? "Kopiert!" : "Kopieren"}
        </button>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => void runTest()}
          disabled={testing}
        >
          {testing ? "Teste …" : "Verbindung testen"}
        </button>
        <button type="button" className="btn-secondary" onClick={onHide}>
          Ausblenden
        </button>
      </div>
      {failed === "secret" && (
        <p className="ha-error" role="alert">
          Kopieren war nicht möglich. Markiere den Schlüssel im Feld und kopiere ihn von Hand.
        </p>
      )}
      <div aria-live="polite">
        {result?.ok === true && (
          <div className="ha-test-ok" role="status">
            <p>
              <strong>Verbindung funktioniert.</strong> Haushalt „{result.status.household_label}“,
              verbunden als {result.status.user_label}.
            </p>
            <p className="ha-hint">Home Assistant darf:</p>
            <ScopeChips scopes={result.status.capabilities} />
          </div>
        )}
        {result?.ok === false && (
          <p className="ha-error" role="alert">
            {TEST_FAILURE_TEXTS[result.reason]}
          </p>
        )}
      </div>
      <p className="ha-hint">
        Der Test prüft den Schlüssel von diesem Browser aus. Ob Home Assistant den Server erreicht,
        hängt zusätzlich von der Adresse aus Schritt 2 ab.
      </p>
    </section>
  );
}

function TokenCreator({
  setup,
  canWrite,
  householdId,
  accessToken,
}: {
  setup: HomeAssistantSetupInfo | undefined;
  canWrite: boolean;
  householdId: string;
  accessToken: string;
}) {
  const queryClient = useQueryClient();
  const nameId = useId();
  const expiryId = useId();
  const [name, setName] = useState("Home Assistant");
  const [scopes, setScopes] = useState<string[]>(DEFAULT_SCOPES);
  const [expiry, setExpiry] = useState("never");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<HomeAssistantTokenCreated | null>(null);
  const submitting = useRef(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting.current || !name.trim()) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    setSecret(null);
    try {
      const created = await createHomeAssistantToken(accessToken, householdId, {
        name: name.trim(),
        scopes: normalizeScopes(scopes, canWrite),
        expires_in_days: EXPIRY_OPTIONS.find((option) => option.value === expiry)?.days ?? null,
      });
      setSecret(created);
      void queryClient.invalidateQueries({ queryKey: ["home-assistant", "tokens", householdId] });
    } catch (cause) {
      setError(errorText(cause, "Der Zugang konnte nicht erstellt werden."));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="card ha-card">
      <StepHeading number={1}>Zugang erstellen</StepHeading>
      <p className="card-body">
        Home Assistant bekommt einen eigenen Zugangsschlüssel. Er gilt nur für diesen Haushalt,
        handelt mit deinen Rechten und darf nur, was du hier ankreuzt.
        {setup ? ` Deine Rolle: ${ROLE_LABELS[setup.role] ?? setup.role}.` : ""}
      </p>
      <form className="ha-form" onSubmit={(event) => void submit(event)}>
        <div className="ha-form-row">
          <div className="ha-field">
            <label className="ha-label" htmlFor={nameId}>
              Name des Zugangs
            </label>
            <input
              id={nameId}
              className="form-input"
              value={name}
              maxLength={80}
              required
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="ha-field">
            <label className="ha-label" htmlFor={expiryId}>
              Gültigkeit
            </label>
            <select
              id={expiryId}
              className="form-input"
              value={expiry}
              disabled={busy}
              onChange={(event) => setExpiry(event.target.value)}
            >
              {EXPIRY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        <ScopePicker value={scopes} onChange={setScopes} canWrite={canWrite} disabled={busy} />
        <div className="ha-actions">
          <button type="submit" className="btn-primary" disabled={busy || !name.trim()}>
            {busy ? "Erstelle …" : "Zugangsschlüssel erstellen"}
          </button>
        </div>
        {error && (
          <p className="ha-error" role="alert">
            {error}
          </p>
        )}
      </form>
      {secret && (
        <SecretBox secret={secret} householdId={householdId} onHide={() => setSecret(null)} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Schritt 2: Integration installieren
// ---------------------------------------------------------------------------

function initialAddress(): string {
  return typeof window !== "undefined" ? window.location.origin : "";
}

function InstallCard({
  setup,
  householdId,
  accessToken,
}: {
  setup: HomeAssistantSetupInfo | undefined;
  householdId: string;
  accessToken: string;
}) {
  const addressId = useId();
  const [address, setAddress] = useState(initialAddress);
  const check = checkBaseAddress(address);
  const { copied, copy } = useCopyFeedback();

  const download = useMutation({
    mutationFn: () => downloadHomeAssistantPackage(accessToken, householdId),
    onSuccess: ({ blob, filename }) => saveBlob(blob, filename),
  });

  return (
    <div className="card ha-card">
      <StepHeading number={2}>Integration in Home Assistant installieren</StepHeading>
      <p className="card-body">
        Die Integration ist eine Erweiterung für Home Assistant. Das Paket enthält keine Daten und
        keinen Schlüssel.
      </p>
      <div className="ha-download">
        <div>
          <strong>Installationspaket</strong>
          <p className="ha-hint">
            wosmeigeld für Home Assistant
            {setup?.integration_version ? `, Version ${setup.integration_version}` : ""} – mit
            Automations-Vorlagen und Dashboard.
          </p>
        </div>
        <button
          type="button"
          className="btn-primary"
          onClick={() => download.mutate()}
          disabled={download.isPending}
        >
          {download.isPending ? "Lädt …" : "Paket herunterladen"}
        </button>
      </div>
      {download.isError && (
        <p className="ha-error" role="alert">
          {errorText(download.error, "Das Paket konnte nicht geladen werden.")}
        </p>
      )}
      <ol className="ha-install-steps">
        <li>
          ZIP-Datei im <strong>Konfigurationsverzeichnis von Home Assistant</strong> entpacken
          (dort, wo <code>configuration.yaml</code> liegt). Danach gibt es den Ordner{" "}
          <code>custom_components/wosmeigeld</code>.
        </li>
        <li>Home Assistant neu starten.</li>
        <li>
          <strong>Einstellungen → Geräte & Dienste → Integration hinzufügen</strong> und nach{" "}
          <strong>wosmeigeld</strong> suchen.
        </li>
        <li>Die Adresse unten und den Zugangsschlüssel aus Schritt 1 eintragen.</li>
        <li>Auswählen, welche Daten als Sensoren erscheinen sollen – fertig.</li>
      </ol>
      <div className="ha-field">
        <label className="ha-label" htmlFor={addressId}>
          Adresse von wosmeigeld für Home Assistant
        </label>
        <div className="ha-inline">
          <input
            id={addressId}
            className="form-input form-input--mono"
            type="url"
            inputMode="url"
            value={address}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setAddress(event.target.value)}
            aria-describedby={`${addressId}-hint`}
          />
          <button
            type="button"
            className="btn-secondary"
            disabled={!check.valid}
            onClick={() => check.origin && void copy("address", check.origin)}
          >
            {copied === "address" ? "Kopiert!" : "Kopieren"}
          </button>
        </div>
        <p id={`${addressId}-hint`} className="ha-hint">
          Nur Schema, Rechnername und ggf. Port – ohne <code>/v1</code> und ohne Schlüssel. Die
          Adresse muss von Home Assistant aus erreichbar sein, nicht nur von diesem Browser.
        </p>
      </div>
      <div aria-live="polite" className="ha-notes">
        {!check.valid && address.trim() !== "" && (
          <p className="ha-error">Bitte eine Adresse wie https://wosmeigeld.example angeben.</p>
        )}
        {check.valid && check.hasPath && (
          <p className="ha-note">
            Eingetragen wird nur <code>{check.origin}</code> – Pfade oder Parameter gehören nicht
            dazu.
          </p>
        )}
        {check.loopback && (
          <p className="ha-note">
            127.0.0.1/localhost funktioniert nur, wenn Home Assistant auf demselben Rechner läuft,
            z. B. im Host-Netz.
          </p>
        )}
        {check.insecure && (
          <p className="ha-note ha-note--warning">
            Ohne HTTPS gehen Schlüssel und Finanzdaten unverschlüsselt durchs Netz. Nur in einem
            vertrauenswürdigen Heimnetz verwenden; in Home Assistant muss HTTP ausdrücklich erlaubt
            werden.
          </p>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Schritt 3: Dashboard
// ---------------------------------------------------------------------------

function DashboardCard({
  tokens,
  householdId,
  accessToken,
}: {
  tokens: HomeAssistantToken[];
  householdId: string;
  accessToken: string;
}) {
  const prefixId = useId();
  const tokenId = useId();
  const chartsId = useId();
  const [prefix, setPrefix] = useState("wosmeigeld");
  const [selectedToken, setSelectedToken] = useState("");
  const [charts, setCharts] = useState<DashboardCharts>("builtin");
  const [message, setMessage] = useState<string | null>(null);
  const prefixValid = PREFIX_PATTERN.test(prefix);
  const activeTokens = tokens.filter((token) => token.status === "active");
  const tokenChoice = activeTokens.some((token) => token.id === selectedToken) ? selectedToken : "";

  const options = { prefix, tokenId: tokenChoice || null, charts };

  const download = useMutation({
    mutationFn: () => fetchHomeAssistantDashboard(accessToken, householdId, options),
    onSuccess: ({ text, filename }) => {
      saveBlob(new Blob([text], { type: "text/yaml;charset=utf-8" }), filename);
      setMessage(null);
    },
  });

  const copyYaml = useMutation({
    mutationFn: async () => {
      const { text } = await fetchHomeAssistantDashboard(accessToken, householdId, options);
      await navigator.clipboard.writeText(text);
    },
    onSuccess: () => setMessage("Dashboard-YAML kopiert."),
  });

  const error = download.error ?? copyYaml.error;

  return (
    <div className="card ha-card">
      <StepHeading number={3}>Dashboard übernehmen</StepHeading>
      <p className="card-body">
        Eine fertige Dashboard-Vorlage mit Kontoständen, Budgets, Zahlungen, Sparzielen und
        Diagrammen – passend zu den Konten und Budgets dieses Haushalts.
      </p>
      <div className="ha-form-row">
        <div className="ha-field">
          <label className="ha-label" htmlFor={prefixId}>
            Entitäts-Präfix
          </label>
          <input
            id={prefixId}
            className="form-input form-input--mono"
            value={prefix}
            maxLength={31}
            spellCheck={false}
            onChange={(event) => setPrefix(event.target.value.trim().toLowerCase())}
            aria-invalid={!prefixValid}
            aria-describedby={`${prefixId}-hint`}
          />
          <small id={`${prefixId}-hint`} className="ha-hint">
            Wie bei der Einrichtung in Home Assistant gewählt (Standard: wosmeigeld).
          </small>
        </div>
        <div className="ha-field">
          <label className="ha-label" htmlFor={tokenId}>
            Passend zu Zugang
          </label>
          <select
            id={tokenId}
            className="form-input"
            value={tokenChoice}
            onChange={(event) => setSelectedToken(event.target.value)}
          >
            <option value="">Alle Bereiche</option>
            {activeTokens.map((token) => (
              <option key={token.id} value={token.id}>
                {token.name}
              </option>
            ))}
          </select>
        </div>
        <div className="ha-field">
          <label className="ha-label" htmlFor={chartsId}>
            Diagramme
          </label>
          <select
            id={chartsId}
            className="form-input"
            value={charts}
            onChange={(event) => setCharts(event.target.value as DashboardCharts)}
          >
            <option value="builtin">Nur Standardkarten</option>
            <option value="apexcharts">Mit ApexCharts (HACS)</option>
          </select>
        </div>
      </div>
      {!prefixValid && (
        <p className="ha-error" role="alert">
          Das Präfix beginnt mit einem Kleinbuchstaben und enthält nur a–z, 0–9 und _.
        </p>
      )}
      {charts === "apexcharts" && (
        <p className="ha-note">
          Für die Prognose- und Verlaufsdiagramme muss in Home Assistant die Karte „ApexCharts Card“
          aus HACS installiert sein. Alle übrigen Karten sind Standardkarten.
        </p>
      )}
      <div className="ha-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={!prefixValid || download.isPending}
          onClick={() => download.mutate()}
        >
          {download.isPending ? "Lädt …" : "YAML herunterladen"}
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={!prefixValid || copyYaml.isPending}
          onClick={() => copyYaml.mutate()}
        >
          {copyYaml.isPending ? "Kopiere …" : "YAML kopieren"}
        </button>
      </div>
      <div aria-live="polite">
        {message && (
          <p className="ha-success" role="status">
            {message}
          </p>
        )}
        {error && (
          <p className="ha-error" role="alert">
            {errorText(error, "Die Vorlage konnte nicht geladen werden.")}
          </p>
        )}
      </div>
      <p className="ha-hint">
        In Home Assistant: <strong>Einstellungen → Dashboards → Dashboard hinzufügen → Neu</strong>{" "}
        öffnen, dann <strong>⋮ → Bearbeiten → ⋮ → Raw-Konfigurationseditor</strong> wählen, den
        Inhalt einfügen und speichern.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Schritt 4: Zugänge verwalten
// ---------------------------------------------------------------------------

const STATUS_BADGE_CLASS: Record<HomeAssistantToken["status"], string> = {
  active: "status-badge--positive",
  revoked: "status-badge--neutral",
  expired: "status-badge--warning",
  inactive: "status-badge--warning",
};

function EditScopesModal({
  token,
  canWrite,
  householdId,
  accessToken,
  onClose,
}: {
  token: HomeAssistantToken;
  canWrite: boolean;
  householdId: string;
  accessToken: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [scopes, setScopes] = useState<string[]>(normalizeScopes(token.scopes));
  const save = useMutation({
    mutationFn: () =>
      updateHomeAssistantToken(accessToken, householdId, token.id, {
        scopes: normalizeScopes(scopes, canWrite),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["home-assistant", "tokens", householdId] });
      onClose();
    },
  });

  return (
    <Modal title={`Berechtigungen: ${token.name}`} onClose={onClose} size="wide">
      <p className="ha-hint">
        Änderungen gelten sofort. Home Assistant übernimmt sie bei der nächsten Aktualisierung; neue
        Bereiche werden dort unter „Optionen“ der Integration zugeschaltet.
      </p>
      {!token.is_own && (
        <p className="ha-hint">
          Dieser Zugang gehört {token.user_label}. Du kannst Berechtigungen entziehen, aber keine
          hinzufügen – erweitern kann nur {token.user_label} selbst.
        </p>
      )}
      <ScopePicker
        value={scopes}
        onChange={setScopes}
        canWrite={canWrite}
        disabled={save.isPending}
        allowed={token.is_own ? undefined : token.scopes}
      />
      {save.isError && (
        <p className="ha-error" role="alert">
          {errorText(save.error, "Die Berechtigungen konnten nicht gespeichert werden.")}
        </p>
      )}
      <div className="ha-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? "Speichere …" : "Speichern"}
        </button>
        <button type="button" className="btn-secondary" onClick={onClose}>
          Abbrechen
        </button>
      </div>
    </Modal>
  );
}

function TokenRow({
  token,
  canWrite,
  householdId,
  accessToken,
}: {
  token: HomeAssistantToken;
  canWrite: boolean;
  householdId: string;
  accessToken: string;
}) {
  const queryClient = useQueryClient();
  const { dateFormat } = useHousehold();
  const renameId = useId();
  const [editing, setEditing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState(token.name);
  const [confirm, setConfirm] = useState<"revoke" | "delete" | null>(null);
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["home-assistant", "tokens", householdId] });

  const rename = useMutation({
    mutationFn: () =>
      updateHomeAssistantToken(accessToken, householdId, token.id, { name: newName.trim() }),
    onSuccess: () => {
      setRenaming(false);
      void invalidate();
    },
  });
  const revoke = useMutation({
    mutationFn: () => revokeHomeAssistantToken(accessToken, householdId, token.id),
    onSuccess: () => {
      setConfirm(null);
      void invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteHomeAssistantToken(accessToken, householdId, token.id),
    onSuccess: () => {
      setConfirm(null);
      void invalidate();
    },
  });

  const isActive = token.status === "active" || token.status === "inactive";
  const canRemove = token.status === "revoked" || token.status === "expired";
  const error = rename.error ?? revoke.error ?? remove.error;
  const restrictedScopes = token.scopes.filter((scope) => !token.effective_scopes.includes(scope));

  return (
    <li className="ha-token" data-testid={`ha-token-${token.id}`}>
      <div className="ha-token-head">
        {renaming ? (
          <form
            className="ha-inline"
            onSubmit={(event) => {
              event.preventDefault();
              if (newName.trim()) rename.mutate();
            }}
          >
            <label className="visually-hidden-ha" htmlFor={renameId}>
              Neuer Name
            </label>
            <input
              id={renameId}
              className="form-input"
              value={newName}
              maxLength={80}
              autoFocus
              onChange={(event) => setNewName(event.target.value)}
            />
            <button
              type="submit"
              className="btn-primary"
              disabled={!newName.trim() || rename.isPending}
            >
              Speichern
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setRenaming(false);
                setNewName(token.name);
              }}
            >
              Abbrechen
            </button>
          </form>
        ) : (
          <strong className="ha-token-name">{token.name}</strong>
        )}
        <span className={`status-badge ${STATUS_BADGE_CLASS[token.status]}`}>
          {STATUS_LABELS[token.status]}
        </span>
        <code className="ha-token-hint" title="Ende des Schlüssels">
          …{token.token_hint}
        </code>
      </div>
      <dl className="ha-token-meta">
        {!token.is_own && (
          <div>
            <dt>Gehört</dt>
            <dd>{token.user_label}</dd>
          </div>
        )}
        <div>
          <dt>Erstellt</dt>
          <dd>{formatDate(token.created_at, dateFormat)}</dd>
        </div>
        <div>
          <dt>Zuletzt verbunden</dt>
          <dd>
            {token.last_used_at ? (
              <span title={formatDateTime(token.last_used_at, dateFormat)}>
                {formatRelativeTime(token.last_used_at)}
                {token.last_client ? ` · ${token.last_client}` : ""}
              </span>
            ) : (
              "noch nie"
            )}
          </dd>
        </div>
        <div>
          <dt>Gültig bis</dt>
          <dd>{token.expires_at ? formatDate(token.expires_at, dateFormat) : "unbegrenzt"}</dd>
        </div>
      </dl>
      <ScopeChips scopes={token.scopes} />
      {token.status === "inactive" && (
        <p className="ha-note ha-note--warning">
          Die Person, zu der dieser Zugang gehört, ist kein aktives Mitglied mehr. Er funktioniert
          deshalb nicht; am besten widerrufen.
        </p>
      )}
      {restrictedScopes.length > 0 && token.status === "active" && (
        <p className="ha-note">
          Derzeit nicht wirksam (Rolle ohne Schreibrecht):{" "}
          {restrictedScopes.map((scope) => scopeLabel(scope)).join(", ")}
        </p>
      )}
      {confirm === null ? (
        <div className="ha-actions">
          {isActive && (
            <>
              <button type="button" className="btn-secondary" onClick={() => setEditing(true)}>
                Berechtigungen bearbeiten
              </button>
              {!renaming && (
                <button type="button" className="btn-secondary" onClick={() => setRenaming(true)}>
                  Umbenennen
                </button>
              )}
              <button type="button" className="btn-danger" onClick={() => setConfirm("revoke")}>
                Widerrufen
              </button>
            </>
          )}
          {canRemove && (
            <button type="button" className="btn-secondary" onClick={() => setConfirm("delete")}>
              Entfernen
            </button>
          )}
        </div>
      ) : (
        <div className="ha-confirm" role="group" aria-label="Bestätigung">
          <p>
            {confirm === "revoke"
              ? `„${token.name}“ wirklich widerrufen? Home Assistant verliert sofort den Zugriff; die Integration meldet dann, dass ein neuer Schlüssel nötig ist.`
              : `„${token.name}“ aus der Liste entfernen?`}
          </p>
          <div className="ha-actions">
            <button
              type="button"
              className="btn-danger"
              disabled={revoke.isPending || remove.isPending}
              onClick={() => (confirm === "revoke" ? revoke.mutate() : remove.mutate())}
            >
              {confirm === "revoke" ? "Ja, widerrufen" : "Ja, entfernen"}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setConfirm(null)}>
              Abbrechen
            </button>
          </div>
        </div>
      )}
      {error && (
        <p className="ha-error" role="alert">
          {errorText(error, "Die Aktion ist fehlgeschlagen.")}
        </p>
      )}
      {editing && (
        <EditScopesModal
          token={token}
          canWrite={canWrite}
          householdId={householdId}
          accessToken={accessToken}
          onClose={() => setEditing(false)}
        />
      )}
    </li>
  );
}

function TokenList({
  tokensQuery,
  isOwner,
  canWrite,
  householdId,
  accessToken,
}: {
  tokensQuery: UseQueryResult<HomeAssistantToken[]>;
  isOwner: boolean;
  canWrite: boolean;
  householdId: string;
  accessToken: string;
}) {
  const tokens = tokensQuery.data ?? [];
  return (
    <div className="card ha-card">
      <StepHeading number={4}>Zugänge verwalten</StepHeading>
      <p className="card-body">
        {isOwner
          ? "Als Besitzer siehst du alle Home-Assistant-Zugänge dieses Haushalts und kannst jeden widerrufen."
          : "Hier stehen deine Home-Assistant-Zugänge für diesen Haushalt."}
      </p>
      {tokensQuery.isPending ? (
        <p className="ha-hint">Zugänge werden geladen …</p>
      ) : tokensQuery.isError ? (
        <p className="ha-error" role="alert">
          {errorText(tokensQuery.error, "Die Zugänge konnten nicht geladen werden.")}
        </p>
      ) : tokens.length === 0 ? (
        <p className="ha-empty">
          Noch kein Zugang erstellt. Sobald Home Assistant verbunden ist, siehst du hier, wann es
          zuletzt Daten abgeholt hat.
        </p>
      ) : (
        <ul className="ha-token-list">
          {tokens.map((token) => (
            <TokenRow
              key={token.id}
              token={token}
              canWrite={canWrite}
              householdId={householdId}
              accessToken={accessToken}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Gesamtansicht
// ---------------------------------------------------------------------------

function roleHint(role: HouseholdRole): string | null {
  if (role === "viewer" || role === "child") {
    return `Du bist ${ROLE_LABELS[role]} in diesem Haushalt: Home Assistant kann lesen, aber keine Ausgaben oder Notizen erfassen.`;
  }
  return null;
}

export function HomeAssistantPanel() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  const enabled = Boolean(accessToken && selectedHouseholdId);

  const setupQuery = useQuery({
    queryKey: ["home-assistant", "setup", selectedHouseholdId],
    queryFn: () => getHomeAssistantSetup(accessToken!, selectedHouseholdId!),
    enabled,
  });
  const tokensQuery = useQuery({
    queryKey: ["home-assistant", "tokens", selectedHouseholdId],
    queryFn: () => listHomeAssistantTokens(accessToken!, selectedHouseholdId!),
    enabled,
  });

  if (!selectedHouseholdId || !accessToken) {
    return <p className="card-body">Kein Haushalt ausgewählt.</p>;
  }

  const fallbackRole = (selectedHousehold?.role ?? "viewer") as HouseholdRole;
  const role = setupQuery.data?.role ?? fallbackRole;
  const canWrite = setupQuery.data?.can_write ?? (role === "owner" || role === "editor");
  const isOwner = setupQuery.data?.is_owner ?? role === "owner";
  const hint = roleHint(role);

  return (
    <div className="ha-panel">
      <div className="card ha-card ha-intro">
        <h2 className="card-heading">Home Assistant verbinden</h2>
        <p className="card-body">
          Kontostände, Budgets, anstehende Zahlungen und Hinweise als Sensoren in Home Assistant –
          für Dashboards, Benachrichtigungen und Automationen. Auf Wunsch erfasst Home Assistant
          Ausgaben und Notizen oder fragt Thea. wosmeigeld überweist dabei nie Geld.
        </p>
        {hint && (
          <p className="ha-note" role="note">
            {hint}
          </p>
        )}
        {setupQuery.isError && (
          <p className="ha-error" role="alert">
            {errorText(setupQuery.error, "Die Einrichtungsdaten konnten nicht geladen werden.")}
          </p>
        )}
      </div>
      <TokenCreator
        setup={setupQuery.data}
        canWrite={canWrite}
        householdId={selectedHouseholdId}
        accessToken={accessToken}
      />
      <InstallCard
        setup={setupQuery.data}
        householdId={selectedHouseholdId}
        accessToken={accessToken}
      />
      <DashboardCard
        tokens={tokensQuery.data ?? []}
        householdId={selectedHouseholdId}
        accessToken={accessToken}
      />
      <TokenList
        tokensQuery={tokensQuery}
        isOwner={isOwner}
        canWrite={canWrite}
        householdId={selectedHouseholdId}
        accessToken={accessToken}
      />
    </div>
  );
}
