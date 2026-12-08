import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { NavIcon } from "../NavIcon";
import { useFormatDate } from "../../hooks/useProfile";
import {
  FILING_SCOPE_LABEL,
  REVERT_MARK_LABEL,
  RUN_ORIGIN_LABEL,
  RUN_STATUS_LABEL,
  describeChange,
  describeFilingCounts,
  documentCountLabel,
  filingRunQueryKey,
  filingRunsQueryKey,
  filingSettingsQueryKey,
  getFilingRun,
  getFilingSettings,
  listFilingRuns,
  requestFiling,
  requestSummary,
  revertFilingRun,
  revertSummary,
  updateFilingSettings,
  type DocumentAiChange,
  type DocumentAiRun,
  type DocumentFilingScope,
} from "../../lib/documentAiApi";
import { documentErrorMessage, documentsQueryKey } from "../../lib/documentsApi";
import { DocumentAiTaskProgress } from "./DocumentAiTaskProgress";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentAi.css";

/** So viele Dokumente eines Laufs zeigt die aufgeklappte Liste zuerst. */
const RUN_DOCUMENTS_SHOWN = 20;

interface OpenDocumentProps {
  onOpenDocument: (documentId: string) => void;
}

/**
 * Werkzeugleiste der Dokumente: "KI-Ablage" klappt Schalter, Umfang,
 * Fortschritt und die letzten Läufe (mit Zurücknehmen) auf.
 */
export function DocumentAiFilingButton({ onOpenDocument }: OpenDocumentProps) {
  const { enabled } = useDocumentsContext();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  if (!enabled) return null;
  return (
    <div className="document-ai-filing-control">
      <button
        type="button"
        className="btn-secondary"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <NavIcon name="sparkles" className="documents-icon" /> KI-Ablage
      </button>
      {open && <DocumentAiFilingPanel id={panelId} onOpenDocument={onOpenDocument} />}
    </div>
  );
}

/** Inhalt der aufgeklappten KI-Ablage (auch einzeln einsetzbar). */
export function DocumentAiFilingPanel({ id, onOpenDocument }: OpenDocumentProps & { id?: string }) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({
    queryKey: filingSettingsQueryKey(householdId),
    queryFn: () => getFilingSettings(token, householdId),
    enabled,
    retry: false,
  });
  const runsQuery = useQuery({
    queryKey: filingRunsQueryKey(householdId),
    queryFn: () => listFilingRuns(token, householdId),
    enabled,
    retry: false,
  });
  const update = useMutation({
    mutationFn: (input: { enabled?: boolean; scope?: DocumentFilingScope }) =>
      updateFilingSettings(token, householdId, input),
    onSuccess: (next) => {
      queryClient.setQueryData(filingSettingsQueryKey(householdId), next);
      void queryClient.invalidateQueries({ queryKey: filingRunsQueryKey(householdId) });
    },
  });
  const invalidateDocuments = () =>
    void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
  // Unabhängig vom Schalter: auch zurückgenommene Dokumente im Posteingang.
  const fileInbox = useMutation({
    mutationFn: () => requestFiling(token, householdId, { inbox: true }),
    onSuccess: invalidateDocuments,
  });

  const settings = settingsQuery.data;
  const runs = runsQuery.data ?? [];

  return (
    <section id={id} className="document-ai-filing-panel" aria-label="KI-Ablage">
      <p className="document-ai-filing-panel__intro">
        Die KI-Ablage liest Dokumente im Hintergrund, setzt Titel, Tags, Typ und Datum, sortiert sie
        in Akten (legt bei Bedarf neue an) und blendet Duplikate aus. Von Hand gesetzte Werte
        bleiben; jede Änderung lässt sich pro Dokument oder für den ganzen Lauf zurücknehmen.
      </p>

      {settingsQuery.isLoading && (
        <p role="status" className="documents-muted">
          Einstellungen werden geladen …
        </p>
      )}
      {settingsQuery.error && (
        <p role="alert" className="documents-error">
          {documentErrorMessage(settingsQuery.error)}
        </p>
      )}
      {settings && (
        <div className="document-ai-settings">
          {settings.can_change ? (
            <>
              <label className="document-ai-switch">
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings.enabled}
                  disabled={update.isPending}
                  onChange={(event) => update.mutate({ enabled: event.target.checked })}
                />
                <span>KI-Ablage eingeschaltet</span>
              </label>
              <label className="document-ai-field">
                <span>Umfang</span>
                <select
                  className="form-input"
                  value={settings.scope}
                  disabled={update.isPending}
                  onChange={(event) =>
                    update.mutate({ scope: event.target.value as DocumentFilingScope })
                  }
                >
                  <option value="new">{FILING_SCOPE_LABEL.new}</option>
                  <option value="all">{FILING_SCOPE_LABEL.all}</option>
                </select>
              </label>
            </>
          ) : (
            <p className="documents-muted">
              {settings.enabled
                ? `Eingeschaltet · ${FILING_SCOPE_LABEL[settings.scope]}.`
                : "Ausgeschaltet."}{" "}
              Nur der Owner schaltet die KI-Ablage um.
            </p>
          )}
          <p className="documents-muted">
            {settings.pending > 0
              ? `${documentCountLabel(settings.pending)} ${
                  settings.pending === 1 ? "wartet" : "warten"
                } auf die KI-Ablage.`
              : "Kein Dokument wartet auf die KI-Ablage."}
          </p>
          {canEdit && (
            <div className="document-ai-actions">
              <button
                type="button"
                className="btn-secondary"
                title="Gibt alle Dokumente im Posteingang jetzt an die KI-Ablage, auch zurückgenommene - auch wenn der Schalter aus ist."
                disabled={fileInbox.isPending}
                onClick={() => fileInbox.mutate()}
              >
                {fileInbox.isPending ? "Wird angefragt …" : "Posteingang jetzt ablegen"}
              </button>
            </div>
          )}
          {fileInbox.data && (
            <p role="status" className="documents-muted">
              {requestSummary(fileInbox.data)}
            </p>
          )}
          {fileInbox.error && (
            <p role="alert" className="documents-error">
              {documentErrorMessage(fileInbox.error)}
            </p>
          )}
        </div>
      )}
      {update.error && (
        <p role="alert" className="documents-error">
          {documentErrorMessage(update.error)}
        </p>
      )}
      {settings?.task_id && (
        <DocumentAiTaskProgress
          key={settings.task_id}
          taskId={settings.task_id}
          canCancel={canEdit}
          onSettled={invalidateDocuments}
        />
      )}

      <h4 className="document-ai-filing-panel__heading">Letzte KI-Änderungen</h4>
      {runsQuery.isLoading && (
        <p role="status" className="documents-muted">
          Läufe werden geladen …
        </p>
      )}
      {runsQuery.error && (
        <p role="alert" className="documents-error">
          {documentErrorMessage(runsQuery.error)}
        </p>
      )}
      {runsQuery.isSuccess && runs.length === 0 && (
        <p className="documents-muted">Die KI hat noch nichts abgelegt.</p>
      )}
      {runs.length > 0 && (
        <ul className="document-ai-runs">
          {runs.map((run) => (
            <FilingRunItem
              key={run.id}
              run={run}
              canEdit={canEdit}
              onOpenDocument={onOpenDocument}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

interface ChangeGroup {
  key: string;
  documentId: string | null;
  title: string | null;
  changes: DocumentAiChange[];
}

/** Änderungen eines Laufs je Dokument; Akten ohne Dokument (neu angelegt) zuerst. */
function groupChanges(changes: DocumentAiChange[]): ChangeGroup[] {
  const groups = new Map<string, ChangeGroup>();
  for (const change of changes) {
    if (change.kind === "revert") continue;
    const key = change.document_id ?? "akten";
    const group = groups.get(key) ?? {
      key,
      documentId: change.document_id,
      title: change.document_title,
      changes: [],
    };
    group.changes.push(change);
    groups.set(key, group);
  }
  return [...groups.values()].sort(
    (left, right) => Number(left.documentId !== null) - Number(right.documentId !== null),
  );
}

function FilingRunItem({
  run,
  canEdit,
  onOpenDocument,
}: OpenDocumentProps & { run: DocumentAiRun; canEdit: boolean }) {
  const { token, householdId, enabled } = useDocumentsContext();
  const queryClient = useQueryClient();
  const { formatDateTime } = useFormatDate();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const detailQuery = useQuery({
    queryKey: filingRunQueryKey(householdId, run.id),
    queryFn: () => getFilingRun(token, householdId, run.id),
    enabled: enabled && expanded,
    retry: false,
  });
  const revert = useMutation({
    mutationFn: () => revertFilingRun(token, householdId, run.id),
    onSuccess: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: documentsQueryKey(householdId) });
    },
  });

  const when = run.created_at ? formatDateTime(run.created_at) : "Lauf";
  const counts = describeFilingCounts(run.counts);
  const groups = groupChanges(detailQuery.data?.changes ?? []);
  const shown = showAll ? groups : groups.slice(0, RUN_DOCUMENTS_SHOWN);
  const summary = [
    documentCountLabel(run.document_count),
    `${run.change_count} ${run.change_count === 1 ? "Änderung" : "Änderungen"}`,
    ...(run.open_change_count !== run.change_count ? [`${run.open_change_count} offen`] : []),
  ].join(" · ");

  return (
    <li className="document-ai-run">
      <div className="document-ai-run__head">
        <button
          type="button"
          className="documents-link-button document-ai-run__toggle"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          onClick={() => setExpanded((value) => !value)}
        >
          {when} · {RUN_ORIGIN_LABEL[run.origin]}
        </button>
        <span
          className={`documents-chip document-ai-run__status document-ai-run__status--${run.status}`}
        >
          {RUN_STATUS_LABEL[run.status]}
        </span>
      </div>
      <p className="documents-muted">
        {summary}
        {counts ? ` · ${counts}` : ""}
      </p>
      {expanded && (
        <div id={detailsId} className="document-ai-run__details">
          {detailQuery.isLoading && (
            <p role="status" className="documents-muted">
              Änderungen werden geladen …
            </p>
          )}
          {detailQuery.error && (
            <p role="alert" className="documents-error">
              {documentErrorMessage(detailQuery.error)}
            </p>
          )}
          {detailQuery.isSuccess && groups.length === 0 && (
            <p className="documents-muted">In diesem Lauf hat die KI nichts geändert.</p>
          )}
          {shown.length > 0 && (
            <ul className="document-ai-run__documents">
              {shown.map((group) => (
                <li key={group.key}>
                  {group.documentId ? (
                    <button
                      type="button"
                      className="documents-link-button"
                      onClick={() => group.documentId && onOpenDocument(group.documentId)}
                    >
                      „{group.title ?? "Dokument"}“
                    </button>
                  ) : (
                    <strong>Akten</strong>
                  )}
                  <ul className="document-ai-changes">
                    {group.changes.map((change) => (
                      <li
                        key={change.id}
                        className={change.reverted ? "document-ai-change--reverted" : undefined}
                      >
                        <span className="document-ai-change__text">{describeChange(change)}</span>
                        {change.reverted && (
                          <span className="documents-muted">
                            {" "}
                            · {REVERT_MARK_LABEL[change.reverted]}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
          {!showAll && groups.length > RUN_DOCUMENTS_SHOWN && (
            <button
              type="button"
              className="documents-link-button"
              onClick={() => setShowAll(true)}
            >
              Alle {groups.length} Einträge zeigen
            </button>
          )}
        </div>
      )}
      {canEdit &&
        run.open_change_count > 0 &&
        (confirming ? (
          <span className="documents-danger" role="group" aria-label="Lauf zurücknehmen bestätigen">
            <strong>
              {run.open_change_count} {run.open_change_count === 1 ? "Änderung" : "Änderungen"}{" "}
              zurücknehmen?
            </strong>
            <span className="documents-muted">
              Was seither von Hand geändert wurde, bleibt. Von der KI angelegte Akten verschwinden,
              wenn sie danach leer sind.
            </span>
            <button
              type="button"
              className="btn-danger"
              onClick={() => revert.mutate()}
              disabled={revert.isPending}
            >
              {revert.isPending ? "Wird zurückgenommen …" : "Ja, zurücknehmen"}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setConfirming(false)}>
              Abbrechen
            </button>
          </span>
        ) : (
          <div className="document-ai-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                revert.reset();
                setConfirming(true);
              }}
            >
              Lauf zurücknehmen
            </button>
          </div>
        ))}
      {revert.data && (
        <p role="status" className="documents-muted">
          {revertSummary(revert.data)}
        </p>
      )}
      {revert.error && (
        <p role="alert" className="documents-error">
          {documentErrorMessage(revert.error)}
        </p>
      )}
    </li>
  );
}
