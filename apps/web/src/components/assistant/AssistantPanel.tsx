import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Link } from "react-router-dom";
import { useAssistantChats, useTheaStatus } from "../../hooks/useAssistant";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { useStoredState } from "../../hooks/useStoredState";
import { THEA_MOOD_TEXT, THEA_PANEL_ID } from "../../lib/assistantThea";
import { TheaGestalt } from "../thea/TheaGestalt";
import { TheaLinkContext, type TheaLinkBehavior } from "../thea/theaLinkContext";
import { AssistantChat } from "./AssistantChat";
import { AssistantChatMenu } from "./AssistantChatMenu";
import { TheaIcon } from "./TheaIcon";
import "./assistant.css";

interface AssistantPanelProps {
  /** null = neuer Chat */
  chatId: string | null;
  visible?: boolean;
  onSelectChat: (chatId: string | null) => void;
  onClose: () => void;
  suggestedQuestion?: string | null;
  onConsumeSuggestion?: () => void;
}

const MIN_WIDTH = 360;
const DEFAULT_WIDTH = 440;
const MENU_ID = "thea-chat-menu";
/** Abstand des schwebenden Fensters zum Rand, wenn es verschoben wurde. */
const EDGE = 8;
/** Erst ab so vielen Pixeln wird aus einem Klick ein Verschieben. */
const DRAG_THRESHOLD = 4;
type AssistantPresentation = "docked" | "floating";
type FloatPosition = { x: number; y: number };

/** Knoepfe, Verweise und das Aufklappfeld im Kopf verschieben nichts. */
function isControl(target: EventTarget | null) {
  return target instanceof Element && target.closest("button, a, input, select, .thea-popover");
}

/** Haelt das schwebende Fenster ganz im Bild. */
function clampPosition({ x, y }: FloatPosition, width: number, height: number): FloatPosition {
  return {
    x: Math.round(Math.min(Math.max(EDGE, x), Math.max(EDGE, window.innerWidth - width - EDGE))),
    y: Math.round(Math.min(Math.max(EDGE, y), Math.max(EDGE, window.innerHeight - height - EDGE))),
  };
}

function maxPanelWidth() {
  return Math.max(MIN_WIDTH, window.innerWidth - (window.innerWidth >= 1280 ? 760 : 32));
}

function clampWidth(width: number) {
  return Math.min(maxPanelWidth(), Math.max(MIN_WIDTH, width));
}

/** Gemerkte Stelle aus localStorage: nur zwei endliche Zahlen gelten. */
function validPosition(value: unknown): value is FloatPosition {
  if (!value || typeof value !== "object") return false;
  const { x, y } = value as Partial<FloatPosition>;
  return Number.isFinite(x) && Number.isFinite(y);
}

/** Bis hier liegt das Panel (fast) ueber der ganzen Seite: einem Verweis folgen schliesst es. */
const NARROW_QUERY = "(max-width: 1024px)";
const MOBILE_DOCK_QUERY = "(max-width: 540px)";

function subscribeToMobileDock(listener: () => void) {
  const media = window.matchMedia?.(MOBILE_DOCK_QUERY);
  media?.addEventListener("change", listener);
  return () => media?.removeEventListener("change", listener);
}

function isMobileDock() {
  return window.matchMedia?.(MOBILE_DOCK_QUERY).matches ?? false;
}

/**
 * Seitenpanel von Thea (docs/THEA.md), geoeffnet ueber die Thea-Pille oder
 * Alt+T. Ein Kopf in einer Zeile: Gestalt, offener Chat und Zustand, dazu
 * Symbolknoepfe fuer Verlauf, neuen Chat, Chatseite, Andocken/Loesen und
 * Einklappen. Schwebend laesst es sich am Kopf verschieben (Doppelklick
 * dockt wieder an); die Stelle bleibt gemerkt.
 * Liegt in Layout.tsx ausserhalb von <Outlet>, damit ein laufender Strom die
 * Navigation uebersteht. Ab 1280 px schiebt es den Inhalt zur Seite, darunter
 * liegt es darueber (Regeln in assistant.css).
 */
export function AssistantPanel({
  chatId,
  visible = true,
  onSelectChat,
  onClose,
  suggestedQuestion,
  onConsumeSuggestion,
}: AssistantPanelProps) {
  const chats = useAssistantChats(visible);
  const list = chats.data ?? [];
  const current = chatId ? list.find((chat) => chat.id === chatId) : undefined;
  // Wie im Kopf von Thea: oben steht der offene Chat, darunter ihr Zustand.
  const chatTitle = current?.title.trim() || "Thea";
  const pageHref = `/assistent?chat=${chatId ? encodeURIComponent(chatId) : "neu"}`;
  const [savedWidth, setSavedWidth] = useStoredState("assistant.panel.width", DEFAULT_WIDTH);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [presentation, setPresentation] = useStoredState<AssistantPresentation>(
    "assistant.panel.presentation",
    "docked",
  );
  const [savedPosition, setSavedPosition] = useStoredState<FloatPosition | null>(
    "assistant.panel.position",
    null,
  );
  const [dragPosition, setDragPosition] = useState<FloatPosition | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const floating = presentation === "floating";
  const mobile = useSyncExternalStore(subscribeToMobileDock, isMobileDock, () => false);
  const modal = mobile && !floating;
  const width = dragWidth ?? (Number.isFinite(savedWidth) ? savedWidth : DEFAULT_WIDTH);
  const position =
    floating && (dragPosition ?? (validPosition(savedPosition) ? savedPosition : null));
  const style = {
    "--assistant-panel-width": `${width}px`,
    ...(position ? { left: `${position.x}px`, top: `${position.y}px` } : {}),
  } as CSSProperties;
  const { mood } = useTheaStatus();
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const moveRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    offsetX: number;
    offsetY: number;
    width: number;
    height: number;
    last: FloatPosition | null;
  } | null>(null);
  useDialogFocus(panelRef, onClose, { active: visible, modal, preventScroll: true });

  const closeMenu = (focusTrigger: boolean) => {
    setMenuOpen(false);
    if (focusTrigger) menuButtonRef.current?.focus();
  };

  // Ein Klick neben das Aufklappfeld schliesst es (ohne den Fokus zu verschieben).
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !menuButtonRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menuOpen]);

  // Unsichtbar oder angedockt: das Aufklappfeld bleibt nicht offen haengen.
  if (menuOpen && !visible) setMenuOpen(false);

  // Kleineres Fenster: ein verschobenes schwebendes Fenster rueckt wieder ganz ins Bild.
  useEffect(() => {
    if (!visible || !floating || !validPosition(savedPosition)) return;
    const fit = () => {
      const rect = panelRef.current?.getBoundingClientRect();
      if (!rect) return;
      const next = clampPosition(savedPosition, rect.width, rect.height);
      if (next.x !== savedPosition.x || next.y !== savedPosition.y) setSavedPosition(next);
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [visible, floating, savedPosition, setSavedPosition]);

  const startMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!floating || event.button !== 0 || isControl(event.target)) return;
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    moveRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      height: rect.height,
      last: null,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const move = (event: ReactPointerEvent<HTMLElement>) => {
    const start = moveRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const distance = Math.hypot(event.clientX - start.startX, event.clientY - start.startY);
    if (!start.last && distance < DRAG_THRESHOLD) return;
    start.last = clampPosition(
      { x: event.clientX - start.offsetX, y: event.clientY - start.offsetY },
      start.width,
      start.height,
    );
    setDragPosition(start.last);
  };

  const endMove = () => {
    const last = moveRef.current?.last;
    moveRef.current = null;
    if (last) setSavedPosition(last);
    setDragPosition(null);
  };

  const cancelMove = () => {
    moveRef.current = null;
    setDragPosition(null);
  };

  // Geoeffnet (Pille, Alt+T, ?assistent=): Fokus ins Eingabefeld, sonst auf
  // den Titel - so landet die Tastatur dort, wo es weitergeht.
  useEffect(() => {
    if (!visible || (!suggestedQuestion && !panelRef.current?.contains(document.activeElement)))
      return;
    const input = panelRef.current?.querySelector<HTMLTextAreaElement>(
      ".assistant-composer__input:not(:disabled)",
    );
    (input ?? titleRef.current)?.focus();
  }, [visible, suggestedQuestion]);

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
      id={THEA_PANEL_ID}
      ref={panelRef}
      className={`assistant-panel assistant-panel--${floating ? "floating" : "docked"}${
        position ? " assistant-panel--placed" : ""
      }${dragPosition ? " assistant-panel--moving" : ""}`}
      aria-label="Thea"
      role={modal ? "dialog" : undefined}
      aria-modal={visible && modal ? true : undefined}
      data-side-panel={modal ? "thea" : undefined}
      tabIndex={-1}
      hidden={!visible}
      data-testid="assistant-panel"
      style={style}
    >
      {!floating && (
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
      <header
        className="assistant-panel__head"
        title={floating ? "Ziehen verschiebt Thea · Doppelklick: andocken" : undefined}
        onPointerDown={startMove}
        onPointerMove={move}
        onPointerUp={endMove}
        onPointerCancel={cancelMove}
        onDoubleClick={(event) => {
          if (floating && !isControl(event.target)) setPresentation("docked");
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !menuOpen) return;
          // Erst das Aufklappfeld schliessen, nicht gleich das ganze Panel.
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
        }}
      >
        <TheaGestalt mood={mood} size="head" decorative />
        <div className="thea-head__text">
          <h2 className="assistant-panel__title" ref={titleRef} tabIndex={-1} title={chatTitle}>
            {chatTitle}
          </h2>
          <span className="thea-head__status" data-mood={mood} data-testid="thea-head-status">
            {THEA_MOOD_TEXT[mood]}
          </span>
        </div>
        <div className="assistant-panel__actions">
          <button
            type="button"
            ref={menuButtonRef}
            className="thea-icon-btn"
            aria-label="Verlauf"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? MENU_ID : undefined}
            title="Frühere Chats"
            onClick={() => (menuOpen ? closeMenu(false) : setMenuOpen(true))}
          >
            <TheaIcon name="history" />
          </button>
          <button
            type="button"
            className="thea-icon-btn"
            aria-label="Neuer Chat"
            title="Neuer Chat"
            onClick={() => {
              closeMenu(false);
              onSelectChat(null);
            }}
            disabled={chatId === null}
          >
            <TheaIcon name="plus" />
          </button>
          <Link
            className="thea-icon-btn"
            to={pageHref}
            title="Groß öffnen – derselbe Chat auf der Chatseite"
            aria-label="Chatseite öffnen"
          >
            <TheaIcon name="expand" />
          </Link>
          <button
            type="button"
            className="thea-icon-btn"
            aria-label={floating ? "Andocken" : "Lösen"}
            title={
              floating ? "Andocken – rechts neben der Seite" : "Lösen – als schwebendes Fenster"
            }
            onClick={() => setPresentation(floating ? "docked" : "floating")}
          >
            <TheaIcon name={floating ? "dock" : "undock"} size={17} />
          </button>
          <button
            type="button"
            className="thea-icon-btn"
            onClick={onClose}
            aria-label="Thea schließen"
            title="Einklappen (Alt+T)"
          >
            <TheaIcon name="minus" />
          </button>
        </div>
        {menuOpen && (
          <div id={MENU_ID} ref={menuRef} className="assistant-panel__menu">
            <AssistantChatMenu
              chats={list}
              loading={chats.isPending}
              error={chats.isError ? chats.error.message : null}
              currentId={chatId}
              pageHref={pageHref}
              onSelect={(id) => {
                closeMenu(false);
                onSelectChat(id);
              }}
              onClose={closeMenu}
            />
          </div>
        )}
      </header>
      <TheaLinkContext.Provider value={linkBehavior}>
        <AssistantChat
          chatId={chatId}
          onChatCreated={(id) => onSelectChat(id)}
          suggestedQuestion={suggestedQuestion}
          onConsumeSuggestion={onConsumeSuggestion}
        />
      </TheaLinkContext.Provider>
    </aside>
  );
}
