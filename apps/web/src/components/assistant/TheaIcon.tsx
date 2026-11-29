export type TheaIconName =
  "history" | "plus" | "expand" | "dock" | "undock" | "minus" | "sidebar" | "search" | "close";

/** Strichzeichnungen auf 24er-Raster, Farbe aus currentColor. */
const PATHS: Record<TheaIconName, string> = {
  history: "M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.8v3.4h3.4M12 8.2V12l2.6 1.7",
  plus: "M12 5.5v13M5.5 12h13",
  expand:
    "M13.5 4.5h6v6M19.5 4.5l-7.5 7.5M18 14v4.5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1H10",
  dock: "M4 5h16v14H4zM14.5 5v14M7 12h4.5M9.5 9.8l2.2 2.2-2.2 2.2",
  undock: "M4 5h16v14H4zM14.5 5v14M11.5 12H7M9.2 9.8 7 12l2.2 2.2",
  minus: "M5.5 12h13",
  sidebar: "M4 5h16v14H4zM9.5 5v14",
  search: "M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.2 15.2 20 20",
  close: "M6.5 6.5l11 11M17.5 6.5l-11 11",
};

interface TheaIconProps {
  name: TheaIconName;
  size?: number;
  className?: string;
}

/** Kleine Symbole fuer Kopf und Chatliste von Thea; immer mit Text im aria-label daneben. */
export function TheaIcon({ name, size = 16, className }: TheaIconProps) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
