import { useState } from "react";
import { Link } from "react-router-dom";
import type { OpenPaymentSyncState } from "../../lib/openPaymentsApi";
import { formatRelativeTime } from "../../lib/relativeTime";
import { PAPERLESS_STATUS_BADGE, countText, errorText } from "./openPaymentText";

interface PaperlessStripProps {
  state: OpenPaymentSyncState;
  canEdit: boolean;
  onSync: () => Promise<void>;
}

/** Stand der Paperless-Anbindung über der Liste - und der Knopf "Jetzt abrufen". */
export function PaperlessStrip({ state, canEdit, onSync }: PaperlessStripProps) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);

  if (!state.connected) {
    return (
      <section className="open-payments-strip" aria-label="Paperless">
        <p>
          <strong>Paperless ist nicht verbunden.</strong> Rechnungen und Mahnungen aus Paperless
          landen hier automatisch, sobald die Verbindung eingerichtet ist.
        </p>
        <Link className="btn-secondary" to="/einstellungen?tab=paperless">
          Paperless verbinden
        </Link>
      </section>
    );
  }

  const badge = state.status ? PAPERLESS_STATUS_BADGE[state.status] : null;

  const sync = () => {
    setBusy(true);
    setMessage(null);
    onSync()
      .then(() =>
        setMessage({ text: "Abruf angestoßen – neue Dokumente erscheinen gleich.", ok: true }),
      )
      .catch((failure: unknown) =>
        setMessage({ text: errorText(failure, "Der Abruf ließ sich nicht starten."), ok: false }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <section className="open-payments-strip" aria-label="Paperless">
      <div className="open-payments-strip__main">
        <strong>Paperless</strong>
        {badge && (
          <span className={`status-badge status-badge--${badge.modifier}`}>{badge.label}</span>
        )}
        {!state.sync_enabled && (
          <span className="status-badge status-badge--neutral">Abruf ausgeschaltet</span>
        )}
        <span className="open-payments-strip__meta">
          {state.last_success_at
            ? `Zuletzt abgerufen ${formatRelativeTime(state.last_success_at)}`
            : "Noch nicht abgerufen"}
          {state.pending_count > 0 &&
            ` · ${countText(state.pending_count, "Dokument wartet", "Dokumente warten")} auf Prüfung`}
          {state.failed_count > 0 &&
            ` · ${countText(state.failed_count, "Prüfung", "Prüfungen")} fehlgeschlagen`}
        </span>
        {canEdit && (
          <button type="button" className="btn-secondary btn-inline" disabled={busy} onClick={sync}>
            {busy ? "Wird angestoßen …" : "Jetzt abrufen"}
          </button>
        )}
      </div>
      {state.status_message && (
        <p className="open-payments-strip__problem">{state.status_message}</p>
      )}
      {state.ai_note && <p className="open-payments-strip__note">{state.ai_note}</p>}
      {message && (
        <p
          className={message.ok ? "status-success" : "status-error"}
          role={message.ok ? "status" : "alert"}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}
