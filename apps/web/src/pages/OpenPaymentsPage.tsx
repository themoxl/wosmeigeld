import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { useFormatDate } from "../hooks/useProfile";
import { formatMinorUnitsAsEuro } from "../lib/money";
import {
  listOpenPayments,
  openPaymentsKey,
  type OpenPayment,
  type OpenPaymentMatch,
  type OpenPaymentSummary,
} from "../lib/openPaymentsApi";
import { Tabs, TabPanel, type TabDefinition } from "../components/Tabs";
import { CreatePaymentModal } from "../components/openPayments/CreatePaymentModal";
import { OpenPaymentPanel } from "../components/openPayments/OpenPaymentPanel";
import { OpenPaymentsTable } from "../components/openPayments/OpenPaymentsTable";
import { PaperlessDocumentsTab } from "../components/openPayments/PaperlessDocumentsTab";
import { PaperlessStrip } from "../components/openPayments/PaperlessStrip";
import { OPEN_SECTIONS, countText, errorText } from "../components/openPayments/openPaymentText";
import { useOpenPaymentActions } from "../components/openPayments/useOpenPaymentActions";
import "./openPayments.css";

// Offene Zahlungen: was der Haushalt noch bezahlen muss oder was abgebucht
// wird - aus Paperless gelesen oder von Hand erfasst. Geprüft wird Zeile für
// Zeile (Haken "geprüft", Vermerk); einen Knopf "alle übernehmen" gibt es
// bewusst nicht.

type PageTab = "offen" | "erledigt" | "dokumente";

const TABS: TabDefinition<PageTab>[] = [
  { key: "offen", label: "Offen" },
  { key: "erledigt", label: "Erledigt" },
  { key: "dokumente", label: "Geprüfte Dokumente" },
];

function isPageTab(value: string | null): value is PageTab {
  return TABS.some((tab) => tab.key === value);
}

/** Nach "Jetzt abrufen" bzw. "Buchungen suchen" so lange öfter nachsehen. */
const FOLLOW_MS = 30_000;

function SummaryCards({ summary }: { summary: OpenPaymentSummary }) {
  const cards = [
    {
      label: "Offen",
      total: summary.open_total_minor,
      hint: [
        countText(summary.open_count, "Zahlung", "Zahlungen"),
        summary.without_amount_count > 0
          ? `${summary.without_amount_count} ohne Betrag nicht mitgezählt`
          : null,
      ]
        .filter(Boolean)
        .join(" · "),
      tone: "",
    },
    {
      label: "Überfällig",
      total: summary.overdue_total_minor,
      hint: countText(summary.overdue_count, "Zahlung", "Zahlungen"),
      tone: summary.overdue_count > 0 ? "is-overdue" : "",
    },
    {
      label: "Diese Woche fällig",
      total: summary.due_soon_total_minor,
      hint: countText(summary.due_soon_count, "Zahlung", "Zahlungen"),
      tone: summary.due_soon_count > 0 ? "is-due-soon" : "",
    },
    {
      label: "Wird abgebucht",
      total: summary.expected_total_minor,
      hint: countText(summary.expected_count, "Lastschrift", "Lastschriften"),
      tone: "",
    },
  ];
  return (
    <div className="metric-grid open-payments-summary" aria-label="Summen">
      {cards.map((card) => (
        <div key={card.label} className={`card metric-card ${card.tone}`.trim()}>
          <span className="metric-label">{card.label}</span>
          <span className="metric-value">{formatMinorUnitsAsEuro(card.total)}</span>
          <span className="metric-hint">{card.hint}</span>
        </div>
      ))}
    </div>
  );
}

export function OpenPaymentsPage() {
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const { formatDate, formatDateTime } = useFormatDate();
  const actions = useOpenPaymentActions();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const tab: PageTab = isPageTab(requestedTab) ? requestedTab : "offen";
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);
  const [reconciling, setReconciling] = useState(false);
  // Abruf und Abgleich laufen im Hintergrund-Worker: danach eine Weile
  // regelmäßig nachsehen, statt auf ein Neuladen der Seite zu warten.
  const [followRun, setFollowRun] = useState<number | null>(null);
  const following = followRun !== null;
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());

  useEffect(() => {
    if (followRun === null) return;
    const timer = window.setTimeout(() => setFollowRun(null), FOLLOW_MS);
    return () => window.clearTimeout(timer);
  }, [followRun]);

  const listQuery = useQuery({
    queryKey: openPaymentsKey(selectedHouseholdId),
    queryFn: () => listOpenPayments(accessToken as string, selectedHouseholdId as string),
    enabled: Boolean(accessToken && selectedHouseholdId),
    refetchInterval: following ? 3000 : false,
  });
  const data = listQuery.data;
  const canEdit = data?.can_edit ?? false;

  const { items, openSections, openOrdered, done } = useMemo(() => {
    const all = data?.items ?? [];
    const sections = OPEN_SECTIONS.map((section) => ({
      ...section,
      payments: all.filter((payment) => payment.due_state === section.state),
    })).filter((section) => section.payments.length > 0);
    return {
      items: all,
      openSections: sections,
      openOrdered: sections.flatMap((section) => section.payments),
      done: all.filter((payment) => payment.due_state === "done"),
    };
  }, [data]);

  const visible = tab === "erledigt" ? done : openOrdered;
  // Direktlink (Thea, Push): ?payment_id=<id> oeffnet die Zahlung einmal; die
  // Adresse wird danach bereinigt (erledigte Zahlungen wechseln den Reiter).
  const requestedPayment = searchParams.get("payment_id");
  const [handledRequest, setHandledRequest] = useState<string | null>(null);
  if (requestedPayment && requestedPayment !== handledRequest && data) {
    setHandledRequest(requestedPayment);
    if (data.items.some((payment) => payment.id === requestedPayment)) {
      setSelectedId(requestedPayment);
    }
  }
  useEffect(() => {
    if (!handledRequest || requestedPayment !== handledRequest) return;
    const done = data?.items.some(
      (payment) => payment.id === handledRequest && payment.due_state === "done",
    );
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("payment_id");
        if (done) next.set("tab", "erledigt");
        return next;
      },
      { replace: true },
    );
  }, [handledRequest, requestedPayment, data, setSearchParams]);

  const selected = items.find((payment) => payment.id === selectedId) ?? null;
  const focusId = visible.some((payment) => payment.id === selectedId)
    ? selectedId
    : (visible[0]?.id ?? null);
  const reviewedOpen = openOrdered.filter((payment) => payment.reviewed_at).length;

  const setTab = (next: PageTab) => {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        if (next === "offen") params.delete("tab");
        else params.set("tab", next);
        return params;
      },
      { replace: true },
    );
  };

  const registerRow = (paymentId: string, node: HTMLTableRowElement | null) => {
    if (node) rowRefs.current.set(paymentId, node);
    else rowRefs.current.delete(paymentId);
  };

  const moveFocus = (paymentId: string, step: 1 | -1) => {
    const index = visible.findIndex((payment) => payment.id === paymentId);
    const next = visible[Math.min(Math.max(index + step, 0), visible.length - 1)];
    if (next) rowRefs.current.get(next.id)?.focus();
  };

  /** Die nächste ungeprüfte Zahlung nach `afterId` (reihum) - oder keine. */
  const nextUnreviewed = (afterId: string | null): string | null => {
    const start = afterId ? visible.findIndex((payment) => payment.id === afterId) : -1;
    const ordered = [...visible.slice(start + 1), ...visible.slice(0, Math.max(start, 0))];
    return ordered.find((payment) => !payment.reviewed_at && payment.id !== afterId)?.id ?? null;
  };

  const withBusy = (paymentId: string, action: () => Promise<unknown>) => {
    setBusyIds((current) => new Set(current).add(paymentId));
    setNotice(null);
    action()
      .catch((failure: unknown) =>
        setNotice({ text: errorText(failure, "Das hat nicht geklappt."), ok: false }),
      )
      .finally(() =>
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(paymentId);
          return next;
        }),
      );
  };

  const toggleReview = (payment: OpenPayment) =>
    withBusy(payment.id, () =>
      actions.review(payment.id, !payment.reviewed_at, payment.review_note),
    );
  const confirmMatch = (payment: OpenPayment, match: OpenPaymentMatch) =>
    withBusy(payment.id, () => actions.confirmMatch(match.id));
  const rejectMatch = (payment: OpenPayment, match: OpenPaymentMatch) =>
    withBusy(payment.id, () => actions.rejectMatch(match.id));

  const reconcile = () => {
    setReconciling(true);
    setNotice(null);
    actions
      .reconcile()
      .then(() => {
        setFollowRun(Date.now());
        setNotice({ text: "Abgleich läuft – gefundene Zahlungen erscheinen gleich.", ok: true });
      })
      .catch((failure: unknown) =>
        setNotice({ text: errorText(failure, "Der Abgleich ließ sich nicht starten."), ok: false }),
      )
      .finally(() => setReconciling(false));
  };

  const sync = async () => {
    await actions.sync();
    setFollowRun(Date.now());
  };

  if (!selectedHouseholdId || !accessToken) {
    return (
      <section className="page open-payments-page">
        <h1 className="page-heading">Offene Zahlungen</h1>
        <p className="card-body">Kein Haushalt ausgewählt.</p>
      </section>
    );
  }

  const tableProps = {
    canEdit,
    selectedId,
    focusId,
    busyIds,
    formatDate,
    registerRow,
    onOpen: setSelectedId,
    onMove: moveFocus,
    onToggleReview: toggleReview,
    onConfirmMatch: confirmMatch,
    onRejectMatch: rejectMatch,
  };

  return (
    <section className="page open-payments-page">
      <div className="page-header open-payments-header">
        <h1 className="page-heading">Offene Zahlungen</h1>
        {canEdit && (
          <div className="open-payments-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={reconciling}
              onClick={reconcile}
            >
              {reconciling ? "Wird gestartet …" : "Buchungen suchen"}
            </button>
            <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
              + Zahlung erfassen
            </button>
          </div>
        )}
      </div>

      {listQuery.isPending ? (
        <p className="card-body" role="status">
          Offene Zahlungen werden geladen …
        </p>
      ) : listQuery.isError || !data ? (
        <p className="status-error" role="alert">
          {errorText(listQuery.error, "Die offenen Zahlungen konnten nicht geladen werden.")}
        </p>
      ) : (
        <>
          <SummaryCards summary={data.summary} />
          <PaperlessStrip state={data.paperless} canEdit={canEdit} onSync={sync} />

          {!canEdit && (
            <p className="open-payments-readonly" role="note">
              Du kannst die offenen Zahlungen lesen. Abhaken, ändern und erledigen können Editoren
              und Besitzer.
            </p>
          )}
          {notice && (
            <p
              className={notice.ok ? "status-success" : "status-error"}
              role={notice.ok ? "status" : "alert"}
            >
              {notice.text}
            </p>
          )}

          <Tabs
            idPrefix="open-payments"
            label="Bereiche der offenen Zahlungen"
            tabs={TABS}
            active={tab}
            onChange={setTab}
          />

          <TabPanel idPrefix="open-payments" tabKey="offen" active={tab}>
            {openOrdered.length === 0 ? (
              <div className="open-payments-empty">
                <p>
                  <strong>Nichts offen.</strong>
                </p>
                <p>
                  Neue Rechnungen kommen aus Paperless
                  {data.paperless.connected ? "" : " (sobald verbunden)"}
                  {canEdit ? " oder lassen sich mit „+ Zahlung erfassen“ von Hand anlegen." : "."}
                </p>
              </div>
            ) : (
              <div className="open-payments-list">
                <div className="open-payments-progress" aria-live="polite">
                  <strong>
                    {reviewedOpen} von {openOrdered.length} geprüft
                  </strong>
                  <span
                    className="open-payments-progress__bar"
                    style={{
                      ["--progress" as string]: `${(reviewedOpen / openOrdered.length) * 100}%`,
                    }}
                    aria-hidden="true"
                  />
                  {data.summary.suggested_count > 0 && (
                    <span className="open-payments-progress__hint">
                      {countText(
                        data.summary.suggested_count,
                        "gefundene Zahlung wartet",
                        "gefundene Zahlungen warten",
                      )}{" "}
                      auf Bestätigung
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn-secondary btn-inline"
                    disabled={reviewedOpen === openOrdered.length}
                    onClick={() => setSelectedId(nextUnreviewed(selectedId))}
                  >
                    Nächste ungeprüfte öffnen
                  </button>
                </div>
                {openSections.map((section) => (
                  <OpenPaymentsTable
                    key={section.state}
                    sectionId={`open-payments-${section.state}`}
                    title={section.label}
                    hint={section.hint}
                    payments={section.payments}
                    {...tableProps}
                  />
                ))}
              </div>
            )}
          </TabPanel>

          <TabPanel idPrefix="open-payments" tabKey="erledigt" active={tab}>
            {done.length === 0 ? (
              <div className="open-payments-empty">
                <p>
                  <strong>Noch nichts erledigt.</strong>
                </p>
                <p>Bezahlte und erledigte Zahlungen der letzten 180 Tage stehen hier.</p>
              </div>
            ) : (
              <div className="open-payments-list">
                <OpenPaymentsTable
                  sectionId="open-payments-done"
                  title="Bezahlt oder erledigt"
                  hint="Die letzten 180 Tage, neueste zuerst."
                  payments={done}
                  {...tableProps}
                />
              </div>
            )}
          </TabPanel>

          <TabPanel idPrefix="open-payments" tabKey="dokumente" active={tab}>
            <PaperlessDocumentsTab
              canEdit={canEdit}
              connected={data.paperless.connected}
              following={following}
              actions={actions}
              formatDate={formatDate}
              formatDateTime={formatDateTime}
            />
          </TabPanel>
        </>
      )}

      {selected && (
        <OpenPaymentPanel
          key={selected.id}
          payment={selected}
          payments={items}
          canEdit={canEdit}
          actions={actions}
          formatDate={formatDate}
          formatDateTime={formatDateTime}
          onOpen={setSelectedId}
          onNext={() => setSelectedId(nextUnreviewed(selected.id))}
          onClose={() => setSelectedId(null)}
        />
      )}

      {creating && (
        <CreatePaymentModal onCreate={actions.create} onClose={() => setCreating(false)} />
      )}
    </section>
  );
}
