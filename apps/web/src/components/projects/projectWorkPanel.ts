import { createContext, useContext, useId, useState } from "react";

interface WorkPanels {
  active: string | null;
  open: (id: string) => void;
  close: (id: string) => void;
}

export const ProjectWorkPanelContext = createContext<WorkPanels | null>(null);

export function useProjectWorkPanelScope(key: string): WorkPanels {
  const [selection, setSelection] = useState({ key, id: null as string | null });
  if (selection.key !== key) setSelection({ key, id: null });
  return {
    active: selection.key === key ? selection.id : null,
    open: (id) => setSelection({ key, id }),
    close: (id) =>
      setSelection((current) =>
        current.key === key && current.id === id ? { key, id: null } : current,
      ),
  };
}

/** Auf einer Seite teilt sich jede Arbeitsmaske denselben Platz rechts. */
export function useProjectWorkPanel() {
  const scope = useContext(ProjectWorkPanelContext);
  const id = useId();
  const [localOpen, setLocalOpen] = useState(false);
  return {
    isOpen: scope ? scope.active === id : localOpen,
    otherOpen: Boolean(scope?.active && scope.active !== id),
    open: () => (scope ? scope.open(id) : setLocalOpen(true)),
    close: () => (scope ? scope.close(id) : setLocalOpen(false)),
  };
}
