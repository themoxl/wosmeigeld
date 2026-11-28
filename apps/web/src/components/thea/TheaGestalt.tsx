import { THEA_MOOD_TEXT, type TheaMood } from "../../lib/assistantThea";
import "./thea.css";

export type TheaGestaltSize = "pill" | "head" | "empty";

interface TheaGestaltProps {
  mood: TheaMood;
  size?: TheaGestaltSize;
  /** true = rein schmueckend (Text daneben sagt es schon) */
  decorative?: boolean;
  className?: string;
}

/**
 * Thea als kleine Gestalt: ein Kiesel mit Gesicht und einem Keimblatt (eigener
 * Entwurf fuer wosmeigeld). Farben kommen aus --ki (global.css, mit
 * Rueckfallwerten in thea.css) - so traegt jedes Design sie mit. Bewegung
 * nur per CSS; prefers-reduced-motion haelt alles an.
 *
 *   bereit    atmet, blinzelt ab und zu
 *   denkt     schaut nach oben, drei Punkte steigen auf
 *   wartet    haelt eine gestrichelte Karte (offener Vorschlag)
 *   schlaeft  Augen zu, "z" schwebt - Modellrechner nicht erreichbar
 *   aus       nur Umriss, ohne Farbe und Bewegung
 */
export function TheaGestalt({
  mood,
  size = "head",
  decorative = false,
  className,
}: TheaGestaltProps) {
  const label = THEA_MOOD_TEXT[mood];
  const classes = ["thea-gestalt", `thea-gestalt--${size}`, `thea-gestalt--${mood}`, className]
    .filter(Boolean)
    .join(" ");
  const asleep = mood === "schlaeft";
  const off = mood === "aus";
  return (
    <svg
      className={classes}
      viewBox="0 0 48 48"
      data-mood={mood}
      data-testid="thea-gestalt"
      focusable="false"
      {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
    >
      {!decorative && <title>{label}</title>}
      <ellipse className="thea-gestalt__shadow" cx="24" cy="43.5" rx="10" ry="1.6" />
      <g className="thea-gestalt__figure">
        <path
          className="thea-gestalt__sprout"
          d="M24 9c0-2.1.7-3.6 2-4.6"
          fill="none"
          strokeLinecap="round"
        />
        <path
          className="thea-gestalt__leaf"
          d="M25.8 4.6c1.7-2 4.6-2.4 6.5-1.3-.8 2.1-3.3 3.5-5.9 3.1z"
        />
        <path
          className="thea-gestalt__body"
          d="M24 8.5c8.6 0 14 7.6 14 17.2 0 9.2-5.9 15.3-14 15.3s-14-6.1-14-15.3C10 16.1 15.4 8.5 24 8.5z"
        />
        {!off && (
          <>
            <circle className="thea-gestalt__cheek" cx="16.4" cy="28.2" r="1.7" />
            <circle className="thea-gestalt__cheek" cx="31.6" cy="28.2" r="1.7" />
          </>
        )}
        <g className="thea-gestalt__face">
          {asleep ? (
            <>
              <path className="thea-gestalt__line" d="M17.4 23.4q2.1 1.6 4.2 0" />
              <path className="thea-gestalt__line" d="M26.4 23.4q2.1 1.6 4.2 0" />
              <circle className="thea-gestalt__ink" cx="24" cy="29.2" r="1.1" />
            </>
          ) : off ? (
            <>
              <path className="thea-gestalt__line" d="M17.8 23.5h3.4" />
              <path className="thea-gestalt__line" d="M26.8 23.5h3.4" />
            </>
          ) : (
            <>
              <g className="thea-gestalt__eyes">
                <ellipse className="thea-gestalt__ink" cx="19.5" cy="23" rx="1.9" ry="2.4" />
                <ellipse className="thea-gestalt__ink" cx="28.5" cy="23" rx="1.9" ry="2.4" />
              </g>
              {mood === "denkt" ? (
                <path className="thea-gestalt__line" d="M22.6 29.2h2.8" />
              ) : (
                <path className="thea-gestalt__line" d="M21.4 28.4q2.6 2.3 5.2 0" />
              )}
            </>
          )}
        </g>
      </g>
      {mood === "denkt" && (
        <g className="thea-gestalt__dots">
          <circle cx="37.6" cy="11.5" r="1.5" />
          <circle cx="41.2" cy="8.2" r="1.5" />
          <circle cx="44.6" cy="4.9" r="1.5" />
        </g>
      )}
      {mood === "wartet" && (
        <g className="thea-gestalt__card">
          <rect x="32.5" y="30.5" width="13" height="10" rx="1.8" />
          <path d="M35.2 34h7.6M35.2 37h4.6" />
        </g>
      )}
      {asleep && (
        <g className="thea-gestalt__zz">
          <path d="M35.5 9.5h3.6l-3.6 3.8h3.6" />
          <path d="M40.8 3.6h2.6l-2.6 2.8h2.6" />
        </g>
      )}
    </svg>
  );
}
