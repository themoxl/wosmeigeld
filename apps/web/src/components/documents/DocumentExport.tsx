import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  documentExportErrorMessage,
  downloadDocumentExport,
  getDocumentExportInfo,
  type DocumentExportScope,
} from "../../lib/documentExportApi";
import { documentsQueryKey } from "../../lib/documentsApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentExport.css";

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes < 1024 ** 2 ? "KiB" : bytes < 1024 ** 3 ? "MiB" : "GiB";
  const divisor = unit === "KiB" ? 1024 : unit === "MiB" ? 1024 ** 2 : 1024 ** 3;
  return `${(bytes / divisor).toLocaleString("de-DE", { maximumFractionDigits: 1 })} ${unit}`;
}

export function DocumentExport({ collectionId }: { collectionId?: string | null }) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  if (!enabled || !canEdit) return null;
  return (
    <DocumentExportControl
      key={`${householdId}:${collectionId ?? "all"}`}
      token={token}
      householdId={householdId}
      collectionId={collectionId ?? null}
    />
  );
}

function DocumentExportControl({
  token,
  householdId,
  collectionId,
}: {
  token: string;
  householdId: string;
  collectionId: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [scopeAll, setScopeAll] = useState(!collectionId);
  const [limit, setLimit] = useState(100);
  const [offset, setOffset] = useState(0);
  const scope: DocumentExportScope = {
    collectionId: scopeAll ? null : collectionId,
    offset,
    limit,
  };
  const info = useQuery({
    queryKey: [...documentsQueryKey(householdId), "export-info", scope],
    queryFn: () => getDocumentExportInfo(token, householdId, scope),
    enabled: expanded,
    retry: false,
  });
  const download = useMutation({
    mutationFn: (selection: string) => downloadDocumentExport(token, householdId, scope, selection),
    onSuccess: (blob) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `wosmeigeld-dms-${new Date().toISOString().slice(0, 10)}-${offset + 1}.zip`;
      link.click();
      URL.revokeObjectURL(url);
    },
  });
  const data = info.data;
  const busy = download.isPending;
  const nextOffset = offset + limit;

  return (
    <div className="document-export">
      <button
        type="button"
        className="btn-secondary"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? "Export schließen" : "Originale exportieren"}
      </button>
      {expanded && (
        <section className="document-export-panel" aria-label="Dokumentenarchiv exportieren">
          <p className="document-export-intro">
            ZIP mit geprüften Originalen, Metadaten, Verknüpfungen und Akten. Das Archiv enthält
            keine Gesundheitsbelege und ersetzt keine Datenbanksicherung.
          </p>
          <div className="document-export-options">
            {collectionId && (
              <label>
                Umfang
                <select
                  className="form-input"
                  value={scopeAll ? "all" : "collection"}
                  disabled={busy}
                  onChange={(event) => {
                    setScopeAll(event.target.value === "all");
                    setOffset(0);
                    download.reset();
                  }}
                >
                  <option value="collection">Aktuelle Akte</option>
                  <option value="all">Gesamtes DMS</option>
                </select>
              </label>
            )}
            <label>
              Dokumente je Archiv
              <select
                className="form-input"
                value={limit}
                disabled={busy}
                onChange={(event) => {
                  setLimit(Number(event.target.value));
                  setOffset(0);
                  download.reset();
                }}
              >
                {[1, 5, 10, 20, 50, 100, 200].map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {info.isLoading && <p role="status">Vorschau wird geladen...</p>}
          {info.isError && <p role="alert">{documentExportErrorMessage(info.error)}</p>}
          {data && (
            <>
              <p className="document-export-summary">
                {data.batch_documents > 0
                  ? `Dokumente ${offset + 1}–${offset + data.batch_documents} von ${data.total_documents}`
                  : `Keine Dokumente in diesem Abschnitt`}
                {` · ${formatSize(data.batch_size_bytes)} von ${formatSize(data.total_size_bytes)}`}
              </p>
              {data.batch_size_bytes > data.max_size_bytes && (
                <p role="alert">
                  Dieser Abschnitt ist zu groß (max. {formatSize(data.max_size_bytes)}). Wähle
                  weniger Dokumente je Archiv.
                </p>
              )}
              {(offset > 0 || data.total_documents > data.limit) && (
                <div className="document-export-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy || offset === 0}
                    onClick={() => {
                      setOffset(Math.max(0, offset - limit));
                      download.reset();
                    }}
                  >
                    Vorheriger Abschnitt
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy || nextOffset >= data.total_documents}
                    onClick={() => {
                      setOffset(nextOffset);
                      download.reset();
                    }}
                  >
                    Nächster Abschnitt
                  </button>
                </div>
              )}
            </>
          )}
          <div className="document-export-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={busy || info.isFetching || info.isError || !data?.exportable}
              onClick={() => data && download.mutate(data.selection)}
            >
              {busy ? "Originale werden geprüft..." : "ZIP herunterladen"}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || info.isFetching}
              onClick={() => {
                download.reset();
                void info.refetch();
              }}
            >
              Vorschau aktualisieren
            </button>
          </div>
          {download.isError && <p role="alert">{documentExportErrorMessage(download.error)}</p>}
          {download.isSuccess && <p role="status">Das geprüfte Archiv ist bereit.</p>}
        </section>
      )}
    </div>
  );
}
