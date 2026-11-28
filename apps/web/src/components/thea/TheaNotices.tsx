import { Link } from "react-router-dom";
import { AI_SETTINGS_PATH } from "../../lib/aiReasons";
import { type TheaAvailabilityView, type TheaMood, theaOffHeadline } from "../../lib/assistantThea";
import { TheaGestalt } from "./TheaGestalt";
import "./thea.css";

/**
 * Statt des Eingabefelds, solange Thea aus bzw. nicht eingerichtet ist
 * (docs/THEA.md 4.6: disabled, not_configured). Die App bleibt ohne KI voll
 * benutzbar; hier steht nur, woran es liegt und wo man es einstellt.
 */
export function TheaOffNotice({ view }: { view: TheaAvailabilityView }) {
  return (
    <div className="thea-notice" role="status" data-testid="thea-off-notice">
      <p className="thea-notice__title">{theaOffHeadline(view)}</p>
      {view.message && <p className="thea-notice__text">{view.message}</p>}
      <p className="thea-notice__text">Alles andere in wosmeigeld funktioniert auch ohne KI.</p>
      <div className="thea-notice__actions">
        <Link className="btn-secondary thea-notice__link" to={AI_SETTINGS_PATH}>
          Zu den KI-Einstellungen
        </Link>
      </div>
    </div>
  );
}

/** Modellrechner nicht erreichbar (unreachable): fragen geht, antworten erst spaeter. */
export function TheaSleepNotice({
  view,
  onRetry,
  retrying,
}: {
  view: TheaAvailabilityView;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <div
      className="thea-notice thea-notice--schlaeft"
      role="status"
      data-testid="thea-sleep-notice"
    >
      <p className="thea-notice__title">Modellrechner nicht erreichbar</p>
      {view.message && <p className="thea-notice__text">{view.message}</p>}
      <div className="thea-notice__actions">
        <button type="button" className="btn-secondary" onClick={onRetry} disabled={retrying}>
          {retrying ? "prüft …" : "Erneut prüfen"}
        </button>
        <Link className="btn-secondary thea-notice__link" to={AI_SETTINGS_PATH}>
          KI-Einstellungen
        </Link>
      </div>
    </div>
  );
}

/** Dezentes Kennzeichen: Fragen und gelesene Daten verlassen das Heimnetz (local=false). */
export function TheaPrivacyLine({ view }: { view: TheaAvailabilityView }) {
  if (view.local !== false) return null;
  return (
    <p className="thea-privacy" data-testid="thea-privacy" title={view.message ?? undefined}>
      Fragen und gelesene Daten verlassen das Heimnetz
      {view.model ? ` (Modell ${view.model})` : ""}.
    </p>
  );
}

/** Leerer Chat: Thea in gross und ein Satz, was sie kann und was nicht. */
export function TheaWelcome({ mood }: { mood: TheaMood }) {
  return (
    <div className="thea-welcome" data-testid="thea-welcome">
      <TheaGestalt mood={mood} size="empty" decorative />
      <p className="thea-welcome__title">Hallo, ich bin Thea.</p>
      <p className="thea-welcome__text">
        Ich lese deine Buchungen, Verträge, Budgets, Erstattungen, Versicherungen und Fristen.
        Ändern kann ich nichts – Änderungen schlage ich als Karte vor, du entscheidest.
      </p>
    </div>
  );
}
