import { useEffect, useEffectEvent, useRef, type ReactNode } from "react";

// Kleiner wiederverwendbarer Dialog fuer Phase 2 (Split-Editor,
// Buchung bearbeiten, ...). Bewusst ohne <dialog>-Element, damit das
// Verhalten in jsdom-Tests ohne Polyfill funktioniert.
const FOCUSABLE_SELECTOR = "button, [href], input, select, textarea, summary, [tabindex]";
interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** "wide" fuer Dialoge mit Kategoriepicker - dessen Aufklappliste braucht
   *  spuerbar mehr Platz als die 520px des Standardpanels. "table" ist fuer
   *  breite, horizontal scrollbar bleibende Datentabellen gedacht. */
  size?: "default" | "wide" | "table";
  className?: string;
}

export function Modal({ title, onClose, children, size = "default", className }: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const dismiss = useEffectEvent(onClose);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;

    const previousFocus = document.activeElement as HTMLElement | null;
    if (!panel.contains(previousFocus)) panel.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== panel || event.defaultPrevented) return;

      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (element) =>
          element.tabIndex >= 0 &&
          !element.matches(":disabled") &&
          !element.closest("[hidden], [inert]") &&
          (element.checkVisibility?.() ?? true),
      );
      const first = focusable[0] ?? panel;
      const last = focusable.at(-1) ?? panel;
      const active = document.activeElement;

      if (
        active === panel ||
        !panel.contains(active) ||
        active === (event.shiftKey ? first : last)
      ) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        className={[
          "modal-panel",
          size === "default" ? "" : `modal-panel--${size}`,
          className ?? "",
        ]
          .filter(Boolean)
          .join(" ")}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        <div className="modal-header">
          <h2 className="modal-title">{title}</h2>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Schließen">
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
