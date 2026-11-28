import { useId, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useFormatDate } from "../../hooks/useProfile";
import {
  DOC_TYPES,
  DOC_TYPE_LABEL,
  documentErrorMessage,
  documentsQueryKey,
  uploadDocument,
  type DocType,
  type EntityType,
  type HouseholdDocumentRef,
  type HouseholdDocumentUpload,
} from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";

type ItemState = "queued" | "uploading" | "done" | "failed";

interface UploadItem {
  key: string;
  name: string;
  state: ItemState;
  error: string | null;
  documentId: string | null;
  duplicates: HouseholdDocumentRef[];
}

const STATE_LABEL: Record<ItemState, string> = {
  queued: "Wartet",
  uploading: "Wird hochgeladen …",
  done: "Hochgeladen – wird gelesen",
  failed: "Fehlgeschlagen",
};

export interface DocumentUploadProps {
  /** Direkt verknuepfen (Vertragsdetail, Policendetail). */
  entity?: { type: EntityType; id: string; label?: string };
  onUploaded?: (result: HouseholdDocumentUpload) => void;
  onOpenDocument?: (documentId: string) => void;
  /** Schmale Fassung fuer Abschnitte in Detaildialogen. */
  compact?: boolean;
}

let uploadCounter = 0;

/**
 * Upload per Ziehen und Ablegen oder Dateiwahl. Die Dateien gehen nacheinander
 * hoch; die Liste darunter zeigt je Datei den Stand und meldet Dubletten
 * (gleicher Inhalt liegt schon im Haushalt - gemeldet, nicht zusammengefuehrt).
 */
export function DocumentUpload({
  entity,
  onUploaded,
  onOpenDocument,
  compact = false,
}: DocumentUploadProps) {
  const { token, householdId, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const { formatDate } = useFormatDate();
  const baseId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [docType, setDocType] = useState<DocType | "">("");
  const [items, setItems] = useState<UploadItem[]>([]);
  const [running, setRunning] = useState(false);

  if (!canEdit) return null;

  const patch = (key: string, next: Partial<UploadItem>) =>
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...next } : item)));

  const run = async (files: File[]) => {
    if (files.length === 0) return;
    const queued = files.map((file) => {
      uploadCounter += 1;
      return {
        key: `upload-${uploadCounter}`,
        name: file.name,
        state: "queued" as ItemState,
        error: null,
        documentId: null,
        duplicates: [],
      };
    });
    setItems((current) => [...current.filter((item) => item.state !== "done"), ...queued]);
    setRunning(true);
    for (const [index, file] of files.entries()) {
      const key = queued[index]?.key;
      if (!key) continue;
      patch(key, { state: "uploading" });
      try {
        const result = await uploadDocument(token, householdId, file, {
          docType: docType || null,
          entityType: entity?.type ?? null,
          entityId: entity?.id ?? null,
        });
        patch(key, {
          state: "done",
          documentId: result.document.id,
          duplicates: result.duplicate ? result.duplicates : [],
        });
        onUploaded?.(result);
      } catch (failure) {
        patch(key, { state: "failed", error: documentErrorMessage(failure) });
      }
    }
    setRunning(false);
    await queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
  };

  const onFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void run(files);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (running) return;
    void run(Array.from(event.dataTransfer.files ?? []));
  };

  const finished = items.filter((item) => item.state === "done" || item.state === "failed").length;

  return (
    <section
      className={compact ? "documents-upload documents-upload--compact" : "documents-upload"}
      aria-labelledby={`${baseId}-title`}
    >
      <h2 id={`${baseId}-title`} className={compact ? "documents-visually-hidden" : undefined}>
        Dokumente hochladen
      </h2>
      <div
        className={dragging ? "documents-dropzone documents-dropzone--active" : "documents-dropzone"}
        onDragEnter={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragOver={(event) => {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
      >
        <input
          ref={inputRef}
          id={`${baseId}-input`}
          className="documents-file-input"
          type="file"
          multiple
          accept=".pdf,application/pdf,image/jpeg,image/png"
          aria-label={
            entity
              ? `Dokument auswählen und mit ${entity.label ?? "diesem Objekt"} verknüpfen`
              : "Dokumente auswählen"
          }
          tabIndex={-1}
          onChange={onFiles}
          disabled={running}
        />
        <p className="documents-dropzone-lead">
          {compact ? "Datei hierher ziehen oder " : "Dateien hierher ziehen oder "}
          <button
            type="button"
            className="btn-secondary"
            onClick={() => inputRef.current?.click()}
            disabled={running}
          >
            {compact ? "Datei auswählen" : "Dateien auswählen"}
          </button>
        </p>
        <p className="documents-hint">
          PDF, JPEG oder PNG bis 25 MB.{" "}
          {entity
            ? "Das Dokument wird gleich verknüpft."
            : "Text, Typ und Felder liest der Server danach selbst."}
        </p>
        <label className="documents-inline-field">
          <span>Typ</span>
          <select
            className="form-input"
            value={docType}
            onChange={(event) => setDocType(event.target.value as DocType | "")}
            disabled={running}
          >
            <option value="">Automatisch erkennen</option>
            {DOC_TYPES.map((type) => (
              <option key={type} value={type}>
                {DOC_TYPE_LABEL[type]}
              </option>
            ))}
          </select>
        </label>
      </div>

      {items.length > 0 && (
        <div className="documents-upload-progress" role="status" aria-live="polite">
          <div className="documents-upload-progress-head">
            <progress
              value={finished}
              max={items.length}
              aria-label="Fortschritt des Uploads"
            />
            <span>
              {finished} von {items.length} {items.length === 1 ? "Datei" : "Dateien"} fertig
            </span>
            {!running && (
              <button type="button" className="documents-link-button" onClick={() => setItems([])}>
                Liste leeren
              </button>
            )}
          </div>
          <ul className="documents-upload-list">
            {items.map((item) => (
              <li key={item.key} className={`documents-upload-item documents-upload-item--${item.state}`}>
                <span className="documents-upload-name">{item.name}</span>
                <span className="documents-upload-state">{STATE_LABEL[item.state]}</span>
                {item.error && <span className="documents-upload-error">{item.error}</span>}
                {item.duplicates.length > 0 && (
                  <span className="documents-upload-duplicate">
                    Gleicher Inhalt liegt schon vor:{" "}
                    {item.duplicates.map((duplicate, index) => (
                      <span key={duplicate.id}>
                        {index > 0 ? ", " : ""}„{duplicate.title}“ vom{" "}
                        {formatDate(duplicate.created_at)}
                        {onOpenDocument && (
                          <>
                            {" "}
                            <button
                              type="button"
                              className="documents-link-button"
                              onClick={() => onOpenDocument(duplicate.id)}
                            >
                              ansehen
                            </button>
                          </>
                        )}
                      </span>
                    ))}
                    . Das neue Dokument wurde trotzdem angelegt.
                  </span>
                )}
                {item.state === "done" && item.documentId && onOpenDocument && (
                  <button
                    type="button"
                    className="documents-link-button"
                    onClick={() => onOpenDocument(item.documentId as string)}
                  >
                    Öffnen
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
