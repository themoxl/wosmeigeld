import * as DocumentPicker from "expo-document-picker";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { DOCUMENT_MIME_TYPES, pickedDocumentMime, uploadDocument } from "../api/documents";
import { documentQueryPrefix } from "../hooks/useHouseholdDocuments";
import type { AssistantScope } from "./useAssistantChat";

/** Hoechstens so viele Dokumente haengen an einer Frage (MAX_ATTACHMENTS der API). */
export const MAX_ATTACHMENTS = 5;

export type DraftAttachment = {
  key: string;
  name: string;
  state: "uploading" | "done" | "failed";
  documentId: string | null;
  title: string | null;
  error: string | null;
  /** gleicher Inhalt lag schon unter Dokumente (gemeldet, nicht zusammengefuehrt) */
  duplicate: boolean;
};

let attachmentCounter = 0;

/**
 * Anhaenge einer Frage an Thea (docs/THEA.md 4.10). Die gewaehlte Datei geht
 * sofort ueber denselben Upload wie im Dokumente-Tab ins Haushalts-DMS
 * (Eingang, Texterkennung auf dem Server); die Frage traegt danach nur die
 * Dokument-IDs. Entfernen nimmt den Anhang aus dem Entwurf - das Dokument
 * bleibt unter Dokumente. Ein Foto aufnehmen bietet die App hier nicht an:
 * dafuer fehlt ein Kamera-Modul in der App.
 */
export function useAttachments(scope: AssistantScope) {
  const client = useQueryClient();
  const [items, setItems] = useState<DraftAttachment[]>([]);
  const [picking, setPicking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const active = useRef(true);
  // Zaehlt auch Dateien, deren Zustand React noch nicht uebernommen hat.
  const count = useRef(0);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const patch = useCallback((key: string, next: Partial<DraftAttachment>) => {
    if (!active.current) return;
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...next } : item)));
  }, []);

  async function pick() {
    if (picking || count.current >= MAX_ATTACHMENTS) return;
    setPicking(true);
    setNotice(null);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: DOCUMENT_MIME_TYPES,
        multiple: true,
        // Wie im Dokumente-Tab: das Original bleibt beim Dateianbieter, keine
        // Kopie im App-Cache, kein Base64.
        copyToCacheDirectory: false,
        base64: false,
      });
      if (!active.current || result.canceled) return;
      const valid = result.assets.filter((asset) => pickedDocumentMime(asset));
      const accepted = valid.slice(0, Math.max(0, MAX_ATTACHMENTS - count.current));
      const messages: string[] = [];
      if (valid.length < result.assets.length) {
        messages.push("Nur PDF, JPEG und PNG lassen sich anhängen.");
      }
      if (accepted.length < valid.length) {
        messages.push(`Höchstens ${MAX_ATTACHMENTS} Dateien je Frage.`);
      }
      setNotice(messages.join(" ") || null);
      count.current += accepted.length;
      for (const file of accepted) {
        attachmentCounter += 1;
        const key = `attachment-${attachmentCounter}`;
        setItems((current) => [
          ...current,
          {
            key,
            name: file.name,
            state: "uploading",
            documentId: null,
            title: null,
            error: null,
            duplicate: false,
          },
        ]);
        Promise.resolve()
          .then(() => uploadDocument(scope, file))
          .then((uploaded) => {
            patch(key, {
              state: "done",
              documentId: uploaded.document.id,
              title: uploaded.document.title,
              duplicate: uploaded.duplicate,
            });
            void client.invalidateQueries({ queryKey: documentQueryPrefix(scope) });
          })
          .catch((error: unknown) => {
            patch(key, {
              state: "failed",
              error: error instanceof Error ? error.message : "Upload fehlgeschlagen.",
            });
          });
      }
    } catch {
      if (active.current) setNotice("Die Dateiauswahl konnte nicht geöffnet werden.");
    } finally {
      if (active.current) setPicking(false);
    }
  }

  function remove(key: string) {
    setItems((current) => {
      const next = current.filter((item) => item.key !== key);
      count.current = next.length;
      return next;
    });
  }

  function clear() {
    count.current = 0;
    setNotice(null);
    setItems([]);
  }

  return {
    items,
    documentIds: items
      .filter((item) => item.state === "done" && item.documentId)
      .map((item) => item.documentId as string),
    uploading: items.some((item) => item.state === "uploading"),
    full: items.length >= MAX_ATTACHMENTS,
    picking,
    notice,
    pick,
    remove,
    clear,
  };
}
