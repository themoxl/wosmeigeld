import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode, RefObject } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider";
import { AiErrorNotice, AiReasonNotice } from "../components/AiReasonNotice";
import { DetailPanel } from "../components/DetailPanel";
import { TransactionDrilldown } from "../components/analytics/TransactionDrilldown";
import { TheaGestalt } from "../components/thea/TheaGestalt";
import { useHousehold } from "../household/HouseholdProvider";
import { useInsights } from "../hooks/useInsights";
import { useFormatDate } from "../hooks/useProfile";
import { rowsQuery } from "../lib/analytics";
import { formatMonthYear } from "../lib/dates";
import { formatMinorUnitsAsEuro } from "../lib/money";
import type { Insight, InsightSeverity } from "../lib/types";
import "./insightsPage.css";

const MONTH_OPTIONS = [6, 12, 24];
const DRAWER_QUERY = "(max-width: 1024px)";

const SEVERITY: Record<InsightSeverity, { label: string; tone: string }> = {
  warning: { label: "Achtung", tone: "warning" },
  opportunity: { label: "Chance", tone: "positive" },
  info: { label: "Einordnung", tone: "neutral" },
};

function subscribeToNarrowScreen(listener: () => void) {
  const media = window.matchMedia?.(DRAWER_QUERY);
  media?.addEventListener("change", listener);
  return () => media?.removeEventListener("change", listener);
}

function isNarrowScreen() {
  return window.matchMedia?.(DRAWER_QUERY).matches ?? false;
}

function lastCompleteMonth() {
  const now = new Date();
  const previous = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return { year: previous.getFullYear(), month: previous.getMonth() + 1 };
}

export function InsightsPage() {
  const { selectedHouseholdId } = useHousehold();
  const { session } = useAuth();
  return <HouseholdInsights key={JSON.stringify([session?.user.id, selectedHouseholdId])} />;
}

function HouseholdInsights() {
  const { formatDate } = useFormatDate();
  const narrow = useSyncExternalStore(subscribeToNarrowScreen, isNarrowScreen, () => false);
  const [months, setMonths] = useState(12);
  const [anchor, setAnchor] = useState(lastCompleteMonth);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [pane, setPane] = useState<"list" | "recommendation" | "transactions">("list");
  const [commentRequested, setCommentRequested] = useState(false);
  const selectedRow = useRef<HTMLButtonElement>(null);
  const booksButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<"row" | "books" | null>(null);
  const detailId = useId();

  const report = useInsights(months, false, anchor);
  const comment = useInsights(months, true, anchor, commentRequested);
  const data = report.data;
  const items = data?.months_covered ? (data.insights ?? []) : [];
  const picked = items.find((item) => item.key === selectedKey);
  const selected = picked ?? items[0];
  const transactionFilter = pane === "transactions" ? picked?.drilldown : null;
  const inlineDetail = Boolean(selected && !narrow && !transactionFilter);

  useLayoutEffect(() => {
    if (!returnFocus.current) return;
    const target = returnFocus.current === "row" ? selectedRow : booksButton;
    target.current?.focus({ preventScroll: true });
    returnFocus.current = null;
  }, [pane]);

  const moveMonth = (offset: number) => {
    setPane("list");
    setAnchor((current) => {
      const month = new Date(current.year, current.month - 1 + offset, 1);
      return { year: month.getFullYear(), month: month.getMonth() + 1 };
    });
  };

  const closeDrawer = () => {
    returnFocus.current = "row";
    setPane("list");
  };

  const recommendation = selected && (
    <Recommendation
      insight={selected}
      booksButton={booksButton}
      onOpenBookings={() => {
        setSelectedKey(selected.key);
        setPane("transactions");
      }}
    >
      <TheaComment
        insightKey={selected.key}
        query={comment}
        requested={commentRequested}
        onRequest={() => {
          if (commentRequested) void comment.refetch();
          else setCommentRequested(true);
        }}
      />
    </Recommendation>
  );

  return (
    <section className="page insights-page">
      <div className="page-header">
        <h1 className="page-heading">Empfehlungen</h1>
      </div>

      <div className="insights-page__filters">
        <div className="insights-page__month" role="group" aria-label="Letzter Monat im Zeitraum">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => moveMonth(-1)}
            aria-label="Vorheriger Monat"
          >
            &larr;
          </button>
          <strong aria-live="polite">
            {formatMonthYear(new Date(anchor.year, anchor.month - 1, 1))}
          </strong>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => moveMonth(1)}
            aria-label="Nächster Monat"
          >
            &rarr;
          </button>
        </div>
        <div className="filter-tabs" role="group" aria-label="Betrachtungszeitraum">
          {MONTH_OPTIONS.map((option) => (
            <button
              key={option}
              type="button"
              className={months === option ? "filter-tab filter-tab--active" : "filter-tab"}
              aria-pressed={months === option}
              onClick={() => {
                if (months === option) return;
                setPane("list");
                setMonths(option);
              }}
            >
              {option} Monate
            </button>
          ))}
        </div>
      </div>

      {report.isLoading && <p role="status">Empfehlungen werden berechnet …</p>}
      {report.isError && (
        <p role="alert" className="status-error">
          Die Empfehlungen konnten nicht geladen werden.
        </p>
      )}
      {data && data.months_covered === 0 && (
        <p className="placeholder-note">Noch keine abgeschlossenen Monate mit Buchungen.</p>
      )}

      {data && data.months_covered > 0 && (
        <>
          <dl className="insights-summary" aria-label="Durchschnitt pro Monat">
            <SummaryValue label="Einnahmen" amount={data.monthly_income_minor} />
            <SummaryValue label="Ausgaben" amount={data.monthly_expense_minor} />
            <SummaryValue label="Überschuss" amount={data.monthly_net_minor} colored />
            <SummaryValue
              label="Erkanntes Potenzial"
              amount={data.monthly_potential_minor}
              colored={data.monthly_potential_minor > 0}
            />
          </dl>
          <p className="insights-page__dates">
            {formatDate(data.from_date)}–{formatDate(data.to_date)} · {data.months_covered} volle
            Monate · Ø pro Monat
          </p>
          {items.length === 0 ? (
            <p className="placeholder-note">Keine Auffälligkeiten im gewählten Zeitraum.</p>
          ) : (
            <div className="insights-workspace">
              <ul className="insights-list" aria-label="Empfehlung auswählen">
                {items.map((item) => {
                  const isSelected = selected?.key === item.key;
                  const severity = SEVERITY[item.severity];

                  return (
                    <li key={item.key}>
                      <button
                        ref={isSelected ? selectedRow : undefined}
                        type="button"
                        className="insights-list__item"
                        aria-current={!narrow && isSelected ? true : undefined}
                        aria-haspopup={narrow ? "dialog" : undefined}
                        aria-controls={inlineDetail ? detailId : undefined}
                        onClick={(event) => {
                          event.currentTarget.focus({ preventScroll: true });
                          setSelectedKey(item.key);
                          setPane(narrow ? "recommendation" : "list");
                        }}
                      >
                        <span className={"status-badge status-badge--" + severity.tone}>
                          {severity.label}
                        </span>
                        <span className="insights-list__title">{item.title}</span>
                        <span className="insights-list__chevron" aria-hidden="true">
                          ›
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {inlineDetail && selected && (
                <article
                  className="insights-detail"
                  id={detailId}
                  aria-labelledby={detailId + "-title"}
                >
                  <h2 id={detailId + "-title"}>{selected.title}</h2>
                  {recommendation}
                </article>
              )}
            </div>
          )}
        </>
      )}

      {narrow && pane === "recommendation" && picked && (
        <DetailPanel title={picked.title} onClose={closeDrawer} className="insights-drawer">
          {recommendation}
        </DetailPanel>
      )}
      {transactionFilter && picked && (
        <TransactionDrilldown
          title={picked.title}
          subtitle={
            formatDate(transactionFilter.from_date) + "–" + formatDate(transactionFilter.to_date)
          }
          query={rowsQuery(transactionFilter)}
          className="insights-drawer"
          onClose={closeDrawer}
          onBack={() => {
            returnFocus.current = "books";
            setPane("recommendation");
          }}
          backLabel="Zurück zur Empfehlung"
        />
      )}
    </section>
  );
}

function SummaryValue({
  label,
  amount,
  colored = false,
}: {
  label: string;
  amount: number;
  colored?: boolean;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd
        className={
          colored
            ? amount < 0
              ? "transaction-amount--negative"
              : "transaction-amount--positive"
            : undefined
        }
      >
        {formatMinorUnitsAsEuro(amount)}
      </dd>
    </div>
  );
}

function nextAction(insight: Insight) {
  const drilldown = insight.drilldown;
  if (drilldown?.contract_id) {
    const params = new URLSearchParams({ contract_id: drilldown.contract_id });
    if (drilldown.direction === "income") params.set("richtung", "einnahmen");
    return { to: "/fixkosten?" + params.toString(), label: "Vertrag öffnen" };
  }
  switch (insight.kind) {
    case "uncategorized":
      return { to: "/review?tab=kategorien", label: "In der Review-Inbox prüfen" };
    case "budget_overrun":
    case "wants_share":
    case "savings_rate":
      return { to: "/budget", label: "Budget öffnen" };
    default:
      return null;
  }
}

function Recommendation({
  insight,
  booksButton,
  onOpenBookings,
  children,
}: {
  insight: Insight;
  booksButton: RefObject<HTMLButtonElement | null>;
  onOpenBookings: () => void;
  children: ReactNode;
}) {
  const evidence = insight.evidence ?? [];
  const potential = insight.monthly_potential_minor;
  const action = nextAction(insight);

  return (
    <div className="insights-recommendation">
      <p>{insight.detail}</p>
      {(action || insight.drilldown) && (
        <div className="insights-recommendation__actions">
          {action && (
            <Link className="btn-primary" to={action.to}>
              {action.label}
            </Link>
          )}
          {insight.drilldown && (
            <button
              ref={booksButton}
              type="button"
              className={action ? "btn-secondary" : "btn-primary"}
              onClick={onOpenBookings}
            >
              Buchungen ansehen
            </button>
          )}
        </div>
      )}

      {(evidence.length > 0 || potential != null) && (
        <div>
          <h3 className="insights-recommendation__label">Belege</h3>
          <dl className="insights-recommendation__evidence">
            {evidence.map((item) => {
              const values = [
                item.amount_minor == null ? null : formatMinorUnitsAsEuro(item.amount_minor),
                item.count,
              ].filter((value) => value != null);
              return (
                <div key={item.label}>
                  <dt>{item.label}</dt>
                  <dd>{values.length > 0 ? values.join(" · ") : "—"}</dd>
                </div>
              );
            })}
            {potential != null && (
              <div>
                <dt>Potenzial pro Monat</dt>
                <dd className="transaction-amount--positive">
                  {formatMinorUnitsAsEuro(potential)}
                </dd>
              </div>
            )}
          </dl>
        </div>
      )}
      {children}
    </div>
  );
}

function TheaComment({
  insightKey,
  query,
  requested,
  onRequest,
}: {
  insightKey: string;
  query: ReturnType<typeof useInsights>;
  requested: boolean;
  onRequest: () => void;
}) {
  const titleId = useId();
  const busy = requested && query.isFetching;
  const advice = requested
    ? query.data?.insights?.find((item) => item.key === insightKey)?.ai_advice
    : null;
  const warnings = requested ? (query.data?.ai_warnings ?? []) : [];
  return (
    <section className="insights-thea" aria-labelledby={titleId}>
      <div className="insights-thea__heading">
        <h3 id={titleId}>
          <TheaGestalt mood={busy ? "denkt" : "bereit"} decorative />
          Thea
        </h3>
        <button
          type="button"
          className="btn-secondary"
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) onRequest();
          }}
        >
          {requested ? "Erneut anfordern" : "Einschätzung anfordern"}
        </button>
      </div>
      {busy && <p role="status">Thea prüft die Empfehlungen …</p>}
      <div className="insights-thea__answer" aria-live="polite">
        {advice && (
          <>
            <p>{advice}</p>
            {query.data?.model_name && <small>{query.data.model_name}</small>}
          </>
        )}
        {!busy && requested && query.isError && (
          <AiErrorNotice
            error={query.error}
            fallback="Die Einschätzung konnte nicht geladen werden."
            role="alert"
          />
        )}
        {!busy &&
          warnings.map((warning, index) => (
            <AiReasonNotice
              key={warning.code + "-" + index}
              prefix="Kommentar nicht verfügbar."
              code={warning.code}
              message={warning.message}
            />
          ))}
        {requested && !busy && !query.isError && !advice && warnings.length === 0 && (
          <p>Kein Kommentar zu dieser Empfehlung.</p>
        )}
      </div>
    </section>
  );
}
