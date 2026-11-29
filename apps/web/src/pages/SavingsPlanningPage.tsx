import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { SavingsPlanningEquation } from "../components/SavingsPlanningEquation";
import { TheaPromptButton } from "../components/thea/TheaPromptButton";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { useFormatDate } from "../hooks/useProfile";
import { getBudgetSummary, listGoals, listWishlistItems, previewSavingsPlan } from "../lib/api";
import { formatMinorUnitsAsEuro, parseAmountToMinorUnits } from "../lib/money";
import type {
  BudgetSummary,
  SavingsGoal,
  SavingsPlanPreview,
  SavingsPlanningMode,
  WishlistItem,
} from "../lib/types";
import { SavingsGoalsPage } from "./SavingsGoalsPage";
import { WishlistPage } from "./WishlistPage";
import "./savingsPlanning.css";

type SavingsTab = "overview" | "goals" | "wishes" | "analysis";

const TABS: Array<{ id: SavingsTab; label: string }> = [
  { id: "overview", label: "Übersicht" },
  { id: "goals", label: "Spartöpfe" },
  { id: "wishes", label: "Wünsche" },
  { id: "analysis", label: "Analyse" },
];

function normalizedTab(value: string | null): SavingsTab {
  return TABS.some((tab) => tab.id === value) ? (value as SavingsTab) : "overview";
}

function GoalCockpitRow({ goal }: { goal: SavingsGoal }) {
  const { formatDate } = useFormatDate();
  const progress = Math.max(
    0,
    Math.min(
      Math.round((goal.current_amount_minor / Math.max(goal.target_amount_minor, 1)) * 100),
      100,
    ),
  );
  const projected = goal.projected_completion_date;
  return (
    <article className="savings-cockpit-row">
      <div className="savings-cockpit-row__identity">
        <div>
          <strong>{goal.name}</strong>
          <span>
            Priorität {goal.priority ?? 3} ·{" "}
            {goal.include_in_planning ? "Im Monatsplan" : "Nicht eingeplant"}
          </span>
        </div>
      </div>
      <div className="savings-cockpit-row__progress">
        <div className="savings-cockpit-progress-caption">
          <strong>{formatMinorUnitsAsEuro(goal.current_amount_minor)}</strong>
          <span>von {formatMinorUnitsAsEuro(goal.target_amount_minor)}</span>
        </div>
        <div
          className="goal-progress"
          role="progressbar"
          aria-label={`${goal.name}: ${progress} Prozent erreicht`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
        >
          <span className="goal-progress__bar" style={{ width: `${progress}%` }} />
        </div>
        <span>{progress} %</span>
      </div>
      <div className="savings-cockpit-row__numbers">
        <span>
          <small>Monatsplan</small>
          <strong>
            {goal.include_in_planning
              ? formatMinorUnitsAsEuro(goal.effective_monthly_reserve_minor ?? 0)
              : "—"}
          </strong>
        </span>
        <span>
          <small>Erwartetes Ziel</small>
          <strong>{projected ? formatDate(projected) : "Nicht berechnet"}</strong>
          {goal.planning_status === "overdue" && (
            <small className="savings-warning-text">Zieltermin überschritten</small>
          )}
          {goal.planning_status === "incomplete" && <small>Plan ergänzen</small>}
        </span>
      </div>
    </article>
  );
}

function OverviewTab({
  goals,
  budget,
  wishes,
  wishesLoading,
  wishesError,
  onOpen,
  goalsLoading,
  goalsError,
  budgetLoading,
  budgetError,
}: {
  goals: SavingsGoal[];
  budget?: BudgetSummary;
  wishes: WishlistItem[];
  wishesLoading: boolean;
  wishesError: boolean;
  onOpen: (tab: SavingsTab) => void;
  goalsLoading: boolean;
  goalsError: boolean;
  budgetLoading: boolean;
  budgetError: boolean;
}) {
  const active = goals.filter((goal) => goal.status === "active");
  const totalTarget = active.reduce((sum, goal) => sum + goal.target_amount_minor, 0);
  const saved = active.reduce((sum, goal) => sum + goal.current_amount_minor, 0);
  const missing = active.reduce(
    (sum, goal) => sum + Math.max(goal.target_amount_minor - goal.current_amount_minor, 0),
    0,
  );
  const reached = goals.filter((goal) => goal.status === "reached").length;
  const openWishes = wishes
    .filter((wish) => (wish.status ?? "open") === "open")
    .sort((a, b) => a.priority - b.priority);
  const readyWishes = openWishes.filter((wish) => wish.buy_traffic_light === "green").length;

  const goalNumbersAvailable = !goalsLoading && !goalsError;
  return (
    <div className="savings-tab-stack">
      <section className="card savings-overview-summary" aria-label="Sparplanung im Überblick">
        <div className="savings-overview-metric">
          <span>Bereits gespart</span>
          <strong>{goalNumbersAvailable ? formatMinorUnitsAsEuro(saved) : "—"}</strong>
          <small>Stand der aktiven Spartöpfe</small>
        </div>
        <div className="savings-overview-metric">
          <span>Aktive Zielsumme</span>
          <strong>{goalNumbersAvailable ? formatMinorUnitsAsEuro(totalTarget) : "—"}</strong>
          <small>
            {goalNumbersAvailable
              ? `${active.length} aktiv · ${reached} erreicht`
              : goalsError
                ? "Spartöpfe nicht verfügbar"
                : "Wird geladen …"}
          </small>
        </div>
        <div className="savings-overview-metric">
          <span>Noch offen</span>
          <strong>{goalNumbersAvailable ? formatMinorUnitsAsEuro(missing) : "—"}</strong>
          <small>Fehlende Beträge je Ziel</small>
        </div>
        <div className="savings-overview-metric">
          <span>Spartöpfe pro Monat</span>
          <strong>
            {budget && !budgetError
              ? formatMinorUnitsAsEuro(budget.goal_reserves_monthly_minor)
              : "—"}
          </strong>
          <small>Kalkulatorische Rücklagen</small>
        </div>
      </section>
      {budget && !budgetError ? (
        <section
          className={`card savings-month-plan ${budget.planning_truly_free_minor < 0 ? "savings-month-plan--gap" : ""}`}
          aria-labelledby="savings-month-plan-title"
        >
          <div className="savings-month-plan-heading">
            <div>
              <span className="savings-quiet-label">Monatsplan · kalkulatorisch</span>
              <h2 id="savings-month-plan-title">
                {budget.planning_truly_free_minor < 0
                  ? "Monatliche Planungslücke"
                  : "Nach der Planung frei"}
              </h2>
              <strong className="savings-month-plan-number">
                {formatMinorUnitsAsEuro(budget.planning_truly_free_minor)}
              </strong>
            </div>
            <div className="savings-month-plan-breakdown">
              <span>
                Rücklagen gesamt{" "}
                <strong>{formatMinorUnitsAsEuro(budget.total_calculational_reserves_minor)}</strong>
              </span>
              <span>
                Davon Spartöpfe{" "}
                <strong>{formatMinorUnitsAsEuro(budget.goal_reserves_monthly_minor)}</strong>
              </span>
              <small>
                {budget.variable_planned_budget_minor === 0
                  ? "Vorläufig: variable Monatsbudgets sind 0. "
                  : ""}
                Rechnerische Planung, kein Kontostand.
              </small>
            </div>
            <div className="savings-overview-actions">
              <button className="btn-secondary" type="button" onClick={() => onOpen("analysis")}>
                Sparzeit berechnen
              </button>
              <TheaPromptButton question="Prüfe meine aktuellen Spartöpfe und den kalkulatorischen Monatsplan. Welche Ziele sind im Plan, welche sind kritisch und wo besteht eine monatliche Lücke? Erkläre die Datengrundlage und schlage Optionen vor, ohne etwas zu ändern.">
                Thea fragen
              </TheaPromptButton>
            </div>
          </div>
          <details className="savings-month-plan-details">
            <summary>Aufschlüsselung des Monatsplans</summary>
            <SavingsPlanningEquation budget={budget} />
          </details>
        </section>
      ) : (
        <p className={budgetError ? "status-error" : "placeholder-note"}>
          {budgetError
            ? "Monatsplan konnte nicht geladen werden."
            : budgetLoading
              ? "Monatsplan wird geladen …"
              : "Monatsplan nicht verfügbar."}
        </p>
      )}
      <div className="savings-overview-workspace">
        <section
          className="card savings-overview-section"
          aria-labelledby="active-saving-pots-title"
        >
          <div className="goal-section-toolbar">
            <div>
              <h2 id="active-saving-pots-title" className="goal-section-title">
                Aktive Spartöpfe
              </h2>
              <p className="goal-section-hint">Fortschritt und Monatsplanung</p>
            </div>
            <button type="button" className="btn-secondary" onClick={() => onOpen("goals")}>
              Spartöpfe verwalten
            </button>
          </div>
          {goalsLoading ? (
            <p className="placeholder-note">Spartöpfe werden geladen …</p>
          ) : goalsError ? (
            <p className="status-error" role="alert">
              Spartöpfe konnten nicht geladen werden.
            </p>
          ) : active.length === 0 ? (
            <div className="savings-empty-state">
              <strong>Noch kein aktiver Spartopf</strong>
              <span>Lege im Tab „Spartöpfe“ ein Ziel mit Termin oder Monatsbetrag an.</span>
            </div>
          ) : (
            <div className="savings-cockpit-list">
              {active
                .sort((a, b) => (a.priority ?? 3) - (b.priority ?? 3))
                .map((goal) => (
                  <GoalCockpitRow key={goal.id} goal={goal} />
                ))}
            </div>
          )}
        </section>
        <section
          className="card savings-overview-section"
          aria-labelledby="savings-overview-wishes-title"
        >
          <div className="goal-section-toolbar">
            <div>
              <h2 id="savings-overview-wishes-title" className="goal-section-title">
                Offene Wünsche
              </h2>
              <p className="goal-section-hint">
                {wishesLoading || wishesError
                  ? "Kaufplanung"
                  : `${openWishes.length} offen · ${readyWishes} laut Planung leistbar`}
              </p>
            </div>
            <button type="button" className="btn-secondary" onClick={() => onOpen("wishes")}>
              Wünsche ansehen
            </button>
          </div>
          {wishesLoading ? (
            <p className="placeholder-note">Wünsche werden geladen …</p>
          ) : wishesError ? (
            <p className="status-error" role="alert">
              Wünsche konnten nicht geladen werden.
            </p>
          ) : openWishes.length === 0 ? (
            <p className="placeholder-note">Noch keine offenen Wünsche.</p>
          ) : (
            <div className="savings-overview-wish-list">
              {openWishes.slice(0, 4).map((wish) => (
                <div className="savings-overview-wish" key={wish.id}>
                  <div>
                    <strong>{wish.name}</strong>
                    <small>
                      Priorität {wish.priority} · {wish.goal_id ? "Mit Spartopf" : "Ohne Spartopf"}
                    </small>
                  </div>
                  <div>
                    <strong>{formatMinorUnitsAsEuro(wish.price_minor)}</strong>
                    <span
                      className={`status-badge status-badge--${wish.buy_traffic_light === "green" ? "positive" : wish.buy_traffic_light === "yellow" ? "highlight" : "neutral"}`}
                    >
                      {wish.buy_traffic_light === "green"
                        ? "Laut Planung leistbar"
                        : wish.buy_traffic_light === "yellow"
                          ? "Bald leistbar"
                          : "Noch sparen"}
                    </span>
                  </div>
                </div>
              ))}
              {openWishes.length > 4 && (
                <p className="placeholder-note">+ {openWishes.length - 4} weitere Wünsche</p>
              )}
            </div>
          )}
          <p className="savings-quiet-note">
            Wünsche sind keine zusätzlichen Rücklagen, solange kein Spartopf dafür eingeplant ist.
          </p>
        </section>
      </div>
    </div>
  );
}

function AnalysisTab({
  goals,
  budget,
  budgetLoading,
  budgetError,
  goalsLoading,
  goalsError,
}: {
  goals: SavingsGoal[];
  budget?: BudgetSummary;
  budgetLoading: boolean;
  budgetError: boolean;
  goalsLoading: boolean;
  goalsError: boolean;
}) {
  const { session } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const { formatDate } = useFormatDate();
  const [targetEuro, setTargetEuro] = useState("");
  const [currentEuro, setCurrentEuro] = useState("");
  const [mode, setMode] = useState<SavingsPlanningMode>("target_date");
  const [targetDate, setTargetDate] = useState("");
  const [monthlyEuro, setMonthlyEuro] = useState("");
  const [validationError, setValidationError] = useState("");
  const previewMutation = useMutation<
    SavingsPlanPreview,
    Error,
    {
      target: number;
      current: number;
      monthly: number | null;
      mode: SavingsPlanningMode;
      date: string;
    }
  >({
    mutationFn: ({ target, current, monthly, mode: requestedMode, date }) =>
      previewSavingsPlan(session!.access_token, selectedHouseholdId!, {
        target_amount_minor: target,
        current_amount_minor: current,
        planning_mode: requestedMode,
        target_date: requestedMode === "target_date" ? date : null,
        monthly_contribution_minor: requestedMode === "monthly_amount" ? monthly : null,
      }),
  });
  const contributing = goals.filter(
    (goal) =>
      goal.status === "active" &&
      goal.include_in_planning &&
      (goal.effective_monthly_reserve_minor ?? 0) > 0,
  );
  const gap = budget ? Math.max(-budget.planning_truly_free_minor, 0) : 0;
  const previewMatches =
    previewMutation.variables &&
    previewMutation.variables.target === parseAmountToMinorUnits(targetEuro) &&
    previewMutation.variables.current ===
      (currentEuro.trim() ? parseAmountToMinorUnits(currentEuro) : 0) &&
    previewMutation.variables.mode === mode &&
    (mode === "target_date"
      ? previewMutation.variables.date === targetDate
      : previewMutation.variables.monthly === parseAmountToMinorUnits(monthlyEuro));
  const submitPreview = (event: React.FormEvent) => {
    event.preventDefault();
    const target = parseAmountToMinorUnits(targetEuro);
    const current = currentEuro.trim() ? parseAmountToMinorUnits(currentEuro) : 0;
    const monthly = monthlyEuro.trim() ? parseAmountToMinorUnits(monthlyEuro) : null;
    if (target == null || target <= 0 || current == null || current < 0)
      return setValidationError("Bitte gültige Beträge angeben.");
    if (mode === "target_date" && !targetDate)
      return setValidationError("Bitte ein Zieldatum wählen.");
    if (mode === "monthly_amount" && (monthly == null || monthly <= 0))
      return setValidationError("Bitte einen positiven Monatsbetrag angeben.");
    setValidationError("");
    previewMutation.mutate({ target, current, monthly, mode, date: targetDate });
  };

  return (
    <div className="savings-analysis-grid">
      <section
        className={`card savings-capacity-card ${gap > 0 ? "savings-capacity-card--gap" : ""}`}
      >
        <span className="status-badge status-badge--highlight">Kalkulatorisch</span>
        <h2>
          {!budget || budgetError
            ? "Monatsplan noch nicht verfügbar"
            : gap > 0
              ? "Die Rücklagen passen noch nicht ins Monatsbudget"
              : "Die Rücklagen passen ins Monatsbudget"}
        </h2>
        <p>
          {!budget || budgetError
            ? budgetLoading
              ? "Monatsplan wird geladen …"
              : budgetError
                ? "Monatsplan konnte nicht geladen werden."
                : "Keine Berechnungsgrundlage vorhanden."
            : gap > 0
              ? `Es fehlen monatlich ${formatMinorUnitsAsEuro(gap)}.`
              : `Nach allen Planungsschichten bleiben ${formatMinorUnitsAsEuro(budget?.planning_truly_free_minor ?? 0)} wirklich frei.`}
        </p>
        {budget && !budgetError && budget.variable_planned_budget_minor === 0 && (
          <small className="placeholder-note">
            Vorläufiger Wert: Die variablen Monatsbudgets sind noch 0.
          </small>
        )}
        {budget && !budgetError && (
          <>
            <details className="savings-month-plan-details">
              <summary>Aufschlüsselung des Monatsplans</summary>
              <SavingsPlanningEquation budget={budget} />
            </details>
            <TheaPromptButton question="Analysiere meinen Monatsplan und die eingeplanten Spartöpfe. Zeige mir mögliche Planungsalternativen und erkläre ihre Auswirkungen. Ändere nichts.">
              Plan mit Thea besprechen
            </TheaPromptButton>
          </>
        )}
        <div className="savings-contribution-list">
          <h3>Beitrag je Spartopf</h3>
          {goalsLoading ? (
            <p className="placeholder-note">Spartöpfe werden geladen …</p>
          ) : goalsError ? (
            <p className="status-error" role="alert">
              Spartöpfe konnten nicht geladen werden.
            </p>
          ) : contributing.length === 0 ? (
            <p className="placeholder-note">Noch kein Spartopf ist im Monatsplan aktiv.</p>
          ) : (
            contributing.map((goal) => (
              <div key={goal.id}>
                <span>{goal.name}</span>
                <strong>{formatMinorUnitsAsEuro(goal.effective_monthly_reserve_minor)}</strong>
              </div>
            ))
          )}
        </div>
      </section>

      <section className="card savings-whatif-card">
        <div>
          <span className="status-badge status-badge--neutral">Was wäre, wenn?</span>
          <h2>Sparzeit berechnen</h2>
          <p className="placeholder-note">Ohne einen Spartopf anzulegen.</p>
        </div>
        <form onSubmit={submitPreview} className="savings-whatif-form">
          <label className="field-label">
            Zielbetrag
            <input
              className="field-input"
              inputMode="decimal"
              placeholder="1.500,00"
              value={targetEuro}
              onChange={(event) => setTargetEuro(event.target.value)}
            />
          </label>
          <label className="field-label">
            Bereits gespart
            <input
              className="field-input"
              inputMode="decimal"
              placeholder="0,00"
              value={currentEuro}
              onChange={(event) => setCurrentEuro(event.target.value)}
            />
          </label>
          <label className="field-label">
            Berechnung
            <select
              className="field-input"
              value={mode}
              onChange={(event) => setMode(event.target.value as SavingsPlanningMode)}
            >
              <option value="target_date">Rate bis Zieltermin</option>
              <option value="monthly_amount">Zieltermin aus Monatsbetrag</option>
            </select>
          </label>
          {mode === "target_date" ? (
            <label className="field-label">
              Gewünschtes Datum
              <input
                type="date"
                className="field-input"
                value={targetDate}
                onChange={(event) => setTargetDate(event.target.value)}
              />
            </label>
          ) : (
            <label className="field-label">
              Monatsbetrag
              <input
                className="field-input"
                inputMode="decimal"
                placeholder="50,00"
                value={monthlyEuro}
                onChange={(event) => setMonthlyEuro(event.target.value)}
              />
            </label>
          )}
          {(validationError || previewMutation.isError) && (
            <p className="goal-form-error" role="alert">
              {validationError || "Berechnung fehlgeschlagen."}
            </p>
          )}
          <button
            className="btn-primary"
            type="submit"
            disabled={previewMutation.isPending || !session || !selectedHouseholdId}
          >
            {previewMutation.isPending ? "Berechnet …" : "Sparplan berechnen"}
          </button>
        </form>
        {previewMutation.data && previewMatches && (
          <div className="savings-whatif-result" aria-live="polite">
            <span>Ergebnis</span>
            {previewMutation.data.planning_mode === "target_date" ? (
              <strong>
                {formatMinorUnitsAsEuro(previewMutation.data.monthly_required_minor)} pro Monat
              </strong>
            ) : (
              <strong>
                Ziel voraussichtlich{" "}
                {previewMutation.data.projected_completion_date
                  ? formatDate(previewMutation.data.projected_completion_date)
                  : "nicht erreichbar"}
              </strong>
            )}
            <small>
              Annahme: eine Einzahlung je Monat; Centbeträge werden zugunsten des Zieltermins
              aufgerundet.
            </small>
            {budget && !budgetError && previewMutation.data.effective_monthly_reserve_minor > 0 && (
              <small>
                {previewMutation.data.effective_monthly_reserve_minor >
                budget.planning_truly_free_minor
                  ? "Der zusätzliche Monatsbetrag übersteigt den derzeit rechnerisch freien Betrag."
                  : "Der zusätzliche Monatsbetrag liegt innerhalb des derzeit rechnerisch freien Betrags."}{" "}
                Es wird nichts gespeichert.
              </small>
            )}
          </div>
        )}
        {previewMutation.data && !previewMatches && (
          <p className="placeholder-note" role="status">
            Eingaben geändert – bitte neu berechnen.
          </p>
        )}
      </section>
    </div>
  );
}

export function SavingsPlanningPage() {
  const { session } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = normalizedTab(searchParams.get("tab"));
  const householdId = selectedHouseholdId ?? "";
  const today = new Date();
  const goalsQuery = useQuery<SavingsGoal[]>({
    queryKey: ["goals", householdId],
    queryFn: () => listGoals(session!.access_token, householdId),
    enabled: Boolean(session && householdId),
  });
  const budgetQuery = useQuery<BudgetSummary>({
    queryKey: ["budget", householdId, today.getFullYear(), today.getMonth() + 1],
    queryFn: () =>
      getBudgetSummary(
        session!.access_token,
        householdId,
        today.getFullYear(),
        today.getMonth() + 1,
      ),
    enabled: Boolean(session && householdId),
  });
  const wishesQuery = useQuery<WishlistItem[]>({
    queryKey: ["wishlist", householdId],
    queryFn: () => listWishlistItems(session!.access_token, householdId),
    enabled: Boolean(session && householdId && activeTab === "overview"),
  });
  const openTab = (tab: SavingsTab) => setSearchParams({ tab });

  return (
    <section className="page savings-planning-page" data-testid="page-savings-planning">
      <div className="page-header savings-planning-header">
        <div>
          <h1 className="page-heading">Sparen & Wünsche</h1>
          <p className="placeholder-note">Ziele, Wünsche und monatliche Rücklagen im Blick.</p>
        </div>
      </div>
      <nav className="savings-tabs" aria-label="Sparen und Wünsche">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`savings-tab ${activeTab === tab.id ? "savings-tab--active" : ""}`}
            aria-current={activeTab === tab.id ? "page" : undefined}
            onClick={() => openTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>
      <div className="savings-tab-content">
        {activeTab === "overview" && (
          <OverviewTab
            goals={goalsQuery.data ?? []}
            budget={budgetQuery.data}
            wishes={wishesQuery.data ?? []}
            wishesLoading={wishesQuery.isPending}
            wishesError={wishesQuery.isError}
            onOpen={openTab}
            goalsLoading={goalsQuery.isPending}
            goalsError={goalsQuery.isError}
            budgetLoading={budgetQuery.isPending}
            budgetError={budgetQuery.isError}
          />
        )}
        {activeTab === "goals" && <SavingsGoalsPage embedded />}
        {activeTab === "wishes" && <WishlistPage embedded />}
        {activeTab === "analysis" && (
          <AnalysisTab
            key={householdId}
            goals={goalsQuery.data ?? []}
            budget={budgetQuery.data}
            budgetLoading={budgetQuery.isPending}
            budgetError={budgetQuery.isError}
            goalsLoading={goalsQuery.isPending}
            goalsError={goalsQuery.isError}
          />
        )}
      </div>
    </section>
  );
}
