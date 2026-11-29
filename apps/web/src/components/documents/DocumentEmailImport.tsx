import { useId, useState, type ChangeEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch } from "../../lib/api";
import { documentErrorMessage, documentsQueryKey } from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";

interface AttachmentPreview {
  index: number;
  filename: string;
  size_bytes: number;
  mime_type: string | null;
  supported: boolean;
  error: string | null;
}

interface EmailPreview {
  message_sha256: string;
  subject: string | null;
  message_date: string | null;
  attachments: AttachmentPreview[];
}

interface AttachmentResult {
  index: number;
  filename: string;
  status: "imported" | "duplicate" | "failed";
  document_id: string | null;
  error: string | null;
}

function emailError(error: unknown): string {
  const code = error instanceof ApiError ? error.detail : error;
  if (code === "document_email_too_large") return "Die E-Mail ist größer als 45 MB.";
  if (code === "document_email_invalid")
    return "Diese Datei konnte nicht als E-Mail gelesen werden.";
  if (code === "document_email_too_complex" || code === "document_email_too_many_attachments")
    return "Die E-Mail enthält zu viele oder zu tief verschachtelte Anhänge.";
  if (code === "document_email_preview_changed")
    return "Die E-Mail hat sich geändert. Bitte erneut auswählen.";
  if (code === "document_email_invalid_selection") return "Bitte gültige Anhänge auswählen.";
  if (code === "document_email_import_failed") return "Anhang konnte nicht importiert werden.";
  return documentErrorMessage(error);
}

function attachmentSize(bytes: number): string {
  return `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 }).format(bytes / 1024)} KB`;
}

/** A saved .eml is previewed first; only explicitly selected attachments enter the shared DMS. */
export function DocumentEmailImport({
  collectionId,
  collectionName,
  onOpenDocument,
}: {
  collectionId?: string | null;
  collectionName?: string | null;
  onOpenDocument: (id: string) => void;
}) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<EmailPreview | null>(null);
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [results, setResults] = useState<AttachmentResult[] | null>(null);
  const load = useMutation({
    mutationFn: (value: File) => {
      const form = new FormData();
      form.set("file", value, value.name);
      return apiFetch<EmailPreview>("/v1/documents/email-import/preview", {
        token,
        householdId,
        method: "POST",
        body: form,
      });
    },
    onSuccess: (data) => {
      setPreview(data);
      setSelected(
        new Set(data.attachments.filter((item) => item.supported).map((item) => item.index)),
      );
    },
  });
  const commit = useMutation({
    mutationFn: (command: { file: File; preview: EmailPreview; indices: number[] }) => {
      const form = new FormData();
      form.set("file", command.file, command.file.name);
      form.set("message_sha256", command.preview.message_sha256);
      form.set("attachment_indices", command.indices.join(","));
      if (collectionId) form.set("collection_id", collectionId);
      return apiFetch<{ attachments: AttachmentResult[] }>("/v1/documents/email-import/import", {
        token,
        householdId,
        method: "POST",
        body: form,
      });
    },
    onSuccess: (data) => {
      setResults(data.attachments);
      setFile(null);
      setPreview(null);
      setSelected(new Set());
      void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
    },
  });
  if (!enabled || !canEdit) return null;
  const busy = load.isPending || commit.isPending;
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = event.target.files?.[0];
    event.target.value = "";
    if (!chosen || busy) return;
    setFile(chosen);
    setPreview(null);
    setSelected(new Set());
    setResults(null);
    commit.reset();
    load.mutate(chosen);
  };

  return (
    <section className="documents-advanced-tool">
      <button
        className="btn-secondary"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        E-Mail-Anhänge
      </button>
      {open && (
        <div className="documents-advanced-panel" aria-label="E-Mail-Anhänge importieren">
          <p className="documents-muted">
            Gespeicherte E-Mail (.eml) auswählen. Nur ausgewählte PDF-, JPEG- und PNG-Anhänge werden
            importiert; kein Zugriff auf dein Postfach. Gesundheitsbelege gehören in die private
            Erstattungsablage.
          </p>
          {collectionName && <p className="documents-muted">Ziel: {collectionName}</p>}
          <label htmlFor={inputId}>E-Mail-Datei</label>
          <input
            id={inputId}
            type="file"
            accept=".eml,message/rfc822"
            onChange={choose}
            disabled={busy}
          />
          {load.isPending && <p role="status">Anhänge werden geprüft …</p>}
          {load.error && (
            <p role="alert" className="documents-error">
              {emailError(load.error)}
            </p>
          )}
          {preview && (
            <>
              <p>
                <strong>{preview.subject ?? "E-Mail ohne Betreff"}</strong>
                {preview.message_date && ` · ${preview.message_date}`}
              </p>
              {preview.attachments.length === 0 ? (
                <p>Keine Anhänge gefunden.</p>
              ) : (
                <fieldset disabled={busy} className="documents-email-attachments">
                  <legend>Welche Anhänge möchtest du übernehmen?</legend>
                  {preview.attachments.map((item) => (
                    <label key={item.index} className="documents-email-attachment">
                      <input
                        type="checkbox"
                        disabled={!item.supported}
                        checked={selected.has(item.index)}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setSelected((old) => {
                            const next = new Set(old);
                            if (checked) next.add(item.index);
                            else next.delete(item.index);
                            return next;
                          });
                        }}
                      />
                      <span>
                        {item.filename}
                        <small>
                          {attachmentSize(item.size_bytes)}
                          {!item.supported && " · Nicht importierbar"}
                        </small>
                      </span>
                    </label>
                  ))}
                </fieldset>
              )}
              <button
                type="button"
                className="btn-primary"
                disabled={!file || selected.size === 0 || busy}
                onClick={() => file && commit.mutate({ file, preview, indices: [...selected] })}
              >
                {commit.isPending
                  ? "Wird importiert …"
                  : `${selected.size} ${selected.size === 1 ? "Anhang" : "Anhänge"} importieren`}
              </button>
              {commit.error && (
                <p role="alert" className="documents-error">
                  {emailError(commit.error)}
                </p>
              )}
            </>
          )}
          {results && (
            <ul className="documents-email-results" aria-label="Importergebnis">
              {results.map((item) => (
                <li key={item.index}>
                  <span>
                    {item.filename} ·{" "}
                    {item.status === "imported"
                      ? "Importiert"
                      : item.status === "duplicate"
                        ? "Bereits vorhanden"
                        : emailError(item.error)}
                  </span>
                  {item.document_id && (
                    <button
                      type="button"
                      className="documents-link-button"
                      onClick={() => onOpenDocument(item.document_id!)}
                    >
                      Öffnen
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
