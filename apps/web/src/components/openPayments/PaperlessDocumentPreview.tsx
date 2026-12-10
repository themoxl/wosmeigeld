import { useEffect, useState } from "react";
import { useAuth } from "../../auth/AuthProvider";
import { useHousehold } from "../../household/HouseholdProvider";
import { fetchPaperlessDocumentFile } from "../../lib/paperlessApi";
import { errorText } from "./openPaymentText";

interface SettledFile {
  documentId: string;
  url: string | null;
  type: string;
  error: string | null;
}

/**
 * Hält genau eine Object-URL für das gerade gezeigte Dokument. Die Vorschau
 * braucht Anmeldung und Haushaltskopf, kann also nicht direkt als `src`
 * stehen; die URL wird beim Wechsel und beim Schließen wieder freigegeben.
 */
function usePaperlessFile(documentId: string) {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const [settled, setSettled] = useState<SettledFile | null>(null);

  useEffect(() => {
    if (!accessToken || !selectedHouseholdId) return;
    let objectUrl: string | null = null;
    let cancelled = false;
    fetchPaperlessDocumentFile(accessToken, selectedHouseholdId, documentId, "preview")
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setSettled({ documentId, url: objectUrl, type: blob.type, error: null });
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setSettled({
          documentId,
          url: null,
          type: "",
          error: errorText(failure, "Das Dokument konnte nicht geladen werden."),
        });
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [accessToken, selectedHouseholdId, documentId]);

  if (settled?.documentId !== documentId) {
    return { url: null, type: "", error: null, loading: true };
  }
  return { ...settled, loading: false };
}

interface PaperlessDocumentPreviewProps {
  /** ID des geprüften Dokuments in der App (OpenPayment.paperless.id). */
  documentId: string;
  title: string;
}

/** Das Paperless-Dokument neben den ausgelesenen Feldern: PDF im Rahmen, Bild als Bild. */
export function PaperlessDocumentPreview({ documentId, title }: PaperlessDocumentPreviewProps) {
  const file = usePaperlessFile(documentId);
  const type = file.type.split(";", 1)[0]?.trim().toLowerCase() ?? "";

  if (file.loading) {
    return (
      <p className="open-payments-preview open-payments-preview--state" role="status">
        Dokument wird geladen …
      </p>
    );
  }
  if (file.error || !file.url) {
    return (
      <p className="open-payments-preview open-payments-preview--state" role="alert">
        {file.error ?? "Das Dokument konnte nicht geladen werden."}
      </p>
    );
  }
  if (type === "application/pdf") {
    return <iframe className="open-payments-preview" src={file.url} title={`Dokument: ${title}`} />;
  }
  if (type.startsWith("image/") && type !== "image/svg+xml") {
    return (
      <img
        className="open-payments-preview open-payments-preview--image"
        src={file.url}
        alt={title}
      />
    );
  }
  return (
    <p className="open-payments-preview open-payments-preview--state">
      Für dieses Format gibt es hier keine Vorschau – bitte in Paperless öffnen.
    </p>
  );
}
