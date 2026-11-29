import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useFormatDate } from "../../hooks/useProfile";
import { documentHistoryQueryKey } from "../../lib/documentHistoryApi";
import {
  REMINDER_KIND_LABEL,
  REMINDER_STATUS_LABEL,
  confirmDocumentReminder,
  createDocumentReminder,
  documentRemindersQueryKey,
  getDocumentReminderProposals,
  listDocumentReminders,
  localDateString,
  reminderErrorMessage,
  setDocumentReminderStatus,
  type DocumentReminder,
  type DocumentReminderCreate,
  type ReminderKind,
  type ReminderStatus,
} from "../../lib/documentRemindersApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentReminders.css";

type Command =
  | { type: "create"; input: DocumentReminderCreate }
  | { type: "confirm"; proposalKey: string }
  | { type: "status"; reminder: DocumentReminder; status: ReminderStatus };

export function DocumentRemindersPanel({
  documentId,
  documentStatus,
  onOpenPage,
}: {
  documentId: string;
  documentStatus: string;
  onOpenPage?: (page: number) => void;
}) {
  // Zustand des Formulars pro Dokument, auch bei Navigation im Detailpanel.
  return (
    <RemindersBody
      key={documentId}
      documentId={documentId}
      documentStatus={documentStatus}
      onOpenPage={onOpenPage}
    />
  );
}

function RemindersBody({
  documentId,
  documentStatus,
  onOpenPage,
}: {
  documentId: string;
  documentStatus: string;
  onOpenPage?: (page: number) => void;
}) {
  const { token, householdId, enabled, canEdit } = useDocumentsContext();
  const { formatDate } = useFormatDate();
  const queryClient = useQueryClient();
  const [manual, setManual] = useState(false);
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<ReminderKind>("other");
  const [dueOn, setDueOn] = useState("");
  const [note, setNote] = useState("");
  const [limit, setLimit] = useState(30);
  const root = documentRemindersQueryKey(householdId);
  const list = useQuery({
    queryKey: [...root, "document", documentId, limit],
    queryFn: () => listDocumentReminders(token, householdId, { documentId, limit }),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
  const proposals = useQuery({
    queryKey: [...root, "proposals", documentId, documentStatus],
    queryFn: () => getDocumentReminderProposals(token, householdId, documentId),
    enabled: enabled && canEdit && documentStatus === "ready",
    staleTime: 60_000,
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: (command: Command) => {
      if (command.type === "create")
        return createDocumentReminder(token, householdId, command.input);
      if (command.type === "confirm")
        return confirmDocumentReminder(token, householdId, documentId, command.proposalKey);
      return setDocumentReminderStatus(token, householdId, command.reminder, command.status);
    },
    onSuccess: (_reminder, command) => {
      if (command.type === "create") {
        setTitle("");
        setNote("");
        setDueOn("");
        setKind("other");
        setManual(false);
      }
      void queryClient.invalidateQueries({ queryKey: root });
      void queryClient.invalidateQueries({ queryKey: documentHistoryQueryKey(householdId) });
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: root });
    },
  });
  if (!enabled) return null;
  const counts = list.data;
  const items = list.data?.items ?? [];
  const today = list.data?.today ?? localDateString(new Date());
  const draftItems = proposals.data?.items ?? [];
  const openCount = (counts?.overdue_count ?? 0) + (counts?.upcoming_count ?? 0);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canEdit || !title.trim() || !dueOn || mutation.isPending) return;
    mutation.mutate({
      type: "create",
      input: {
        document_id: documentId,
        title: title.trim(),
        kind,
        due_on: dueOn,
        note: note.trim() || null,
      },
    });
  }

  return (
    <details className="document-reminders">
      <summary>
        <span>Fristen & Erinnerungen</span>
        {openCount > 0 && (
          <span
            className={`document-reminder-count${(counts?.overdue_count ?? 0) > 0 ? " document-reminder-overdue" : ""}`}
          >
            {openCount} offen
          </span>
        )}
        {draftItems.length > 0 && (
          <span className="document-reminder-count">
            {draftItems.length} Vorschlag{draftItems.length === 1 ? "" : "e"}
          </span>
        )}
      </summary>
      <div className="document-reminder-content">
        {list.isLoading && <p className="documents-muted">Erinnerungen werden geladen …</p>}
        {list.isError && (
          <p className="documents-error" role="alert">
            {reminderErrorMessage(list.error)}
          </p>
        )}
        {!list.isLoading && !list.isError && items.length === 0 && (
          <p className="documents-muted">Noch keine Erinnerungen zu diesem Dokument.</p>
        )}
        {items.length > 0 && (
          <ul className="document-reminder-list">
            {items.map((item) => (
              <li key={item.id}>
                <div className="document-reminder-heading">
                  <strong>{item.title}</strong>
                  <span
                    className={
                      item.status === "open" && item.due_on < today
                        ? "document-reminder-overdue"
                        : "documents-muted"
                    }
                  >
                    {formatDate(item.due_on)} · {REMINDER_STATUS_LABEL[item.status]}
                    {item.status === "open" && item.due_on < today ? " · überfällig" : ""}
                  </span>
                </div>
                {item.note && <p className="documents-muted">{item.note}</p>}
                {item.source_page != null && (
                  <Source
                    page={item.source_page}
                    quote={item.source_quote}
                    onOpenPage={onOpenPage}
                  />
                )}
                {canEdit && (
                  <div className="document-reminder-actions">
                    {item.status === "open" ? (
                      <>
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={mutation.isPending}
                          onClick={() =>
                            mutation.mutate({ type: "status", reminder: item, status: "done" })
                          }
                        >
                          Erledigt
                        </button>
                        <button
                          type="button"
                          className="documents-link-button"
                          disabled={mutation.isPending}
                          onClick={() =>
                            mutation.mutate({ type: "status", reminder: item, status: "dismissed" })
                          }
                        >
                          Verwerfen
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="documents-link-button"
                        disabled={mutation.isPending}
                        onClick={() =>
                          mutation.mutate({ type: "status", reminder: item, status: "open" })
                        }
                      >
                        Erneut öffnen
                      </button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {(counts?.total ?? 0) > items.length && limit < 200 && (
          <button
            type="button"
            className="documents-link-button"
            onClick={() => setLimit((previous) => Math.min(200, previous + 30))}
          >
            Weitere Erinnerungen anzeigen
          </button>
        )}
        {(counts?.total ?? 0) > 200 && limit === 200 && (
          <p className="documents-muted">Die ersten 200 Erinnerungen werden angezeigt.</p>
        )}
        {canEdit && documentStatus === "ready" && (
          <div className="document-reminder-proposals">
            <strong>Fundstellen im Dokument</strong>
            {proposals.isLoading && (
              <p className="documents-muted">Beschriftete Datumsangaben werden gesucht …</p>
            )}
            {proposals.isError && (
              <p className="documents-error" role="alert">
                {reminderErrorMessage(proposals.error)}
              </p>
            )}
            {proposals.isSuccess && draftItems.length === 0 && (
              <p className="documents-muted">Keine weiteren eindeutigen Datumsangaben gefunden.</p>
            )}
            {draftItems.length > 0 && (
              <p className="documents-muted">
                Nur Vorschläge aus dem gelesenen Text. Bitte Datum und Kontext prüfen; keine
                berechnete Rechtsfrist.
              </p>
            )}
            <ul className="document-reminder-list">
              {draftItems.map((item) => (
                <li key={item.key}>
                  <div className="document-reminder-heading">
                    <span>{item.title}</span>
                    <strong>{formatDate(item.due_on)}</strong>
                  </div>
                  <Source
                    page={item.source_page}
                    quote={item.source_quote}
                    onOpenPage={onOpenPage}
                  />
                  <div className="document-reminder-actions">
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={mutation.isPending}
                      onClick={() => mutation.mutate({ type: "confirm", proposalKey: item.key })}
                    >
                      Als Erinnerung übernehmen
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            {proposals.data?.truncated && (
              <p className="documents-muted">
                Die Suche und die angezeigten Fundstellen sind begrenzt; nach Übernahme können
                weitere Vorschläge erscheinen.
              </p>
            )}
          </div>
        )}
        {canEdit && !manual && (
          <button
            type="button"
            className="btn-secondary"
            disabled={mutation.isPending}
            onClick={() => setManual(true)}
          >
            + Erinnerung anlegen
          </button>
        )}
        {canEdit && manual && (
          <form className="document-reminder-form" onSubmit={submit}>
            <label>
              Titel
              <input
                className="form-input"
                required
                maxLength={160}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <label>
              Datum
              <input
                className="form-input"
                type="date"
                required
                value={dueOn}
                onChange={(event) => setDueOn(event.target.value)}
              />
            </label>
            <label>
              Art
              <select
                className="form-input"
                value={kind}
                onChange={(event) => setKind(event.target.value as ReminderKind)}
              >
                {Object.entries(REMINDER_KIND_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Notiz (optional)
              <input
                className="form-input"
                maxLength={500}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <div className="document-reminder-actions">
              <button
                type="submit"
                className="btn-primary"
                disabled={mutation.isPending || !title.trim() || !dueOn}
              >
                Speichern
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={mutation.isPending}
                onClick={() => setManual(false)}
              >
                Abbrechen
              </button>
            </div>
          </form>
        )}
        {mutation.isError && (
          <p className="documents-error" role="alert">
            {reminderErrorMessage(mutation.error)}
          </p>
        )}
        {mutation.isSuccess && (
          <p role="status" className="documents-muted">
            Erinnerung gespeichert.
          </p>
        )}
      </div>
    </details>
  );
}

function Source({
  page,
  quote,
  onOpenPage,
}: {
  page: number;
  quote: string | null;
  onOpenPage?: (page: number) => void;
}) {
  return (
    <div className="document-reminder-source">
      {onOpenPage ? (
        <button type="button" className="documents-link-button" onClick={() => onOpenPage(page)}>
          Seite {page}
        </button>
      ) : (
        <span>Seite {page}</span>
      )}
      {quote && <span>„{quote}“</span>}
    </div>
  );
}
