import { useEffect, useState } from "react";
import type { PdfBox } from "../../lib/pdfGeometry";

/**
 * Ausschnitt einer Seite um eine Fundstelle: nur der normierte Kasten
 * ([x0, y0, x1, y1] in 0..1 der Seite) mit etwas Rand, vergrößert und
 * markiert. Ein Klick zeigt die ganze Seite. Ohne Fundstelle steht da,
 * welche Seite es ist. Die Seite wird als Object-URL gezeigt und beim
 * Wechsel oder Verlassen wieder freigegeben.
 */

/** Rand um den Kasten, als Anteil der Seite. */
const MARGIN = 0.03;
/** Seitenverhältnis (Breite/Höhe), solange das Bild nicht geladen ist: A4 hochkant. */
const DEFAULT_ASPECT = 210 / 297;

export interface EvidenceCropProps {
  /** Überschrift mit Seite und Wert, z. B. "Foto S. 3: 500,00 €". */
  title: string;
  page: number;
  /** Fundstelle in Anteilen der Seite; null: unbekannt. */
  box: PdfBox | null;
  loadPage: (page: number) => Promise<Blob>;
  onShowPage: (page: number) => void;
  /** Diese Seite steht gerade im Betrachter. */
  active?: boolean;
}

/** Ausschnitt mit Rand, in Anteilen der Seite und auf die Seite begrenzt. */
function cropOf(box: PdfBox) {
  const [x0, y0, x1, y1] = box;
  const left = Math.max(Math.min(x0, x1) - MARGIN, 0);
  const top = Math.max(Math.min(y0, y1) - MARGIN, 0);
  const right = Math.min(Math.max(x0, x1) + MARGIN, 1);
  const bottom = Math.min(Math.max(y0, y1) + MARGIN, 1);
  return { left, top, width: Math.max(right - left, 0.01), height: Math.max(bottom - top, 0.01) };
}

const percent = (value: number) => `${(value * 100).toFixed(3)}%`;

export function EvidenceCrop({
  title,
  page,
  box,
  loadPage,
  onShowPage,
  active,
}: EvidenceCropProps) {
  const [image, setImage] = useState<{ page: number; url: string } | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  const [aspect, setAspect] = useState(DEFAULT_ASPECT);
  const hasBox = box !== null;

  useEffect(() => {
    if (!hasBox) return;
    let cancelled = false;
    let url: string | null = null;
    loadPage(page)
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setImage({ page, url });
      })
      .catch(() => {
        if (!cancelled) setFailed(page);
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [hasBox, page, loadPage]);

  const crop = box ? cropOf(box) : null;
  const shown = image && image.page === page ? image.url : null;

  return (
    <button
      type="button"
      className={active ? "reimbursement-crop is-active" : "reimbursement-crop"}
      onClick={() => onShowPage(page)}
    >
      <span className="reimbursement-crop-title">
        {title}
        {box ? " " : ""}
        {box && (
          <span className="reimbursement-matrix-visually-hidden">– ganze Seite anzeigen</span>
        )}
      </span>
      {box && crop ? (
        <span
          className="reimbursement-crop-frame"
          style={{ aspectRatio: `${crop.width * aspect} / ${crop.height}` }}
        >
          {shown ? (
            <img
              src={shown}
              alt=""
              style={{
                width: percent(1 / crop.width),
                left: percent(-crop.left / crop.width),
                top: percent(-crop.top / crop.height),
              }}
              onLoad={(event) => {
                const { naturalWidth, naturalHeight } = event.currentTarget;
                if (naturalWidth && naturalHeight) setAspect(naturalWidth / naturalHeight);
              }}
            />
          ) : (
            <span className="reimbursement-crop-loading">
              {failed === page ? "Ausschnitt nicht geladen" : "Ausschnitt wird geladen …"}
            </span>
          )}
          <span
            className="reimbursement-crop-mark"
            aria-hidden="true"
            style={{
              left: percent((Math.min(box[0], box[2]) - crop.left) / crop.width),
              top: percent((Math.min(box[1], box[3]) - crop.top) / crop.height),
              width: percent(Math.abs(box[2] - box[0]) / crop.width),
              height: percent(Math.abs(box[3] - box[1]) / crop.height),
            }}
          />
        </span>
      ) : (
        <span className="reimbursement-crop-unknown">
          Fundstelle unbekannt – Seite {page} anzeigen
        </span>
      )}
    </button>
  );
}
