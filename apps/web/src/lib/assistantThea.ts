// Zustand von Thea fuer Gestalt, Pille und Panel - rein und testbar.
//
// Verfuegbarkeit: GET /v1/ai/availability (docs/THEA.md 4.6, Hook
// useAIAvailability). Ein Fehler der Abfrage selbst (404 bei einem aelteren
// Server, Netz, unbekannte Form) ist KEIN KI-Zustand: dann "unknown" - die
// Oberflaeche bleibt bedienbar und behauptet nichts.

export type TheaAvailabilityState =
  "ready" | "not_configured" | "unreachable" | "disabled" | "unknown";

export interface TheaAvailabilityView {
  state: TheaAvailabilityState;
  /** Klartext des Servers samt Abhilfe; null bei "unknown" */
  message: string | null;
  /** true: Daten bleiben im Heimnetz; false: sie verlassen es; null: unbekannt */
  local: boolean | null;
  provider: string | null;
  model: string | null;
}

const KNOWN_STATES = new Set<TheaAvailabilityState>([
  "ready",
  "not_configured",
  "unreachable",
  "disabled",
]);

export const UNKNOWN_AVAILABILITY: TheaAvailabilityView = {
  state: "unknown",
  message: null,
  local: null,
  provider: null,
  model: null,
};

/** Antwort des Endpunkts -> Sicht; alles Unerwartete wird "unknown". */
export function normalizeAvailability(data: unknown): TheaAvailabilityView {
  if (!data || typeof data !== "object" || Array.isArray(data)) return UNKNOWN_AVAILABILITY;
  const record = data as Record<string, unknown>;
  const state = record.state;
  if (typeof state !== "string" || !KNOWN_STATES.has(state as TheaAvailabilityState)) {
    return UNKNOWN_AVAILABILITY;
  }
  return {
    state: state as TheaAvailabilityState,
    message: typeof record.message === "string" && record.message.trim() ? record.message : null,
    local: typeof record.local === "boolean" ? record.local : null,
    provider: typeof record.provider === "string" ? record.provider : null,
    model: typeof record.model === "string" ? record.model : null,
  };
}

/** Darf das Eingabefeld erscheinen? Nicht, solange Thea aus bzw. nicht eingerichtet ist. */
export function canAskThea(view: TheaAvailabilityView): boolean {
  return view.state !== "disabled" && view.state !== "not_configured";
}

/** Gestalt-Zustaende (components/thea/TheaGestalt.tsx) */
export type TheaMood = "bereit" | "denkt" | "wartet" | "schlaeft" | "aus";

export interface TheaMoodInput {
  availability: TheaAvailabilityView;
  /** Ein Lauf ist aktiv (wartet oder laeuft) */
  running: boolean;
  /** Offene Vorschlagskarten */
  openProposals: number;
}

/**
 * Reihenfolge: aus (KI aus/nicht eingerichtet) vor denkt (ein laufender Lauf
 * ist die frischeste Auskunft) vor schlaeft (Modellrechner nicht erreichbar)
 * vor wartet (offene Karte) vor bereit. "unknown" gilt als bereit - ohne
 * Auskunft wird nichts behauptet.
 */
export function deriveTheaMood({ availability, running, openProposals }: TheaMoodInput): TheaMood {
  if (availability.state === "disabled" || availability.state === "not_configured") return "aus";
  if (running) return "denkt";
  if (availability.state === "unreachable") return "schlaeft";
  if (openProposals > 0) return "wartet";
  return "bereit";
}

/** Kurzer Satz je Zustand - fuer aria-live, Tooltip und Bildbeschreibung. */
export const THEA_MOOD_TEXT: Record<TheaMood, string> = {
  bereit: "Thea ist bereit",
  denkt: "Thea denkt nach",
  wartet: "Thea wartet auf deine Entscheidung",
  schlaeft: "Thea schläft – Modellrechner nicht erreichbar",
  aus: "Thea ist aus",
};

/** Ueberschrift der Erklaerung im Panel, wenn das Eingabefeld fehlt. */
export function theaOffHeadline(view: TheaAvailabilityView): string {
  return view.state === "disabled"
    ? "Die KI ist in diesem Haushalt ausgeschaltet."
    : "Thea ist noch nicht eingerichtet.";
}

/** Tastenkuerzel der Pille */
export const THEA_SHORTCUT_LABEL = "Alt+T";
export const THEA_PANEL_ID = "thea-workspace";

export function isTheaPage(pathname: string): boolean {
  return pathname === "/assistent" || pathname.startsWith("/assistent/");
}

type ShortcutEvent = Pick<
  KeyboardEvent,
  "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "key" | "code" | "repeat" | "isComposing"
> & { target: EventTarget | null };

function isEditable(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== "string") return false;
  const element = target as HTMLElement;
  return (
    element.isContentEditable ||
    element.tagName === "INPUT" ||
    element.tagName === "TEXTAREA" ||
    element.tagName === "SELECT"
  );
}

/**
 * Alt+T oeffnet bzw. schliesst Thea. Strg, Meta und Umschalt duerfen nicht
 * mitgedrueckt sein (AltGr = Strg+Alt unter Windows). macOS tippt mit
 * Option+T ein Zeichen ("†"): dort zaehlt die physische Taste - aber nicht in
 * Eingabefeldern, damit niemandem ein Zeichen verloren geht.
 */
export function isTheaShortcut(event: ShortcutEvent): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (event.repeat || event.isComposing) return false;
  if (event.key === "t" || event.key === "T") return true;
  // Physische T-Taste nur, wenn sie kein anderer Buchstabe ist (Dvorak & Co.).
  return event.code === "KeyT" && !/^[a-z]$/i.test(event.key) && !isEditable(event.target);
}
