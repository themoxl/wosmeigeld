import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useFormatDate } from "../../hooks/useProfile";
import {
  documentRemindersQueryKey,
  listDocumentReminders,
  localDateString,
  type DocumentReminder,
} from "../../lib/documentRemindersApi";
import { useDocumentsContext } from "./useDocumentsContext";
import "./documentReminderAttention.css";

const HORIZON_DAYS = 60;
const VISIBLE_REMINDERS = 3;

function documentLink(item: DocumentReminder): string {
  const query = new URLSearchParams({ document_id: item.document_id });
  if (item.source_page != null && Number.isInteger(item.source_page) && item.source_page > 0) {
    query.set("page", String(item.source_page));
  }
  return `/dokumente?${query.toString()}`;
}

/** Kleine Wiedervorlage für die Startseite. Keine Vorschläge oder Schreibzugriffe. */
export function DocumentReminderAttention() {
  const { token, householdId, enabled } = useDocumentsContext();
  const { formatDate } = useFormatDate();
  const date = new Date();
  date.setDate(date.getDate() + HORIZON_DAYS);
  const until = localDateString(date);
  const { data, isError } = useQuery({
    queryKey: [...documentRemindersQueryKey(householdId), "upcoming", until, VISIBLE_REMINDERS],
    queryFn: () =>
      listDocumentReminders(token, householdId, {
        status: "open",
        until,
        limit: VISIBLE_REMINDERS,
      }),
    enabled,
    retry: false,
    staleTime: 30_000,
  });

  // Ältere APIs und vorübergehende Nichterreichbarkeit beeinträchtigen die
  // übrige Übersicht nicht und erscheinen nicht als angeblich leere Liste.
  if (
    !enabled ||
    isError ||
    !data ||
    !Number.isFinite(data.total) ||
    data.total <= 0 ||
    !Array.isArray(data.items) ||
    data.items.length === 0
  ) {
    return null;
  }
  const items = data.items.slice(0, VISIBLE_REMINDERS);
  const overdueCount = data.overdue_count ?? 0;
  const today = data.today ?? localDateString(new Date());
  return (
    <section className="document-reminder-attention" aria-label="Dokumenten-Wiedervorlage">
      <div className="document-reminder-attention__header">
        <div>
          <strong>Dokumentenfristen</strong>{" "}
          <span className="document-reminder-attention__count">{data.total} offen</span>
          {overdueCount > 0 && (
            <span className="document-reminder-attention__overdue">{overdueCount} überfällig</span>
          )}
          <small>Überfällig und in den nächsten {HORIZON_DAYS} Tagen</small>
        </div>
        <Link className="btn-secondary document-reminder-attention__all" to="/dokumente">
          Zum DMS
        </Link>
      </div>
      <ul className="document-reminder-attention__items">
        {items.map((item) => (
          <li key={item.id}>
            <Link to={documentLink(item)} className="document-reminder-attention__link">
              <strong>{item.title}</strong>
              <small>
                {item.document_title}
                {item.source_page != null ? ` · Seite ${item.source_page}` : ""}
              </small>
            </Link>
            <span
              className={
                item.due_on < today
                  ? "document-reminder-attention__overdue"
                  : "document-reminder-attention__date"
              }
            >
              {formatDate(item.due_on)}
              {item.due_on < today ? " · überfällig" : ""}
            </span>
          </li>
        ))}
      </ul>
      {data.total > items.length && (
        <p className="document-reminder-attention__more">
          {data.total - items.length} weitere offene Erinnerungen im DMS.
        </p>
      )}
    </section>
  );
}
