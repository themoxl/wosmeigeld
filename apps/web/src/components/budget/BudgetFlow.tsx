import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { DetailPanel } from "../DetailPanel";
import { ProgressBar } from "../ProgressBar";
import { rateFixedCostsRatio } from "../../hooks/useContracts";
import { formatMonthYear } from "../../lib/dates";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import type { BudgetSummary } from "../../lib/types";
import "./BudgetFlow.css";

/**
 * BudgetFlow - der rote Faden der Budgetseite.
 *
 * WARUM ZWEI BLOECKE (und nicht eine einzige Kachelwand):
 * Auf der Budgetseite treffen zwei Geldbegriffe aufeinander, die niemals in
 * derselben Summe stehen duerfen.
 *
 * BLOCK 1 - "Vorausschau (Vertraege und Ruecklagen)": erwartete Einnahmen
 * minus regelmaessige Vertraege, geglaettete Quartals-/Jahreskosten, uebrige
 * Kategorie-Planbetraege und aktivierte Sparziele. Reine Erwartung, dazu
 * existiert keine einzige Buchung. Diese Kette rechnet das Backend fertig aus
 * (planning_expected_income_minor ... planning_truly_free_minor); hier wird sie
 * nur sichtbar gemacht, nicht nachgerechnet.
 *
 * BLOCK 2 - "Diesen Monat gebucht": Planbetraege der Ausgabenkategorien gegen
 * tatsaechlich gebuchte Ausgaben, dazu Rest und Sparquote. Gebuchte
 * Wirklichkeit, keine Erwartung.
 *
 * Beide Bloecke duerfen unterschiedliche Zahlen zeigen und duerfen NICHT
 * addiert werden: eine bereits abgebuchte Vertragsrate steckt gleichzeitig im
 * Vertragsbetrag (Block 1) und im Ist der Kategorie (Block 2).
 * total_planned_minor + fixed_costs_monthly_minor ist deshalb immer falsch.
 *
 * Merksatz zur Zuordnung eines Feldes: alles mit "planning", "contract" oder
 * "reserve" im Namen gehoert in Block 1, alles mit "spent", "remaining",
 * "rollover" oder "savings_rate" in Block 2.
 */

export interface BudgetFlowProps {
  /** Monatsantwort des Backends (GET /v1/budgets/{year}/{month}). */
  budget: BudgetSummary;
  /**
   * Steuert, ob der Wasserfall ueber Stufe 2 hinaus laeuft. Aus = die Seite
   * zeigt nur gebuchtes Geld plus Vertraege; an = zusaetzlich Ruecklagen,
   * Sparziele und "wirklich frei". Der Zustand liegt bewusst bei der Seite,
   * weil er dort persistiert wird.
   */
  includeReserves: boolean;
  /** Wird mit dem neuen Zustand des Schalters gerufen. */
  onIncludeReservesChange: (value: boolean) => void;
  forecastOpen: boolean;
  onForecastOpenChange: (open: boolean) => void;
  /**
   * Oeffnet den Ruecklagen-Tab. Der Link daneben traegt zwar die passende
   * Adresse, aber der Tab der Budgetseite liegt in deren Zustand und liest die
   * Adresse nur beim ersten Rendern - ohne diesen Rueckruf wuerde ein Klick die
   * URL setzen und die Seite danach sofort wieder auf "monthly" zurueckschreiben.
   */
  onOpenReserves: () => void;
  /** Angezeigter Monat - nur fuer den Link in den Ruecklagen-Tab. */
  year: number;
  month: number;
}

type FlowTone = "positive" | "warning" | "highlight" | "neutral";

/**
 * Robustheit gegen unvollstaendige Antworten: ein fehlendes Feld darf keine
 * NaN-Kaskade in Betraegen und Balkenbreiten ausloesen. Lieber eine ehrliche
 * 0 als ein "NaN EUR" in einer Finanzoberflaeche.
 */
function num(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Anteil an der Bezugsgroesse in Prozent, hart auf 0-100 begrenzt.
 * Gibt `null` zurueck, wenn es keine sinnvolle Bezugsgroesse gibt (0 oder
 * negativ) - dann darf gar kein Balken behauptet werden.
 */
function sharePercent(value: number, basis: number): number | null {
  if (basis <= 0) {
    return null;
  }
  const percent = (value / basis) * 100;
  if (!Number.isFinite(percent)) {
    return null;
  }
  return Math.min(100, Math.max(0, percent));
}

function formatShare(percent: number | null): string {
  return percent === null ? "–" : `${Math.round(percent)} % der Einnahmen`;
}

/**
 * Balken der Kette: bewusst handgemacht statt <ProgressBar>. Die Kette
 * braucht zwei Hoehen (Stufe kraeftig, Abzug leise), eine Beschriftung
 * darunter und keine eigene ARIA-Rolle - der Prozentwert steht als echter Text
 * daneben, ein zweites role="progressbar" je Zeile waere fuer Screenreader nur
 * Laerm. <ProgressBar> bleibt dort, wo es hingehoert: Fixkostenquote und
 * Gebucht/Geplant, beide mit genau einer Bedeutung.
 */
function FlowMeter({ percent, tone }: { percent: number | null; tone: FlowTone }) {
  return (
    <div className="budget-flow__meter">
      <div className="budget-flow__bar" aria-hidden="true">
        <div
          className={`budget-flow__bar-fill budget-flow__bar-fill--${tone}`}
          style={{ width: `${percent ?? 0}%` }}
        />
      </div>
      <span className="budget-flow__share">{formatShare(percent)}</span>
    </div>
  );
}

function FlowStage({
  rank,
  label,
  hint,
  amount,
  basis,
  tone,
  variant = "step",
  testId,
  children,
}: {
  rank: number;
  label: string;
  hint: string;
  amount: number;
  basis: number;
  tone: FlowTone;
  /** "result" markiert das Endergebnis, "gap" zusaetzlich eine Unterdeckung. */
  variant?: "step" | "result" | "gap";
  testId: string;
  children?: ReactNode;
}) {
  const amountTone =
    variant === "gap" ? "warning" : variant === "result" || tone === "positive" ? "positive" : "";
  return (
    <li
      className={`budget-flow__row budget-flow__row--stage budget-flow__row--${variant}`}
      data-testid={testId}
    >
      <span className="budget-flow__rank" aria-hidden="true">
        {rank}
      </span>
      <strong className="budget-flow__label">{label}</strong>
      <span
        className={`budget-flow__amount ${amountTone ? `budget-flow__amount--${amountTone}` : ""}`}
      >
        {formatMinorUnitsAsEuro(amount)}
      </span>
      <div className="budget-flow__main">
        <small className="budget-flow__hint">{hint}</small>
        {children}
      </div>
      <FlowMeter percent={sharePercent(amount, basis)} tone={tone} />
    </li>
  );
}

function FlowDeduction({
  label,
  hint,
  amount,
  basis,
  tone,
  reserve = false,
  testId,
  children,
}: {
  label: string;
  hint: string;
  amount: number;
  basis: number;
  tone: FlowTone;
  /** Gestrichelte Goldkante = Ruecklage, wie in .planning-equation__row--reserve. */
  reserve?: boolean;
  testId: string;
  children?: ReactNode;
}) {
  return (
    <li
      className={`budget-flow__row budget-flow__row--deduction ${
        reserve ? "budget-flow__row--reserve" : ""
      }`}
      data-testid={testId}
    >
      <span className="budget-flow__sign" aria-hidden="true">
        −
      </span>
      <span className="budget-flow__label budget-flow__label--quiet">{label}</span>
      <span className="budget-flow__amount budget-flow__amount--quiet">
        −{formatMinorUnitsAsEuro(amount)}
      </span>
      <div className="budget-flow__main">
        <small className="budget-flow__hint">{hint}</small>
        {children}
      </div>
      <FlowMeter percent={sharePercent(amount, basis)} tone={tone} />
    </li>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="budget-flow__fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

export function BudgetFlow({
  budget,
  includeReserves,
  onIncludeReservesChange,
  forecastOpen,
  onForecastOpenChange,
  onOpenReserves,
  year,
  month,
}: BudgetFlowProps) {
  // --- Block 1: Vorausschau -------------------------------------------------
  //
  // Anker der Kette ist planning_expected_income_minor, NICHT income_basis_minor.
  // Die beiden Groessen sind absichtlich verschieden: die Planung bevorzugt den
  // Vertragswert (fällt nur ohne Einnahmevertrag auf das Monats-Ist zurück),
  // die Quotenbasis bevorzugt umgekehrt das Ist. Nur mit dem Planungsanker
  // treffen die vom Backend gelieferten Zwischenergebnisse exakt zu.
  const expectedIncome = num(budget.planning_expected_income_minor);
  const regularFixed = num(budget.regular_fixed_costs_monthly_minor);
  const fixedReserves = num(budget.fixed_cost_reserves_monthly_minor);
  const variablePlanned = num(budget.variable_planned_budget_minor);
  const goalReserves = num(budget.goal_reserves_monthly_minor);
  const surplusBeforeGoals = num(budget.surplus_before_goal_reserves_minor);
  const trulyFree = num(budget.planning_truly_free_minor);
  const incomeBasis = num(budget.income_basis_minor);

  // Reihenfolge der Abzuege bewusst wie im Backend
  // (budget_service.get_budget_summary):
  //   erwartete Einnahmen − regelmaessige Fixkosten − Fixkosten-Ruecklagen
  //   − variable Planbetraege = surplus_before_goal_reserves_minor
  //   − aktivierte Sparziele = planning_truly_free_minor
  // Die Fixkosten-Ruecklagen stehen also VOR und nicht nach der Stufe "frei vor
  // Sparzielen" - zoege man sie darunter, waere die angezeigte Stufe 3 um genau
  // diesen Betrag falsch.
  //
  // Stufe 2 wird hier gerechnet und nicht aus available_after_fixed_minor
  // gelesen: jenes Feld ist income_basis_minor − fixed_costs_monthly_minor,
  // also eine ANDERE Einnahmenbasis minus ALLE auf den Monat normierten
  // Vertraege. In dieser Kette wuerden dadurch Quartals- und Jahresvertraege
  // doppelt zaehlen (einmal normiert, einmal als Ruecklage). Es steht deshalb
  // als klar benannte Nebenangabe im Hinweis der Fixkostenzeile.
  const afterRegularFixed = expectedIncome - regularFixed;

  const ratio = rateFixedCostsRatio(
    num(budget.fixed_costs_ratio_percent),
    num(budget.fixed_costs_monthly_minor),
  );
  const ratioKnown = ratio.tone !== "neutral";
  // Am Monatsersten ist noch nichts gebucht; dann rechnet das Backend gegen die
  // Einnahmevertraege. Ohne diesen Satz ist die Quote nicht nachrechenbar.
  const ratioBasisHint =
    budget.fixed_costs_income_basis === "contract"
      ? "Bezug: Einnahmen aus Verträgen (noch nichts gebucht)"
      : "Bezug: gebuchte Einnahmen dieses Monats";
  const incomeSourceHint =
    budget.planning_income_basis === "contract"
      ? "aus Einnahmeverträgen"
      : "aus dem Monats-Ist (keine Einnahmeverträge hinterlegt)";

  const plannedIncome = num(budget.total_planned_income_minor);
  const rolloverIncome = num(budget.total_rollover_income_minor);
  const incomeRemaining = num(budget.total_income_remaining_minor);
  // Das Ist der EINNAHMEKATEGORIEN, aus der Backend-Identitaet
  // total_income_remaining = Plan + Uebertrag - Ist zurueckgerechnet. Bewusst
  // NICHT total_income_minor: dort stecken zusaetzlich Zufluesse ohne
  // Kategorie, die zu keinem Plan gehoeren. Stuende der groessere Wert hier,
  // ergaeben Plan, Ist und "noch ausstehend" auf derselben Karte keine
  // Rechnung mehr - 6.899 Plan, 6.900 eingegangen und trotzdem 99 ausstehend.
  const incomeOnCategories = plannedIncome + rolloverIncome - incomeRemaining;
  // Genau diese Differenz ist der Grund, warum die Bezugsgroesse groesser sein
  // kann als das Ist der Einnahmekategorien.
  const uncategorizedIncome = num(budget.total_income_minor) - incomeOnCategories;

  const excludedContract = num(budget.variable_planned_excluded_contract_minor);
  const excludedGoalSavings = num(budget.variable_planned_excluded_goal_savings_minor);
  // Herausgerechnet wird der VOLLE Planbetrag der betroffenen Kategorie, nicht
  // der Vertragsbetrag. "Steckt schon im Vertrag" waere deshalb falsch, sobald
  // der Plan groesser ist als der Vertrag (600 EUR Lebensmittelplan, 20 EUR
  // Abo-Vertrag auf derselben Kategorie).
  const excludedHints = [
    excludedContract !== 0
      ? `${formatMinorUnitsAsEuro(excludedContract)} Planbeträge liegen auf Kategorien mit gezähltem Vertrag und bleiben hier außen vor`
      : null,
    excludedGoalSavings !== 0
      ? `${formatMinorUnitsAsEuro(excludedGoalSavings)} Planbeträge auf Sparkategorien bleiben außen vor, weil die Sparziele unten stehen`
      : null,
  ].filter((entry): entry is string => entry !== null);

  // --- Block 2: gebuchtes Geld ---------------------------------------------
  const totalPlanned = num(budget.total_planned_minor);
  const totalRollover = num(budget.total_rollover_minor);
  const totalSpent = num(budget.total_spent_minor);
  const totalRemaining = num(budget.total_remaining_minor);
  const uncategorized = num(budget.uncategorized_spent_minor);
  const planBasis = totalPlanned + totalRollover;
  const bookedOverspent = planBasis > 0 && totalSpent > planBasis;
  const forecastAmount = includeReserves ? trulyFree : afterRegularFixed;

  return (
    <div className="budget-flow" data-testid="budget-flow">
      <section className="budget-flow__panel budget-flow__panel--booked" aria-label="Monatswerte">
        <dl className="budget-flow__booked-grid">
          <div className="budget-flow__stat">
            <dt className="budget-flow__stat-label" title="Geplante Ausgaben">
              Plan
            </dt>
            <dd className="budget-flow__stat-value">{formatMinorUnitsAsEuro(totalPlanned)}</dd>
            {totalRollover !== 0 && (
              <dd className="budget-flow__stat-hint">
                Übertrag: {formatMinorUnitsAsEuro(totalRollover)}
              </dd>
            )}
          </div>
          <div className="budget-flow__stat">
            <dt className="budget-flow__stat-label" title="Gebuchte Ausgaben">
              Gebucht
            </dt>
            <dd className="budget-flow__stat-value">{formatMinorUnitsAsEuro(totalSpent)}</dd>
          </div>
          <div className="budget-flow__stat">
            <dt className="budget-flow__stat-label" title="Plan plus Übertrag minus Gebucht">
              Verbleibend
            </dt>
            <dd
              className={`budget-flow__stat-value ${
                totalRemaining < 0
                  ? "budget-flow__amount--warning"
                  : "budget-flow__amount--positive"
              }`}
            >
              {formatMinorUnitsAsEuro(totalRemaining)}
            </dd>
          </div>
          <div className="budget-flow__stat">
            <dt className="budget-flow__stat-label" title="Einnahmen minus Ausgaben, je Einnahmen">
              Sparquote
            </dt>
            <dd className="budget-flow__stat-value">
              {num(budget.savings_rate_percent).toFixed(1).replace(".", ",")} %
            </dd>
          </div>
        </dl>

        <div className="budget-flow__booked-progress">
          <ProgressBar
            value={totalSpent}
            max={planBasis}
            tone={bookedOverspent ? "warning" : "positive"}
            testId="budget-booked-progress"
          />
          {planBasis <= 0 && totalRollover === 0 && (
            <span className="budget-flow__share">Kein Planbetrag</span>
          )}
          {totalRollover !== 0 && (
            <span className="budget-flow__share">
              {formatMinorUnitsAsEuro(planBasis)} inkl. Übertrag
            </span>
          )}
        </div>

        {uncategorized !== 0 && (
          <p className="budget-flow__warn" data-testid="budget-flow-uncategorized">
            Ohne Kategorie: {formatMinorUnitsAsEuro(uncategorized)}
          </p>
        )}
      </section>

      <section
        className="budget-flow__panel budget-flow__panel--forecast"
        aria-label="Vorausschau aus Verträgen und Rücklagen"
      >
        <div>
          <h2 className="budget-flow__title">Vorausschau</h2>
          <p className="budget-flow__stat-hint">
            {includeReserves ? "Frei nach Rücklagen" : "Nach regelmäßigen Fixkosten"}
          </p>
        </div>
        <strong
          className={`budget-flow__stat-value ${
            forecastAmount < 0 ? "budget-flow__amount--warning" : ""
          }`}
        >
          {formatMinorUnitsAsEuro(forecastAmount)}
        </strong>
        <button
          type="button"
          className="btn-secondary budget-flow__forecast-action"
          aria-haspopup="dialog"
          aria-expanded={forecastOpen}
          onClick={() => onForecastOpenChange(!forecastOpen)}
        >
          Berechnung
        </button>
      </section>

      {forecastOpen && (
        <DetailPanel
          title="Vorausschau"
          subtitle={formatMonthYear(new Date(year, month - 1, 1))}
          className="budget-flow-detail"
          onClose={() => onForecastOpenChange(false)}
        >
          <div className="budget-flow__toggle-row" data-testid="budget-flow-reserves-toggle">
            <div className="budget-flow__toggle-main">
              <label className="planning-checkbox">
                <input
                  type="checkbox"
                  checked={includeReserves}
                  onChange={(event) => onIncludeReservesChange(event.target.checked)}
                />
                Rücklagen in den Monatsplan einrechnen
              </label>
              <p className="budget-flow__toggle-hint">
                Bezieht variable Planbeträge, Fixkosten-Rücklagen und Sparziele ein.
              </p>
            </div>
            {includeReserves && (
              <div className="budget-flow__toggle-aside">
                <div className="budget-flow__aside-fact">
                  <span>Empfohlene Rücklagen</span>
                  <strong>
                    {formatMinorUnitsAsEuro(num(budget.total_calculational_reserves_minor))}
                  </strong>
                </div>
                <Link
                  className="btn-secondary"
                  to={`/budget?tab=reserves&year=${year}&month=${month}`}
                  onClick={onOpenReserves}
                >
                  Rücklagen öffnen
                </Link>
              </div>
            )}
          </div>
          <ol className="budget-flow__ledger">
            <FlowStage
              rank={1}
              label="Einnahmen"
              hint={`Erwartet ${incomeSourceHint}`}
              amount={expectedIncome}
              basis={expectedIncome}
              tone="positive"
              testId="budget-flow-stage-income"
            >
              <dl className="budget-flow__facts">
                <Fact
                  label="Plan der Einnahmekategorien"
                  value={formatMinorUnitsAsEuro(plannedIncome)}
                />
                <Fact
                  label="Auf Einnahmekategorien gebucht"
                  value={formatMinorUnitsAsEuro(incomeOnCategories)}
                />
                {(plannedIncome !== 0 || rolloverIncome !== 0) && (
                  <Fact
                    label={incomeRemaining >= 0 ? "Noch ausstehend" : "Mehr als geplant"}
                    value={formatMinorUnitsAsEuro(Math.abs(incomeRemaining))}
                  />
                )}
                {uncategorizedIncome !== 0 && (
                  <Fact
                    label="Zusätzlich ohne Kategorie eingegangen"
                    value={formatMinorUnitsAsEuro(uncategorizedIncome)}
                  />
                )}
                <Fact
                  label="Bezugsgröße aller Quoten"
                  value={formatMinorUnitsAsEuro(incomeBasis)}
                />
              </dl>
            </FlowStage>

            <FlowDeduction
              label="Regelmäßige Fixkosten"
              // fixed_costs_contract_count zaehlt ALLE laufenden
              // Ausgabenvertraege, der Betrag daneben nur die woechentlichen und
              // monatlichen. Die Zahl darf deshalb nicht so klingen, als gehoere
              // sie zu diesem Betrag.
              hint={`Nur wöchentliche und monatliche Ausgabenverträge · insgesamt ${budget.fixed_costs_contract_count} laufende Ausgabenverträge`}
              amount={regularFixed}
              basis={expectedIncome}
              tone="warning"
              testId="budget-flow-deduction-fixed"
            >
              <div className="budget-flow__ratio">
                <span className="budget-flow__ratio-label">Fixkostenquote</span>
                <span className="budget-flow__ratio-value" data-testid="budget-fixed-costs-ratio">
                  {ratioKnown ? `${budget.fixed_costs_ratio_percent.toFixed(1)} %` : "—"}
                </span>
                <ProgressBar
                  className="budget-flow__ratio-bar"
                  value={Math.min(100, Math.max(0, num(budget.fixed_costs_ratio_percent)))}
                  tone={ratio.tone}
                  testId="budget-fixed-costs-ratio-bar"
                />
                <span className={`status-badge status-badge--${ratio.tone}`}>{ratio.label}</span>
              </div>
              <small className="budget-flow__hint">
                {ratioBasisHint}. Alle Verträge auf den Monat umgelegt:{" "}
                {formatMinorUnitsAsEuro(num(budget.fixed_costs_monthly_minor))}. Danach übrig:{" "}
                {formatMinorUnitsAsEuro(num(budget.available_after_fixed_minor))}.
              </small>
            </FlowDeduction>

            <FlowStage
              rank={2}
              label="Nach regelmäßigen Fixkosten"
              hint="Erwartete Einnahmen minus wöchentliche und monatliche Verträge"
              amount={afterRegularFixed}
              basis={expectedIncome}
              tone="neutral"
              variant={afterRegularFixed < 0 ? "gap" : "step"}
              testId="budget-flow-stage-after-fixed"
            />

            {includeReserves && (
              <>
                <FlowDeduction
                  label="Fixkosten-Rücklagen"
                  hint={`${budget.fixed_cost_reserve_count} geglättete Quartals-, Halbjahres- oder Jahreskosten`}
                  amount={fixedReserves}
                  basis={expectedIncome}
                  tone="highlight"
                  reserve
                  testId="budget-flow-deduction-fixed-reserves"
                />

                <FlowDeduction
                  label="Variable Planbeträge"
                  hint={
                    excludedHints.length > 0
                      ? `Übrige Kategorie-Planbeträge · ${excludedHints.join(" · ")}`
                      : "Übrige Kategorie-Planbeträge; nichts wurde herausgerechnet"
                  }
                  amount={variablePlanned}
                  basis={expectedIncome}
                  tone="neutral"
                  testId="budget-flow-deduction-variable"
                />

                <FlowStage
                  rank={3}
                  label="Frei vor Sparzielen"
                  hint="Nach Verträgen, Rücklagen und variablen Planbeträgen"
                  amount={surplusBeforeGoals}
                  basis={expectedIncome}
                  tone="neutral"
                  variant={surplusBeforeGoals < 0 ? "gap" : "step"}
                  testId="budget-flow-stage-surplus"
                />

                <FlowDeduction
                  label="Aktivierte Sparziele"
                  hint={`${budget.goal_reserve_count} Sparziel(e) im Monatsplan`}
                  amount={goalReserves}
                  basis={expectedIncome}
                  tone="highlight"
                  reserve
                  testId="budget-flow-deduction-goals"
                />

                <FlowStage
                  rank={4}
                  label="Wirklich frei nach Rücklagen"
                  hint={
                    trulyFree < 0
                      ? "Die Planung hat eine monatliche Lücke – so viel fehlt jeden Monat"
                      : "Nach allen Planungsschichten übrig"
                  }
                  amount={trulyFree}
                  basis={expectedIncome}
                  tone={trulyFree < 0 ? "warning" : "positive"}
                  variant={trulyFree < 0 ? "gap" : "result"}
                  testId="budget-flow-stage-truly-free"
                />
              </>
            )}
          </ol>
        </DetailPanel>
      )}
    </div>
  );
}
