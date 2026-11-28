import { useEffect, useState } from "react";
import { displayedBox, type PdfBox } from "../../lib/pdfGeometry";
import "./evidenceViewer.css";

/**
 * Eine markierte Stelle auf der Seite. Die Box steht in Anteilen 0..1 der
 * UNGEDREHTEN Seite - dasselbe Fundstellenformat wie bei den
 * Gesundheitsbelegen (`field_evidence[feld].locations[*]`) und im
 * Haushalts-DMS (docs/THEA.md 4.4 und 4.5).
 */
export interface EvidenceHighlight {
  key: string;
  box: PdfBox;
  /** Zugaenglicher Name der Markierung, z. B. "Fundstelle: Anbieter". */
  label: string;
  /** `ai`: KI-Vorschlag (gestrichelt), `confirmed`: bestaetigt (durchgezogen). */
  tone?: "default" | "ai" | "confirmed";
  active?: boolean;
}

export interface PageEvidenceViewerProps {
  pageCount: number;
  page: number;
  onPage: (page: number) => void;
  /** Laedt das Seitenbild. Muss je Dokument stabil sein (useCallback) - es
   *  ist Abhaengigkeit des Ladeeffekts. */
  loadPage: (page: number) => Promise<Blob>;
  /** Drehung der angezeigten Seite in Grad (0, 90, 180, 270). */
  rotation?: number;
  highlights?: EvidenceHighlight[];
  /** Bildlesung: die Markierung ist nur ungefaehr. */
  approximate?: boolean;
  imageAlt?: string;
  navLabel?: string;
  loadingText?: string;
  loadErrorText?: string;
  className?: string;
}

/**
 * Allgemeiner Seitenbetrachter mit Fundstellen-Markierung. Genutzt von der
 * Erstattungsseite (EvidencePageViewer, eine Fundstelle) und der
 * Dokumente-Seite (alle erkannten Felder einer Seite, das gewaehlte betont).
 */
export function PageEvidenceViewer({
  pageCount,
  page,
  onPage,
  loadPage,
  rotation = 0,
  highlights = [],
  approximate = false,
  imageAlt,
  navLabel = "Seiten",
  loadingText = "Seite wird geladen …",
  loadErrorText = "Die Seite konnte nicht geladen werden.",
  className,
}: PageEvidenceViewerProps) {
  const [image, setImage] = useState<{ page: number; url: string } | null>(null);
  const [error, setError] = useState<{ page: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    loadPage(page)
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setImage({ page, url });
        setError(null);
      })
      .catch(() => {
        if (!cancelled) setError({ page });
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [loadPage, page]);

  const visible = highlights
    .map((highlight) => ({ ...highlight, shown: displayedBox(highlight.box, rotation) }))
    .filter(({ shown: [x0, y0, x1, y1] }) => x1 > x0 && y1 > y0);
  const failed = error?.page === page;

  return (
    <div className={["evidence-viewer", className].filter(Boolean).join(" ")}>
      <nav aria-label={navLabel} className="evidence-viewer-nav">
        <button
          type="button"
          className="btn-secondary"
          disabled={page <= 1}
          onClick={() => onPage(page - 1)}
        >
          Vorherige Seite
        </button>
        <span>
          Seite {page} von {pageCount}
        </span>
        <button
          type="button"
          className="btn-secondary"
          disabled={page >= pageCount}
          onClick={() => onPage(page + 1)}
        >
          Nächste Seite
        </button>
      </nav>
      {failed && <p role="alert">{loadErrorText}</p>}
      {image?.page === page ? (
        <div className="evidence-viewer-sheet">
          <img src={image.url} alt={imageAlt ?? `Seite ${page}`} />
          {visible.map(({ key, label, tone = "default", active, shown: [x0, y0, x1, y1] }) => (
            <span
              key={key}
              className={[
                "evidence-viewer-highlight",
                `evidence-viewer-highlight--${tone}`,
                active ? "evidence-viewer-highlight--active" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              aria-label={label}
              data-active={active ? "true" : undefined}
              style={{
                left: `${x0 * 100}%`,
                top: `${y0 * 100}%`,
                width: `${(x1 - x0) * 100}%`,
                height: `${(y1 - y0) * 100}%`,
              }}
            />
          ))}
        </div>
      ) : (
        !failed && <p role="status">{loadingText}</p>
      )}
      {approximate && (
        <p className="evidence-viewer-note">
          Die Bildlesung markiert eine ungefähre Fundstelle. Bitte am Original prüfen.
        </p>
      )}
    </div>
  );
}
