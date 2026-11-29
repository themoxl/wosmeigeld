import { useEffect, useEffectEvent, type RefObject } from "react";

const FOCUSABLE_SELECTOR = "button, [href], input, select, textarea, summary, [tabindex]";

function topModal() {
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'),
  ).reverse();
  // Bestätigungen liegen vor der Detailleiste, die Detailleiste vor Thea.
  return (
    dialogs.find((dialog) => !dialog.hasAttribute("data-side-panel")) ??
    dialogs.find((dialog) => dialog.dataset.sidePanel !== "thea") ??
    dialogs[0]
  );
}

export function useDialogFocus(
  panelRef: RefObject<HTMLElement | null>,
  onDismiss: () => void,
  { modal = true, preventScroll = false, active = true } = {},
) {
  const dismiss = useEffectEvent(onDismiss);
  const isModal = useEffectEvent(() => modal);

  useEffect(() => {
    const panel = panelRef.current;
    if (!active || !panel) return;

    const previousFocus = document.activeElement as HTMLElement | null;
    const top = topModal();
    if ((!top || top === panel) && !panel.contains(previousFocus)) panel.focus({ preventScroll });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.key !== "Escape" && event.key !== "Tab")) return;
      const top = topModal();
      const active = document.activeElement;
      if (isModal() ? top !== panel : top || !panel.contains(active)) return;

      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
        return;
      }
      if (event.key !== "Tab" || !isModal()) return;

      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (element) =>
          element.tabIndex >= 0 &&
          !element.matches(":disabled") &&
          !element.closest("[hidden], [inert]") &&
          (element.checkVisibility?.() ?? true),
      );
      const first = focusable[0] ?? panel;
      const last = focusable.at(-1) ?? panel;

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
      const active = document.activeElement;
      const top = topModal();
      if (
        previousFocus?.isConnected &&
        (!top || top === panel || top.contains(previousFocus)) &&
        (isModal() || active === document.body || panel.contains(active))
      ) {
        previousFocus.focus({ preventScroll });
      }
    };
  }, [active, panelRef, preventScroll]);

  // Auf schmalen Bildschirmen bleibt der Fokus im Dialog.
  useEffect(() => {
    const panel = panelRef.current;
    if (
      active &&
      modal &&
      preventScroll &&
      panel &&
      topModal() === panel &&
      !panel.contains(document.activeElement)
    ) {
      panel.focus({ preventScroll });
    }
  }, [active, modal, panelRef, preventScroll]);
}
