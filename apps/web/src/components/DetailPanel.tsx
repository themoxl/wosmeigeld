import { useId, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "../hooks/useDialogFocus";
import "./detailPanel.css";

const MOBILE_QUERY = "(max-width: 1024px)";

function subscribe(listener: () => void) {
  const media = window.matchMedia?.(MOBILE_QUERY);
  media?.addEventListener("change", listener);
  return () => media?.removeEventListener("change", listener);
}

function isMobile() {
  return window.matchMedia?.(MOBILE_QUERY).matches ?? false;
}

interface DetailPanelProps {
  title: string;
  subtitle?: string;
  size?: "default" | "wide";
  className?: string;
  onClose: () => void;
  onBack?: () => void;
  backLabel?: string;
  children: ReactNode;
}

export function DetailPanel({
  title,
  subtitle,
  size = "default",
  className,
  onClose,
  onBack,
  backLabel = "Zurück zu den Buchungen",
  children,
}: DetailPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const hadBack = useRef(false);
  const titleId = useId();
  const subtitleId = useId();
  const modal = useSyncExternalStore(subscribe, isMobile, () => false);
  useDialogFocus(panelRef, onBack ?? onClose, { modal, preventScroll: true });
  const canGoBack = Boolean(onBack);

  useLayoutEffect(() => {
    if (canGoBack) {
      backRef.current?.focus({ preventScroll: true });
    } else if (hadBack.current && !panelRef.current?.contains(document.activeElement)) {
      panelRef.current?.focus({ preventScroll: true });
    }
    hadBack.current = canGoBack;
  }, [canGoBack, backLabel]);

  const panel = (
    <>
      {modal && <div className="detail-panel-backdrop" aria-hidden="true" onClick={onClose} />}
      <aside
        ref={panelRef}
        className={["detail-panel", size === "wide" && "detail-panel--wide", className]
          .filter(Boolean)
          .join(" ")}
        data-side-panel="true"
        role="dialog"
        aria-modal={modal || undefined}
        aria-labelledby={titleId}
        aria-describedby={subtitle ? subtitleId : undefined}
        tabIndex={-1}
      >
        <header className="detail-panel__header">
          <div>
            {onBack && (
              <button ref={backRef} type="button" className="detail-panel__back" onClick={onBack}>
                <span aria-hidden="true">← </span>
                {backLabel}
              </button>
            )}
            <h2 className="detail-panel__title" id={titleId}>
              {title}
            </h2>
            {subtitle && (
              <p className="detail-panel__subtitle" id={subtitleId}>
                {subtitle}
              </p>
            )}
          </div>
          <button
            className="detail-panel__close"
            type="button"
            onClick={onClose}
            aria-label="Schließen"
          >
            <span aria-hidden="true">×</span>
          </button>
        </header>
        <div className="detail-panel__body">{children}</div>
      </aside>
    </>
  );

  const target = document.getElementById("workspace-detail-panel");
  return target ? createPortal(panel, target) : panel;
}
