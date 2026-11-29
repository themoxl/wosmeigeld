import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { useAssistantChat, useAssistantLiveRun, useTheaStatus } from "../../hooks/useAssistant";
import {
  THEA_MOOD_TEXT,
  THEA_PANEL_ID,
  THEA_SHORTCUT_LABEL,
  isTheaPage,
  isTheaShortcut,
} from "../../lib/assistantThea";
import { plural } from "../../lib/assistantFormat";
import { TheaGestalt } from "./TheaGestalt";
import "./thea.css";

interface TheaPillProps {
  /** Seitenpanel offen? Dann steht die Pille nicht da (das Panel hat Kopf und ×). */
  open: boolean;
  panelMounted?: boolean;
  showButton?: boolean;
  onToggle: () => void;
}

/**
 * Haelt den Strom des vordersten aktiven Laufs, auch wenn das Panel zu ist -
 * so weiss die Pille, wann Thea fertig ist und ob eine Karte wartet. Gleicher
 * Strom wie im Panel (Register mit Referenzzaehlung in useAssistant.ts).
 */
function TheaRunWatcher({ chatId, runId }: { chatId: string; runId: string }) {
  useAssistantChat(chatId, { background: true });
  useAssistantLiveRun(chatId, runId, true);
  return null;
}

/**
 * Thea-Pille unten rechts (docs/THEA.md, Oberflaeche): kleine Gestalt und
 * "Thea", oeffnet das Seitenpanel; Alt+T oeffnet und schliesst es von
 * ueberall. Ersetzt die frueheren Knoepfe "KI fragen" in Seitenleiste und
 * mobiler Kopfzeile. Auf der Seite /assistent und bei offenem Panel steht
 * sie nicht da; der Zustand wird trotzdem angesagt (aria-live).
 */
export function TheaPill({
  open,
  panelMounted = false,
  showButton = true,
  onToggle,
}: TheaPillProps) {
  const status = useTheaStatus();
  const { pathname } = useLocation();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const onPage = isTheaPage(pathname);
  const visible = showButton && !open && !onPage;
  const { mood } = status;
  const openCount = status.activity.openProposals;
  const activeRun = status.activity.activeRun;

  // Zustandswechsel ansagen - nicht den ersten Stand (waehrend des Renderns
  // uebernommen, kein Effekt, der Zustand nachzieht).
  const [seenMood, setSeenMood] = useState(mood);
  const [announcement, setAnnouncement] = useState("");
  if (mood !== seenMood) {
    setSeenMood(mood);
    setAnnouncement(THEA_MOOD_TEXT[mood]);
  }

  useEffect(() => {
    if (onPage) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        !isTheaShortcut(event) ||
        document.querySelector(`[role="dialog"][aria-modal="true"]:not(#${THEA_PANEL_ID})`)
      )
        return;
      event.preventDefault();
      onToggle();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onPage, onToggle]);

  // Panel zu und der Fokus ist mit ihm verschwunden: zurueck auf die Pille.
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current && !open) {
      const active = document.activeElement;
      if (
        !active ||
        active === document.body ||
        document.getElementById(THEA_PANEL_ID)?.contains(active)
      ) {
        buttonRef.current?.focus();
      }
    }
    wasOpen.current = open;
  }, [open]);

  const description = [
    THEA_MOOD_TEXT[mood],
    openCount > 0 ? plural(openCount, "offener Vorschlag", "offene Vorschläge") : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      {activeRun && (
        <TheaRunWatcher key={activeRun.runId} chatId={activeRun.chatId} runId={activeRun.runId} />
      )}
      {visible && (
        <button
          ref={buttonRef}
          type="button"
          className={`thea-pill thea-pill--${mood}`}
          onClick={onToggle}
          aria-expanded={false}
          aria-controls={panelMounted ? THEA_PANEL_ID : undefined}
          aria-keyshortcuts={THEA_SHORTCUT_LABEL}
          aria-describedby="thea-pill-status"
          title={`Thea öffnen (${THEA_SHORTCUT_LABEL}) – ${description}`}
          data-testid="assistant-toggle"
          data-mood={mood}
        >
          <TheaGestalt mood={mood} size="pill" decorative />
          <span className="thea-pill__name">Thea</span>
          {openCount > 0 && (
            <span className="thea-pill__badge" aria-hidden="true">
              {openCount}
            </span>
          )}
          <kbd className="thea-pill__key" aria-hidden="true">
            {THEA_SHORTCUT_LABEL}
          </kbd>
        </button>
      )}
      {visible && (
        <span id="thea-pill-status" className="thea-sr-only">
          {description}
        </span>
      )}
      <p className="thea-sr-only" aria-live="polite" data-testid="thea-announcement">
        {announcement}
      </p>
    </>
  );
}
