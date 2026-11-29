import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useFormatDate } from "../../hooks/useProfile";
import {
  documentRemindersQueryKey,
  listDocumentReminders,
  localDateString,
  reminderErrorMessage,
} from "../../lib/documentRemindersApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentReminders.css";

const HORIZON_DAYS = 60;

/** Kleine, echte Wiedervorlage: nur bestaetigte/manuelle Erinnerungen. */
export function DocumentReminderOverview({
  onOpenDocument,
}: {
  onOpenDocument?: (documentId: string, page?: number) => void;
}) {
  const { token, householdId, enabled } = useDocumentsContext();
  const { formatDate } = useFormatDate();
  const [limit, setLimit] = useState(8);
  const horizon = new Date();
  horizon.setDate(horizon.getDate() + HORIZON_DAYS);
  const until = localDateString(horizon);
  const query = useQuery({
    queryKey: [...documentRemindersQueryKey(householdId), "upcoming", until, limit],
    queryFn: () => listDocumentReminders(token, householdId, { status: "open", until, limit }),
    enabled,
    retry: false,
    staleTime: 30_000,
  });
  if (!enabled) return null;
  const items = query.data?.items ?? [];
  const overdueCount = query.data?.overdue_count ?? 0;
  const count = query.data?.total ?? 0;
  const today = query.data?.today ?? localDateString(new Date());
  return (
    <details className="document-reminder-overview">
      <summary className="btn-secondary">
        <span>Wiedervorlage</span>
        {count > 0 && (
          <span
            className={`document-reminder-count${overdueCount > 0 ? " document-reminder-overdue" : ""}`}
          >
            {count}
          </span>
        )}
      </summary>
      <div className="document-reminder-overview-content">
        <strong>Offene Erinnerungen</strong>
        <p className="documents-muted">
          Überfällig und die nächsten {HORIZON_DAYS} Tage · {overdueCount} überfällig
        </p>
        {query.isLoading && <p className="documents-muted">Wiedervorlage wird geladen …</p>}
        {query.isError && (
          <p className="documents-error" role="alert">
            {reminderErrorMessage(query.error)}
          </p>
        )}
        {!query.isLoading && !query.isError && items.length === 0 && (
          <p className="documents-muted">Keine offenen Termine in diesem Zeitraum.</p>
        )}
        {items.length > 0 && (
          <ul className="document-reminder-list">
            {items.map((item) => (
              <li key={item.id}>
                <div className="document-reminder-heading">
                  <span
                    className={
                      item.due_on < today ? "document-reminder-overdue" : "documents-muted"
                    }
                  >
                    {formatDate(item.due_on)}
                    {item.due_on < today ? " · überfällig" : ""}
                  </span>
                </div>
                <strong>{item.title}</strong>
                {onOpenDocument ? (
                  <button
                    type="button"
                    className="documents-link-button"
                    onClick={() => onOpenDocument(item.document_id, item.source_page ?? undefined)}
                  >
                    {item.document_title}
                    {item.source_page ? ` · Seite ${item.source_page}` : ""}
                  </button>
                ) : (
                  <a
                    className="documents-link-button"
                    href={`/dokumente?document_id=${encodeURIComponent(item.document_id)}`}
                  >
                    {item.document_title}
                  </a>
                )}
              </li>
            ))}
          </ul>
        )}
        {count > items.length && limit < 200 && (
          <button
            type="button"
            className="documents-link-button"
            onClick={() => setLimit((previous) => Math.min(200, previous + 20))}
          >
            Weitere anzeigen
          </button>
        )}
        {count > 200 && limit === 200 && (
          <p className="documents-muted">Die ersten 200 offenen Erinnerungen werden angezeigt.</p>
        )}
      </div>
    </details>
  );
}
