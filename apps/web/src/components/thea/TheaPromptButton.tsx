import { useContext, type ReactNode } from "react";
import { TheaDraftContext } from "./theaDraftContext";
import "./thea.css";

export function TheaPromptButton({
  question,
  children,
  onBeforeOpen,
}: {
  question: string;
  children: ReactNode;
  onBeforeOpen?: () => void;
}) {
  const open = useContext(TheaDraftContext);
  if (!open) return null;

  return (
    <button
      type="button"
      className="btn-secondary thea-context-action"
      title="Frage an Thea vorbereiten – du entscheidest, ob du sie sendest"
      onClick={() => {
        onBeforeOpen?.();
        open(question);
      }}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 2.5 14.5 9l6.5 2.5-6.5 2.5L12 20.5 9.5 14 3 11.5 9.5 9 12 2.5ZM20 2.5v5M17.5 5h5" />
      </svg>
      {children}
    </button>
  );
}
