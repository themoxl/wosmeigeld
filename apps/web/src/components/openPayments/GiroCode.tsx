import { useMemo } from "react";
import { giroCodeMatrix, giroCodePayload, type GiroCodeInput } from "../../lib/giroCode";

/** Ruhezone um den Code in Modulen (Norm: mindestens 4). */
const QUIET = 4;

/**
 * GiroCode zum Abscannen mit der Banking-App ("Fotoüberweisung", "Zahlen mit
 * Code"). Immer dunkel auf hell, auch im dunklen Design: Kameras lesen
 * invertierte Codes schlecht.
 */
export function GiroCode(props: GiroCodeInput) {
  const payload = giroCodePayload(props);
  const matrix = useMemo(() => (payload ? giroCodeMatrix(payload) : null), [payload]);
  if (!payload || !matrix) return null;
  const size = matrix.length + QUIET * 2;
  const path = matrix
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + QUIET} ${y + QUIET}h1v1h-1z` : "")))
    .join("");
  return (
    <figure className="open-payments-girocode">
      <svg
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-label="GiroCode für diese Überweisung"
        shapeRendering="crispEdges"
      >
        <rect width={size} height={size} fill="#ffffff" />
        <path d={path} fill="#000000" />
      </svg>
      <figcaption>
        Mit der Banking-App scannen (Foto- bzw. QR-Überweisung). Betrag und Empfänger vor dem
        Freigeben prüfen.
      </figcaption>
    </figure>
  );
}
