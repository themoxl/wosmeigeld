import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent as ReactDragEvent,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useFormatDate } from "../../hooks/useProfile";
import { NavIcon } from "../NavIcon";
import {
  DOC_TYPES,
  DOC_TYPE_LABEL,
  addDocumentToCollection,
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
  /** Beim Upload in eine manuelle Akte die Originale dort referenzieren. */
  collection?: { id: string; name: string };
  onUploaded?: (result: HouseholdDocumentUpload) => void;
  onOpenDocument?: (documentId: string) => void;
  /** Schmale Fassung fuer Abschnitte in Detaildialogen. */
  compact?: boolean;
  /** In der Dokumentenablage ist die ganze Arbeitsfläche die Dropzone. */
  workspaceDropTarget?: RefObject<HTMLElement | null>;
}

let uploadCounter = 0;

/**
 * Upload per Ziehen und Ablegen oder Dateiwahl. Die Dateien gehen nacheinander
 * hoch; die Liste darunter zeigt je Datei den Stand und meldet Dubletten
 * (gleicher Inhalt liegt schon im Haushalt - gemeldet, nicht zusammengefuehrt).
 */
export function DocumentUpload({
  entity,
  collection,
  onUploaded,
  onOpenDocument,
  compact = false,
  workspaceDropTarget,
}: DocumentUploadProps) {
  const { token, householdId, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const { formatDate } = useFormatDate();
  const baseId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const commandRef = useRef<HTMLDivElement>(null);
  const optionsButtonRef = useRef<HTMLButtonElement>(null);
  const runningRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [docType, setDocType] = useState<DocType | "">("");
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [items, setItems] = useState<UploadItem[]>([]);
  const [running, setRunning] = useState(false);
  const workspace = Boolean(workspaceDropTarget);
  const entityType = entity?.type ?? null;
  const entityId = entity?.id ?? null;
  const collectionId = collection?.id ?? null;

  const patch = useCallback((key: string, next: Partial<UploadItem>) => {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...next } : item)));
  }, []);

  const run = useCallback(
    async (files: File[]) => {
      if (files.length === 0 || !canEdit || runningRef.current) return;
      runningRef.current = true;
      setOptionsOpen(false);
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
            entityType,
            entityId,
          });
          let collectionError: string | null = null;
          if (collectionId) {
            try {
              await addDocumentToCollection(token, householdId, collectionId, result.document.id);
            } catch (failure) {
              // Der eigentliche Upload war erfolgreich. Kein erneutes Hochladen nötig.
              collectionError = `Datei hochgeladen, aber nicht zur Akte hinzugefügt: ${documentErrorMessage(failure)}`;
            }
          }
          patch(key, {
            state: "done",
            documentId: result.document.id,
            duplicates: result.duplicate ? result.duplicates : [],
            error: collectionError,
          });
          onUploaded?.(result);
        } catch (failure) {
          patch(key, { state: "failed", error: documentErrorMessage(failure) });
        }
      }
      runningRef.current = false;
      setRunning(false);
      await queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
    },
    [
      canEdit,
      collectionId,
      docType,
      entityId,
      entityType,
      householdId,
      onUploaded,
      patch,
      queryClient,
      token,
    ],
  );

  useEffect(() => {
    const target = workspaceDropTarget?.current;
    if (!target || !canEdit) return;

    let depth = 0;
    const isFileDrag = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes("Files");
    const clearDrag = () => {
      depth = 0;
      setDragging(false);
    };
    const enter = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      depth += 1;
      if (!runningRef.current) setDragging(true);
    };
    const over = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = runningRef.current ? "none" : "copy";
    };
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const drop = (event: DragEvent) => {
      if (!isFileDrag(event) && !event.dataTransfer?.files.length) return;
      event.preventDefault();
      clearDrag();
      void run(Array.from(event.dataTransfer?.files ?? []));
    };
    target.addEventListener("dragenter", enter);
    target.addEventListener("dragover", over);
    target.addEventListener("dragleave", leave);
    target.addEventListener("drop", drop);
    window.addEventListener("dragend", clearDrag);
    return () => {
      target.removeEventListener("dragenter", enter);
      target.removeEventListener("dragover", over);
      target.removeEventListener("dragleave", leave);
      target.removeEventListener("drop", drop);
      window.removeEventListener("dragend", clearDrag);
    };
  }, [canEdit, run, workspaceDropTarget]);

  useEffect(() => {
    if (!workspace || !optionsOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (!commandRef.current?.contains(event.target as Node)) setOptionsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOptionsOpen(false);
      optionsButtonRef.current?.focus();
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [optionsOpen, workspace]);

  if (!canEdit) return null;

  const onFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void run(files);
  };

  const onDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (running) return;
    void run(Array.from(event.dataTransfer.files ?? []));
  };

  const finished = items.filter((item) => item.state === "done" || item.state === "failed").length;

  const fileInput = (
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
  );
  const typeControl = (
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
  );

  return (
    <section
      className={[
        "documents-upload",
        compact && "documents-upload--compact",
        workspace && "documents-upload--workspace",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-labelledby={`${baseId}-title`}
    >
      <h2
        id={`${baseId}-title`}
        className={compact || workspace ? "documents-visually-hidden" : undefined}
      >
        Dokumente hochladen
      </h2>
      {workspace ? (
        <div className="documents-upload-command" ref={commandRef}>
          {fileInput}
          <input
            ref={cameraInputRef}
            className="documents-file-input"
            type="file"
            accept="image/jpeg,image/png"
            capture="environment"
            aria-label="Dokumentfoto aufnehmen oder auswählen"
            tabIndex={-1}
            disabled={running}
            onChange={onFiles}
          />
          <button
            type="button"
            className="btn-primary documents-upload-primary"
            title={
              collection
                ? `Dateien in „${collection.name}“ hochladen`
                : "Dateien auswählen oder in die Dokumentenablage ziehen"
            }
            onClick={() => {
              setOptionsOpen(false);
              inputRef.current?.click();
            }}
            disabled={running}
          >
            <NavIcon name="upload" className="documents-icon" />{" "}
            {collection ? "In Akte hochladen" : "Hochladen"}
          </button>
          <button
            ref={optionsButtonRef}
            type="button"
            className="documents-upload-options-toggle"
            aria-label="Upload-Optionen"
            aria-expanded={optionsOpen}
            aria-controls={`${baseId}-options`}
            title="Upload-Optionen"
            onClick={() => setOptionsOpen((open) => !open)}
            disabled={running}
          >
            {docType && <span>{DOC_TYPE_LABEL[docType]}</span>}
            <svg
              className="documents-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          {optionsOpen && (
            <div className="documents-upload-options" id={`${baseId}-options`}>
              {typeControl}
              <button
                type="button"
                className="btn-secondary"
                disabled={running}
                onClick={() => {
                  setOptionsOpen(false);
                  cameraInputRef.current?.click();
                }}
              >
                Foto aufnehmen / wählen
              </button>
              <p className="documents-hint">PDF, JPEG oder PNG · max. 25 MB</p>
            </div>
          )}
        </div>
      ) : (
        <div
          className={
            dragging ? "documents-dropzone documents-dropzone--active" : "documents-dropzone"
          }
          onDragEnter={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragOver={(event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null))
              setDragging(false);
          }}
          onDrop={onDrop}
        >
          {fileInput}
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
          {typeControl}
        </div>
      )}
      {workspace && dragging && (
        <div className="documents-drop-overlay" aria-hidden="true">
          <div className="documents-drop-overlay__message">
            <NavIcon name="upload" className="documents-icon" />
            <strong>Dokumente hier ablegen</strong>
            <span>PDF, JPEG oder PNG · max. 25 MB</span>
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div className="documents-upload-progress" role="status" aria-live="polite">
          <div className="documents-upload-progress-head">
            <progress value={finished} max={items.length} aria-label="Fortschritt des Uploads" />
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
              <li
                key={item.key}
                className={`documents-upload-item documents-upload-item--${item.state}`}
              >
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
