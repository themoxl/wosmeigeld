import { PageEvidenceViewer } from "../documents/PageEvidenceViewer";

export interface FieldLocation {
  page_number: number;
  box: [number, number, number, number];
  method?: string;
}

/**
 * Eine Fundstelle eines Gesundheitsbelegs. Duenne Huelle um den allgemeinen
 * Seitenbetrachter, damit Erstattungsseite und Dokumente-Seite dieselbe
 * Darstellung und dasselbe Fundstellenformat teilen.
 */
export function EvidencePageViewer({
  pageCount,
  location,
  rotation,
  loadPage,
  onPage,
}: {
  pageCount: number;
  location: FieldLocation;
  rotation: number;
  loadPage: (page: number) => Promise<Blob>;
  onPage: (page: number) => void;
}) {
  return (
    <PageEvidenceViewer
      className="reimbursement-evidence-viewer"
      pageCount={pageCount}
      page={location.page_number}
      rotation={rotation}
      loadPage={loadPage}
      onPage={onPage}
      highlights={[{ key: "location", box: location.box, label: "Fundstelle im Original" }]}
      approximate={location.method?.startsWith("vision") ?? false}
      imageAlt={`PDF-Seite ${location.page_number}`}
      navLabel="PDF-Seiten"
      loadingText="PDF-Seite wird geladen …"
      loadErrorText="Die Seite konnte nicht geladen werden. Das Original lässt sich in einem neuen Tab öffnen."
    />
  );
}
