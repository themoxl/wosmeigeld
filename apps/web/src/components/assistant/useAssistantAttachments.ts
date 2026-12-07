import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { MAX_ASSISTANT_ATTACHMENTS } from "../../lib/assistantTypes";
import { documentErrorMessage, documentsQueryKey, uploadDocument } from "../../lib/documentsApi";
import { useDocumentsContext } from "../documents/useDocumentsContext";

export type DraftAttachmentState = "uploading" | "done" | "failed";

/** Ein Anhang im Entwurf: die Datei geht sofort ueber den normalen DMS-Upload hoch. */
export interface DraftAttachment {
  key: string;
  name: string;
  state: DraftAttachmentState;
  documentId: string | null;
  title: string | null;
  error: string | null;
  /** gleicher Inhalt lag schon unter Dokumente (gemeldet, nicht zusammengefuehrt) */
  duplicate: boolean;
}

let attachmentCounter = 0;

/**
 * Anhaenge einer Frage an Thea (docs/THEA.md 4.10). Jede Datei geht beim
 * Auswaehlen ueber POST /v1/documents ins Haushalts-DMS (Eingang, Texterkennung
 * im Worker) - es gibt keinen zweiten Upload-Weg. Die Frage traegt danach nur
 * die Dokument-IDs. Entfernen nimmt den Anhang aus dem Entwurf; das Dokument
 * bleibt unter Dokumente. Hochladen duerfen nur Owner und Editor.
 */
export function useAssistantAttachments() {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const [items, setItems] = useState<DraftAttachment[]>([]);
  // Zaehlt auch Dateien, deren Zustand React noch nicht uebernommen hat.
  const countRef = useRef(0);

  const patch = useCallback((key: string, next: Partial<DraftAttachment>) => {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...next } : item)));
  }, []);

  const add = useCallback(
    (files: File[]): string | null => {
      if (!canEdit || !enabled || files.length === 0) return null;
      const free = MAX_ASSISTANT_ATTACHMENTS - countRef.current;
      const accepted = files.slice(0, Math.max(0, free));
      const skipped = files.length - accepted.length;
      const queued = accepted.map((file) => {
        attachmentCounter += 1;
        return {
          file,
          item: {
            key: `attachment-${attachmentCounter}`,
            name: file.name,
            state: "uploading" as DraftAttachmentState,
            documentId: null,
            title: null,
            error: null,
            duplicate: false,
          },
        };
      });
      countRef.current += queued.length;
      setItems((current) => [...current, ...queued.map(({ item }) => item)]);
      for (const { file, item } of queued) {
        uploadDocument(token, householdId, file)
          .then((result) => {
            patch(item.key, {
              state: "done",
              documentId: result.document.id,
              title: result.document.title,
              duplicate: result.duplicate,
            });
            void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
          })
          .catch((failure: unknown) => {
            patch(item.key, { state: "failed", error: documentErrorMessage(failure) });
          });
      }
      return skipped > 0
        ? `Höchstens ${MAX_ASSISTANT_ATTACHMENTS} Dateien je Frage – ${skipped} nicht angehängt.`
        : null;
    },
    [canEdit, enabled, householdId, patch, queryClient, token],
  );

  const remove = useCallback((key: string) => {
    setItems((current) => {
      const next = current.filter((item) => item.key !== key);
      countRef.current = next.length;
      return next;
    });
  }, []);

  const clear = useCallback(() => {
    countRef.current = 0;
    setItems([]);
  }, []);

  const documentIds = items
    .filter((item) => item.state === "done" && item.documentId)
    .map((item) => item.documentId as string);

  return {
    items,
    documentIds,
    uploading: items.some((item) => item.state === "uploading"),
    full: items.length >= MAX_ASSISTANT_ATTACHMENTS,
    canAttach: canEdit && enabled,
    add,
    remove,
    clear,
  };
}

export type AssistantAttachmentsModel = ReturnType<typeof useAssistantAttachments>;
