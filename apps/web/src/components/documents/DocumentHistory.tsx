import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../../auth/AuthProvider";
import { useFormatDate } from "../../hooks/useProfile";
import {
  documentHistoryQueryKey,
  listDocumentHistory,
  type DocumentHistoryEvent,
  type DocumentHistoryEventType,
} from "../../lib/documentHistoryApi";
import {
  DOC_TYPE_LABEL,
  ENTITY_TYPE_LABEL,
  STATUS_LABEL,
  documentErrorMessage,
  type DocType,
  type DocumentStatus,
  type EntityType,
} from "../../lib/documentsApi";
import {
  REMINDER_KIND_LABEL,
  REMINDER_STATUS_LABEL,
  type ReminderKind,
  type ReminderStatus,
} from "../../lib/documentRemindersApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentHistory.css";

const PAGE_SIZE = 20;
const EVENT_LABEL: Record<DocumentHistoryEventType, string> = {
  document_created: "Dokument erfasst",
  document_updated: "Dokument geändert",
  document_deleted: "Dokument gelöscht",
  link_added: "Verknüpfung hinzugefügt",
  link_removed: "Verknüpfung entfernt",
  link_changed: "Verknüpfung geändert",
  collection_added: "Zur Akte hinzugefügt",
  collection_removed: "Aus Akte entfernt",
  collection_changed: "Aktenzuordnung geändert",
  reminder_created: "Erinnerung angelegt",
  reminder_updated: "Erinnerung geändert",
  reminder_deleted: "Erinnerung entfernt",
};
const FIELD_LABEL: Record<string, string> = {
  title: "Titel",
  doc_type: "Dokumenttyp",
  doc_type_source: "Typerkennung",
  document_date: "Dokumentdatum",
  notes: "Notiz",
  tags: "Schlagwörter",
  supersedes_id: "Vorversion",
  status: "Status",
  filed_at: "Ablagestatus",
  role: "Rolle",
  kind: "Art",
  due_on: "Datum",
};

export function DocumentHistory({ documentId }: { documentId: string }) {
  return <HistoryBody key={documentId} documentId={documentId} />;
}

function HistoryBody({ documentId }: { documentId: string }) {
  const { token, householdId, enabled } = useDocumentsContext();
  const { session } = useAuth();
  const { formatDate, formatDateTime } = useFormatDate();
  const [expanded, setExpanded] = useState(false);
  const [offset, setOffset] = useState(0);
  const list = useQuery({
    queryKey: [...documentHistoryQueryKey(householdId), documentId, offset],
    queryFn: () => listDocumentHistory(token, householdId, documentId, PAGE_SIZE, offset),
    enabled: enabled && expanded,
    staleTime: 30_000,
    retry: false,
  });
  if (!enabled) return null;
  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  return (
    <details
      className="document-history"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>Änderungsverlauf</summary>
      <div className="document-history-content">
        <p className="documents-muted">
          Änderungen ab Einführung der Historie, ohne Text- oder Dateiinhalte.
        </p>
        {list.isLoading && <p className="documents-muted">Verlauf wird geladen …</p>}
        {list.isError && (
          <p className="documents-error" role="alert">
            {documentErrorMessage(list.error)}
          </p>
        )}
        {list.isSuccess && items.length === 0 && (
          <p className="documents-muted">Noch keine erfassten Änderungen.</p>
        )}
        <ol className="document-history-events">
          {items.map((item) => (
            <li key={item.id}>
              <div className="document-history-event-header">
                <strong>{EVENT_LABEL[item.event]}</strong>
                <time className="documents-muted" dateTime={item.created_at}>
                  {formatDateTime(item.created_at)}
                </time>
              </div>
              <span className="documents-muted" title={item.actor_user_id ?? undefined}>
                {item.actor_user_id === null
                  ? "System"
                  : item.actor_user_id === session?.user?.id
                    ? "Du"
                    : "Haushaltsmitglied"}
              </span>
              <EventDetails item={item} formatDate={formatDate} />
            </li>
          ))}
        </ol>
        {total > PAGE_SIZE && (
          <div className="document-history-paging">
            <button
              type="button"
              className="btn-secondary"
              disabled={offset === 0 || list.isFetching}
              onClick={() => setOffset((value) => Math.max(0, value - PAGE_SIZE))}
            >
              Zurück
            </button>
            <span className="documents-muted">
              {offset + 1}–{Math.min(offset + PAGE_SIZE, total)} von {total}
            </span>
            <button
              type="button"
              className="btn-secondary"
              disabled={offset + PAGE_SIZE >= total || list.isFetching}
              onClick={() => setOffset((value) => value + PAGE_SIZE)}
            >
              Weiter
            </button>
          </div>
        )}
      </div>
    </details>
  );
}

function EventDetails({
  item,
  formatDate,
}: {
  item: DocumentHistoryEvent;
  formatDate: (value: string) => string;
}) {
  const { facts } = item;
  const isReminder = item.event.startsWith("reminder_");
  const statusLabel = (value: string) =>
    (isReminder
      ? REMINDER_STATUS_LABEL[value as ReminderStatus]
      : STATUS_LABEL[value as DocumentStatus]) ?? value;
  const typeLabel = (value: string) => DOC_TYPE_LABEL[value as DocType] ?? value;
  const filingLabel = (value: boolean) => (value ? "Abgelegt" : "Posteingang");
  const fields = facts.fields ?? [];
  return (
    <div className="document-history-facts">
      {fields.length > 0 && (
        <span>{fields.map((field) => FIELD_LABEL[field] ?? field).join(", ")}</span>
      )}
      {facts.status_after && (
        <span>
          {facts.status_before ? `${statusLabel(facts.status_before)} → ` : ""}
          {statusLabel(facts.status_after)}
        </span>
      )}
      {facts.filed_after != null && (
        <span>
          {facts.filed_before != null ? `${filingLabel(facts.filed_before)} → ` : ""}
          {filingLabel(facts.filed_after)}
        </span>
      )}
      {facts.doc_type_after && (
        <span>
          {facts.doc_type_before ? `${typeLabel(facts.doc_type_before)} → ` : ""}
          {typeLabel(facts.doc_type_after)}
        </span>
      )}
      {(facts.date_before || facts.date_after) && (
        <span>
          {facts.date_before ? formatDate(facts.date_before) : ""}
          {facts.date_before && facts.date_after ? " → " : ""}
          {facts.date_after ? formatDate(facts.date_after) : " · Datum entfernt"}
        </span>
      )}
      {facts.target_type && (
        <span>
          {ENTITY_TYPE_LABEL[facts.target_type as EntityType] ?? facts.target_type}{" "}
          {facts.target_id && <code title={facts.target_id}>{facts.target_id.slice(0, 8)}…</code>}
        </span>
      )}
      {facts.collection_id && (
        <span>
          Akte <code title={facts.collection_id}>{facts.collection_id.slice(0, 8)}…</code>
        </span>
      )}
      {facts.reminder_kind && (
        <span>
          {REMINDER_KIND_LABEL[facts.reminder_kind as ReminderKind] ?? facts.reminder_kind}
          {facts.reminder_id && (
            <>
              {" "}
              <code title={facts.reminder_id}>{facts.reminder_id.slice(0, 8)}…</code>
            </>
          )}
        </span>
      )}
    </div>
  );
}
