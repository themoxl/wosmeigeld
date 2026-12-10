import { useId, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import { useFormatDate } from "../../hooks/useProfile";
import { openPaymentsKey } from "../../lib/openPaymentsApi";
import {
  deletePaperlessConnection,
  getPaperlessOverview,
  paperlessDocumentsKey,
  paperlessOverviewKey,
  requestPaperlessSync,
  savePaperlessConnection,
  testPaperlessConnection,
  type PaperlessCheckScope,
  type PaperlessConnection,
  type PaperlessConnectionSaveInput,
  type PaperlessTestResult,
} from "../../lib/paperlessApi";
import { PAPERLESS_STATUS_BADGE, errorText } from "../openPayments/openPaymentText";
import "./paperlessSettings.css";

const SCOPE_LABELS: Record<PaperlessCheckScope, string> = {
  all: "Alle neuen Dokumente prüfen (empfohlen)",
  invoices: "Nur Dokumenttypen mit „Rechnung“",
};

const DEFAULT_TAG_OPEN = "offen";
const DEFAULT_TAG_PAID = "bezahlt";

/**
 * Einstellungen › Paperless: Rechnungen und Mahnungen aus Paperless-ngx
 * lesen lassen. Einrichten, ändern und entfernen darf nur der Owner - es ist
 * sein Paperless-Zugang. Einen Abruf anstoßen darf jedes Mitglied mit
 * Schreibrecht.
 */
export function PaperlessSettingsSection() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId, selectedHousehold } = useHousehold();
  const role = selectedHousehold?.role;
  const canWrite = role === "owner" || role === "editor";

  const overviewQuery = useQuery({
    queryKey: paperlessOverviewKey(selectedHouseholdId),
    queryFn: () => getPaperlessOverview(accessToken as string, selectedHouseholdId as string),
    enabled: Boolean(accessToken && selectedHouseholdId),
  });
  const overview = overviewQuery.data;
  const connection = overview?.connection ?? null;

  let body: ReactNode;
  if (overviewQuery.isPending) {
    body = <p role="status">Paperless-Verbindung wird geladen …</p>;
  } else if (overviewQuery.isError || !overview) {
    body = (
      <p role="alert" className="status-error">
        {errorText(overviewQuery.error, "Die Paperless-Verbindung konnte nicht geladen werden.")}
      </p>
    );
  } else {
    body = (
      <>
        {connection && <ConnectionStatus connection={connection} canWrite={canWrite} />}
        {overview.can_manage ? (
          <ConnectionForm connection={connection} />
        ) : connection ? (
          <ConnectionSummary connection={connection} />
        ) : (
          <p className="card-body">
            Noch keine Paperless-Verbindung eingerichtet. Einrichten kann sie nur der Owner.
          </p>
        )}
        {overview.can_manage && connection && <RemoveConnection />}
        <HelpList />
      </>
    );
  }

  return (
    <div className="paperless-settings" style={{ marginTop: "var(--space-4)" }}>
      <div className="card paperless-settings__stack">
        <h2 className="card-heading" style={{ margin: 0 }}>
          Paperless
        </h2>
        <p className="card-body">
          Neue Dokumente aus Paperless-ngx werden von der KI gelesen. Rechnungen, Mahnungen und
          Lastschriften landen unter <Link to="/zahlungen">Offene Zahlungen</Link> – bezahlt wird
          nichts automatisch.
        </p>
        {body}
      </div>
    </div>
  );
}

function useInvalidatePaperless() {
  const { selectedHouseholdId } = useHousehold();
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: paperlessOverviewKey(selectedHouseholdId) });
    void queryClient.invalidateQueries({ queryKey: openPaymentsKey(selectedHouseholdId) });
    void queryClient.invalidateQueries({ queryKey: paperlessDocumentsKey(selectedHouseholdId) });
  };
}

// ---------------------------------------------------------------------------
// Stand und "Jetzt abrufen"
// ---------------------------------------------------------------------------

function ConnectionStatus({
  connection,
  canWrite,
}: {
  connection: PaperlessConnection;
  canWrite: boolean;
}) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const { formatDateTime } = useFormatDate();
  const invalidate = useInvalidatePaperless();
  const sync = useMutation({
    mutationFn: () => requestPaperlessSync(accessToken as string, selectedHouseholdId as string),
    onSuccess: () => invalidate(),
  });
  const badge = PAPERLESS_STATUS_BADGE[connection.status];

  return (
    <div className="paperless-settings__status">
      <div className="paperless-settings__row">
        <span className={`status-badge status-badge--${badge.modifier}`}>{badge.label}</span>
        {!connection.sync_enabled && (
          <span className="status-badge status-badge--neutral">Abruf ausgeschaltet</span>
        )}
        <span className="paperless-settings__muted">
          {connection.last_success_at
            ? `Zuletzt erfolgreich abgerufen: ${formatDateTime(connection.last_success_at)}`
            : "Noch kein erfolgreicher Abruf"}
        </span>
      </div>
      {connection.status_message && (
        <p className="paperless-settings__problem">{connection.status_message}</p>
      )}
      <p className="paperless-settings__muted">
        {connection.documents_total} Dokumente geprüft · {connection.documents_pending} warten ·{" "}
        {connection.documents_failed} fehlgeschlagen
      </p>
      {canWrite && (
        <div className="paperless-settings__actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={sync.isPending}
            onClick={() => sync.mutate()}
          >
            {sync.isPending ? "Wird angestoßen …" : "Jetzt abrufen"}
          </button>
          {sync.isSuccess && (
            <span className="status-success" role="status">
              Abruf angestoßen.
            </span>
          )}
          {sync.isError && (
            <span className="status-error" role="alert">
              {errorText(sync.error, "Der Abruf ließ sich nicht starten.")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Formular (nur Owner)
// ---------------------------------------------------------------------------

function ConnectionForm({ connection }: { connection: PaperlessConnection | null }) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const invalidate = useInvalidatePaperless();
  const ids = useId();
  const [baseUrl, setBaseUrl] = useState(connection?.base_url ?? "");
  const [publicUrl, setPublicUrl] = useState(connection?.public_url ?? "");
  const [token, setToken] = useState("");
  const [syncEnabled, setSyncEnabled] = useState(connection?.sync_enabled ?? true);
  const [scope, setScope] = useState<PaperlessCheckScope>(connection?.check_scope ?? "all");
  const [importSince, setImportSince] = useState(connection?.import_since ?? "");
  const [writeTags, setWriteTags] = useState(connection?.write_tags ?? true);
  const [tagOpen, setTagOpen] = useState(connection?.tag_open_name ?? DEFAULT_TAG_OPEN);
  const [tagPaid, setTagPaid] = useState(connection?.tag_paid_name ?? DEFAULT_TAG_PAID);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [testResult, setTestResult] = useState<PaperlessTestResult | null>(null);

  const save = useMutation({
    mutationFn: (input: PaperlessConnectionSaveInput) =>
      savePaperlessConnection(accessToken as string, selectedHouseholdId as string, input),
    onSuccess: () => invalidate(),
  });
  const test = useMutation({
    mutationFn: () =>
      testPaperlessConnection(accessToken as string, selectedHouseholdId as string, {
        base_url: baseUrl.trim(),
        ...(token.trim() ? { token: token.trim() } : {}),
      }),
  });

  const runTest = () => {
    if (!baseUrl.trim()) {
      setTestResult({ ok: false, document_count: null, message: "Bitte die Adresse angeben." });
      return;
    }
    setTestResult(null);
    test.mutate(undefined, {
      onSuccess: (result) => setTestResult(result),
      onError: (failure) =>
        setTestResult({
          ok: false,
          document_count: null,
          message: errorText(failure, "Die Verbindung ließ sich nicht prüfen."),
        }),
    });
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (save.isPending) return;
    const url = baseUrl.trim();
    const secret = token.trim();
    const problem =
      (!url ? "Bitte die Adresse von Paperless angeben." : null) ??
      (!connection && !secret ? "Bitte den Paperless-Schlüssel eingeben." : null) ??
      (writeTags && (!tagOpen.trim() || !tagPaid.trim()) ? "Bitte beide Tag-Namen angeben." : null);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setSaved(false);
    const input: PaperlessConnectionSaveInput = {
      base_url: url,
      public_url: publicUrl.trim() || null,
      sync_enabled: syncEnabled,
      check_scope: scope,
      import_since: importSince || null,
      write_tags: writeTags,
      tag_open_name: tagOpen.trim() || DEFAULT_TAG_OPEN,
      tag_paid_name: tagPaid.trim() || DEFAULT_TAG_PAID,
    };
    // Leer heißt beim Ändern: der hinterlegte Schlüssel bleibt.
    if (secret) input.token = secret;
    save.mutate(input, {
      onSuccess: () => {
        setToken("");
        setSaved(true);
      },
      onError: (failure) =>
        setError(errorText(failure, "Die Verbindung konnte nicht gespeichert werden.")),
      // Der Schlüssel steht als Variable in der Mutation - danach weg damit.
      onSettled: () => save.reset(),
    });
  };

  const tokenHint = connection?.token_hint
    ? `hinterlegt (${connection.token_hint}) – leer lassen, um ihn zu behalten`
    : "In Paperless unter Profil › API-Schlüssel erzeugen.";

  return (
    <form
      className="paperless-settings__stack"
      onSubmit={submit}
      noValidate
      aria-label="Paperless-Verbindung"
    >
      <div className="paperless-settings__form">
        <div className="form-field paperless-settings__wide">
          <label className="form-label" htmlFor={`${ids}-url`}>
            Adresse
          </label>
          <input
            id={`${ids}-url`}
            className="form-input form-input--mono"
            type="text"
            inputMode="url"
            value={baseUrl}
            maxLength={300}
            placeholder="http://paperless:8000"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
          <span className="paperless-settings__muted">
            So, wie der Server dieser App Paperless erreicht.
          </span>
        </div>
        <div className="form-field paperless-settings__wide">
          <label className="form-label" htmlFor={`${ids}-public-url`}>
            Adresse im Browser (optional)
          </label>
          <input
            id={`${ids}-public-url`}
            className="form-input form-input--mono"
            type="text"
            inputMode="url"
            value={publicUrl}
            maxLength={300}
            placeholder="leer = wie oben"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setPublicUrl(event.target.value)}
          />
          <span className="paperless-settings__muted">
            Für „In Paperless öffnen“, falls der Browser Paperless unter einer anderen Adresse
            erreicht als der Server.
          </span>
        </div>
        <div className="form-field paperless-settings__wide">
          <label className="form-label" htmlFor={`${ids}-token`}>
            Schlüssel
          </label>
          <input
            id={`${ids}-token`}
            className="form-input form-input--mono"
            type="password"
            value={token}
            maxLength={300}
            autoComplete="new-password"
            spellCheck={false}
            aria-describedby={`${ids}-token-hint`}
            onChange={(event) => setToken(event.target.value)}
          />
          <span id={`${ids}-token-hint`} className="paperless-settings__muted">
            {tokenHint}
          </span>
        </div>
        <div className="paperless-settings__actions paperless-settings__wide">
          <button
            type="button"
            className="btn-secondary"
            disabled={test.isPending}
            onClick={runTest}
          >
            {test.isPending ? "Wird geprüft …" : "Verbindung testen"}
          </button>
          {testResult && (
            <span
              className={testResult.ok ? "status-success" : "status-error"}
              role={testResult.ok ? "status" : "alert"}
            >
              {testResult.message}
            </span>
          )}
        </div>

        <label className="paperless-settings__check paperless-settings__wide">
          <input
            type="checkbox"
            checked={syncEnabled}
            onChange={(event) => setSyncEnabled(event.target.checked)}
          />
          Abruf eingeschaltet
          <span className="paperless-settings__muted">
            – alle fünf Minuten nach neuen Dokumenten sehen
          </span>
        </label>

        <fieldset className="paperless-settings__choice paperless-settings__wide">
          <legend>Umfang</legend>
          {(Object.keys(SCOPE_LABELS) as PaperlessCheckScope[]).map((value) => (
            <label key={value} className="paperless-settings__check">
              <input
                type="radio"
                name={`${ids}-scope`}
                value={value}
                checked={scope === value}
                onChange={() => setScope(value)}
              />
              {SCOPE_LABELS[value]}
            </label>
          ))}
        </fieldset>

        <div className="form-field">
          <label className="form-label" htmlFor={`${ids}-since`}>
            Startdatum
          </label>
          <input
            id={`${ids}-since`}
            className="form-input"
            type="date"
            value={importSince}
            aria-describedby={`${ids}-since-hint`}
            onChange={(event) => setImportSince(event.target.value)}
          />
          <span id={`${ids}-since-hint`} className="paperless-settings__muted">
            Geprüft werden Dokumente, die ab diesem Tag in Paperless hinzugefügt wurden.
            {connection
              ? " Ein früherer Tag holt ältere Dokumente nach."
              : " Ohne Angabe: die letzten 30 Tage."}
          </span>
        </div>

        <fieldset className="paperless-settings__choice paperless-settings__wide">
          <legend>Tags zurückschreiben</legend>
          <label className="paperless-settings__check">
            <input
              type="checkbox"
              checked={writeTags}
              onChange={(event) => setWriteTags(event.target.checked)}
            />
            Tags in Paperless setzen (offen bzw. bezahlt)
          </label>
          <div className="paperless-settings__form">
            <div className="form-field">
              <label className="form-label" htmlFor={`${ids}-tag-open`}>
                Tag für offen
              </label>
              <input
                id={`${ids}-tag-open`}
                className="form-input"
                value={tagOpen}
                maxLength={60}
                disabled={!writeTags}
                onChange={(event) => setTagOpen(event.target.value)}
              />
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor={`${ids}-tag-paid`}>
                Tag für bezahlt
              </label>
              <input
                id={`${ids}-tag-paid`}
                className="form-input"
                value={tagPaid}
                maxLength={60}
                disabled={!writeTags}
                onChange={(event) => setTagPaid(event.target.value)}
              />
            </div>
          </div>
        </fieldset>
      </div>

      {error && (
        <p role="alert" className="status-error">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="status-success">
          Gespeichert – der Abruf startet gleich.
        </p>
      )}
      <div className="paperless-settings__actions">
        <button type="submit" className="btn-primary" disabled={save.isPending}>
          {save.isPending ? "Wird geprüft und gespeichert …" : "Speichern"}
        </button>
        <span className="paperless-settings__muted">
          Eine neue Adresse oder ein neuer Schlüssel wird vor dem Speichern geprüft.
        </span>
      </div>
    </form>
  );
}

/** Für Mitglieder ohne Owner-Recht: die Einstellungen nur zum Lesen. */
function ConnectionSummary({ connection }: { connection: PaperlessConnection }) {
  const { formatDate } = useFormatDate();
  return (
    <>
      <dl className="paperless-settings__summary">
        <div>
          <dt>Adresse</dt>
          <dd className="paperless-settings__mono">{connection.base_url}</dd>
        </div>
        {connection.public_url && (
          <div>
            <dt>Im Browser</dt>
            <dd className="paperless-settings__mono">{connection.public_url}</dd>
          </div>
        )}
        <div>
          <dt>Schlüssel</dt>
          <dd>{connection.token_hint ? `hinterlegt (${connection.token_hint})` : "keiner"}</dd>
        </div>
        <div>
          <dt>Abruf</dt>
          <dd>{connection.sync_enabled ? "eingeschaltet" : "ausgeschaltet"}</dd>
        </div>
        <div>
          <dt>Umfang</dt>
          <dd>{SCOPE_LABELS[connection.check_scope]}</dd>
        </div>
        <div>
          <dt>Startdatum</dt>
          <dd>{formatDate(connection.import_since)}</dd>
        </div>
        <div>
          <dt>Tags zurückschreiben</dt>
          <dd>
            {connection.write_tags
              ? `ja („${connection.tag_open_name}“, „${connection.tag_paid_name}“)`
              : "nein"}
          </dd>
        </div>
      </dl>
      <p className="card-body">Ändern kann die Verbindung nur der Owner.</p>
    </>
  );
}

function RemoveConnection() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const invalidate = useInvalidatePaperless();
  const [confirming, setConfirming] = useState(false);
  const remove = useMutation({
    mutationFn: () =>
      deletePaperlessConnection(accessToken as string, selectedHouseholdId as string),
    onSuccess: () => {
      setConfirming(false);
      invalidate();
    },
  });

  return (
    <div className="paperless-settings__remove">
      {confirming ? (
        <div className="paperless-settings__confirm" role="group" aria-label="Verbindung entfernen">
          <p>
            Verbindung wirklich entfernen? Der Schlüssel wird gelöscht und es werden keine neuen
            Dokumente mehr abgerufen. Geprüfte Dokumente und offene Zahlungen bleiben erhalten.
          </p>
          <div className="paperless-settings__actions">
            <button
              type="button"
              className="btn-danger"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending ? "Wird entfernt …" : "Ja, entfernen"}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setConfirming(false)}>
              Abbrechen
            </button>
          </div>
          {remove.isError && (
            <p role="alert" className="status-error">
              {errorText(remove.error, "Die Verbindung konnte nicht entfernt werden.")}
            </p>
          )}
        </div>
      ) : (
        <button type="button" className="btn-secondary" onClick={() => setConfirming(true)}>
          Verbindung entfernen
        </button>
      )}
    </div>
  );
}

function HelpList() {
  return (
    <ul className="paperless-settings__help">
      <li>In Paperless lässt sich unter Profil › API-Schlüssel ein Schlüssel erzeugen.</li>
      <li>
        Der Paperless-Benutzer muss Dokumente, Korrespondenten, Dokumenttypen und Tags sehen dürfen
        – fürs Zurückschreiben der Tags außerdem Dokumente ändern und Tags anlegen.
      </li>
      <li>Der Schlüssel liegt verschlüsselt auf diesem Server und wird nie wieder angezeigt.</li>
      <li>Die Dokumente bleiben in Paperless; die App liest sie nur und setzt höchstens Tags.</li>
    </ul>
  );
}
