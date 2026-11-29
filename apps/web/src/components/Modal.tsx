import { useRef, type ReactNode } from "react";
import { useDialogFocus } from "../hooks/useDialogFocus";

// Kleiner wiederverwendbarer Dialog (Split-Editor,
// Buchung bearbeiten, ...). Bewusst ohne <dialog>-Element, damit das
// Verhalten in jsdom-Tests ohne Polyfill funktioniert.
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
  useDialogFocus(panelRef, onClose);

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
