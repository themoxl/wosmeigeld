import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { useAssistantChats, useTheaStatus } from "../../hooks/useAssistant";
import { useStoredState } from "../../hooks/useStoredState";
import { formatDateTimeShort } from "../../lib/assistantFormat";
import { THEA_MOOD_TEXT } from "../../lib/assistantThea";
import { TheaGestalt } from "../thea/TheaGestalt";
import { TheaLinkContext, type TheaLinkBehavior } from "../thea/theaLinkContext";
import { AssistantChat } from "./AssistantChat";
import "./assistant.css";

interface AssistantPanelProps {
  /** null = neuer Chat */
  chatId: string | null;
  onSelectChat: (chatId: string | null) => void;
  onClose: () => void;
}

const MIN_WIDTH = 360;
const DEFAULT_WIDTH = 440;

function maxPanelWidth() {
  return Math.max(MIN_WIDTH, window.innerWidth - (window.innerWidth >= 1280 ? 540 : 32));
}

function clampWidth(width: number) {
  return Math.min(maxPanelWidth(), Math.max(MIN_WIDTH, width));
}

/** Bis hier liegt das Panel (fast) ueber der ganzen Seite: einem Verweis folgen schliesst es. */
const NARROW_QUERY = "(max-width: 1024px)";

/**
 * Seitenpanel von Thea (docs/KI-FELD-SCHNITTSTELLE.md, "Oberflaeche";
 * docs/THEA.md). Kopf mit Gestalt und Zustand, geoeffnet ueber die Thea-Pille
 * oder Alt+T.
 * Liegt in Layout.tsx ausserhalb von <Outlet>, damit ein laufender Strom die
 * Navigation uebersteht. Ab 1280 px schiebt es den Inhalt zur Seite, darunter
 * liegt es darueber (Regeln in assistant.css).
 */
export function AssistantPanel({ chatId, onSelectChat, onClose }: AssistantPanelProps) {
  const chats = useAssistantChats();
  const list = chats.data ?? [];
  const knownSelection = chatId === null || list.some((chat) => chat.id === chatId);
  const [savedWidth, setSavedWidth] = useStoredState("assistant.panel.width", DEFAULT_WIDTH);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [wide, setWide] = useState(false);
  const width = dragWidth ?? (Number.isFinite(savedWidth) ? savedWidth : DEFAULT_WIDTH);
  const style = { "--assistant-panel-width": `${width}px` } as CSSProperties;
  const { mood } = useTheaStatus();
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  // Geoeffnet (Pille, Alt+T, ?assistent=): Fokus ins Eingabefeld, sonst auf
  // den Titel - so landet die Tastatur dort, wo es weitergeht.
  useEffect(() => {
    const input = panelRef.current?.querySelector<HTMLTextAreaElement>(
      ".assistant-composer__input:not(:disabled)",
    );
    (input ?? titleRef.current)?.focus();
  }, []);

  const linkBehavior = useMemo<TheaLinkBehavior>(
    () => ({
      onFollowLink: () => {
        if (typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches) {
          onClose();
        }
      },
    }),
    [onClose],
  );

  return (
    <aside
      ref={panelRef}
      className={`assistant-panel${wide ? " assistant-panel--wide" : ""}`}
      aria-label="Thea"
      data-testid="assistant-panel"
      style={style}
      onKeyDown={(event) => {
        // Escape schliesst das Feld - ausser in Eingaben, die es selbst nutzen
        // (Entwurf, Fokus der Verdichtung, Chatauswahl).
        const target = event.target as HTMLElement;
        if (event.key === "Escape" && !target.closest("input, textarea, select")) {
          if (wide) setWide(false);
          else onClose();
        }
      }}
    >
      {!wide && (
        <div
          className="assistant-panel__resize"
          role="separator"
          tabIndex={0}
          aria-label="Breite von Thea"
          aria-orientation="vertical"
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={maxPanelWidth()}
          aria-valuenow={clampWidth(width)}
          title="Ziehen oder Pfeiltasten verwenden"
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              setDragWidth(clampWidth(window.innerWidth - event.clientX));
            }
          }}
          onPointerUp={() => {
            if (dragWidth !== null) setSavedWidth(dragWidth);
            setDragWidth(null);
          }}
          onLostPointerCapture={() => setDragWidth(null)}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 80 : 24;
            const currentWidth = clampWidth(width);
            const widths: Record<string, number> = {
              ArrowLeft: currentWidth + step,
              ArrowRight: currentWidth - step,
              Home: MIN_WIDTH,
              End: maxPanelWidth(),
            };
            const next = widths[event.key];
            if (typeof next !== "number") return;
            event.preventDefault();
            setSavedWidth(clampWidth(next));
          }}
        />
      )}
      <header className="assistant-panel__head">
        <div className="thea-head">
          <TheaGestalt mood={mood} size="head" decorative />
          <div className="thea-head__text">
            <h2 className="assistant-panel__title" ref={titleRef} tabIndex={-1}>
              Thea
            </h2>
            <span className="thea-head__status" data-testid="thea-head-status">
              {THEA_MOOD_TEXT[mood]}
            </span>
          </div>
        </div>
        <div className="assistant-panel__actions">
          <button
            type="button"
            className="btn-secondary assistant-panel__wide-toggle"
            aria-pressed={wide}
            onClick={() => setWide((current) => !current)}
          >
            {wide ? "Seitenpanel" : "Breite Ansicht"}
          </button>
          <Link
            className="assistant-icon-btn"
            to={`/assistent?chat=${chatId ? encodeURIComponent(chatId) : "neu"}`}
            title="Chatseite mit Verlauf öffnen"
            aria-label="Chatseite öffnen"
            onClick={onClose}
          >
            ⤢
          </Link>
          <button
            type="button"
            className="assistant-icon-btn"
            onClick={onClose}
            aria-label="Thea schließen"
            title="Schließen"
          >
            ×
          </button>
        </div>
      </header>
      <div className="assistant-panel__chats">
        <select
          className="form-input assistant-panel__select"
          aria-label="Chat wählen"
          value={chatId ?? ""}
          onChange={(event) => onSelectChat(event.target.value || null)}
        >
          <option value="">Neuer Chat</option>
          {!knownSelection && chatId && <option value={chatId}>Aktueller Chat</option>}
          {list.map((chat) => (
            <option key={chat.id} value={chat.id}>
              {chat.title || "Ohne Titel"} ·{" "}
              {formatDateTimeShort(chat.last_message_at ?? chat.updated_at)}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => onSelectChat(null)}
          disabled={chatId === null}
        >
          Neuer Chat
        </button>
      </div>
      {chats.isError && (
        <p className="assistant-chat__error" role="alert">
          Chatliste nicht geladen: {chats.error.message}
        </p>
      )}
      <TheaLinkContext.Provider value={linkBehavior}>
        <AssistantChat chatId={chatId} onChatCreated={(id) => onSelectChat(id)} />
      </TheaLinkContext.Provider>
    </aside>
  );
}
