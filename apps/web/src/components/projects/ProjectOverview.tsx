import { Link } from "react-router-dom";
import { useEligibilityProfile, useFundingMatches } from "../../hooks/useFunding";
import { useFinancialSummary } from "../../hooks/useProjects";
import { useFormatDate } from "../../hooks/useProfile";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import {
  fundingCheckHref,
  projectHref,
  projectQuestion,
  projectTypeLabel,
  PROJECT_WARNING_LABELS,
} from "../../lib/planningPresentation";
import { regionLabel } from "../../lib/regions";
import type { MajorProject, ProjectScenario, ScenarioCalculation } from "../../lib/types";
import { TheaPromptButton } from "../thea/TheaPromptButton";

type Step = {
  title: string;
  detail: string;
  status: string;
  tone: "neutral" | "positive" | "warning";
  href: string;
  needsAttention: boolean;
};

export function ProjectOverview({
  project,
  scenario,
  calculation,
  calculationLoading,
  calculationError,
  scenarioCount,
  onEditSettings,
  canEdit,
}: {
  project: MajorProject;
  scenario: ProjectScenario | null;
  calculation?: ScenarioCalculation;
  calculationLoading: boolean;
  calculationError: boolean;
  scenarioCount: number;
  onEditSettings: () => void;
  canEdit: boolean;
}) {
  const scenarioId = scenario?.id ?? null;
  const financials = useFinancialSummary(project.id, scenarioId);
  const funding = useFundingMatches(project.id, scenarioId);
  const profile = useEligibilityProfile(project.id);
  const { formatDate } = useFormatDate();
  const summary = financials.data;
  const gap = summary?.funding_gap;
  const affordability = summary?.affordability;
  const cash = calculation?.project_cash_cost_minor;
  const hasCosts = cash != null && cash > 0;
  const money = (amount: number | null | undefined) =>
    amount == null ? "–" : formatMinorUnitsAsEuro(amount, project.currency);
  const positiveGap = (amount: number | null | undefined) =>
    amount == null ? undefined : Math.max(0, amount);
  const lastCheck = funding.data;
  const unresolved =
    lastCheck?.matches.filter(
      (match) => match.status === "unknown" || match.status === "potentially_eligible",
    ).length ?? 0;
  const olderCheck =
    lastCheck &&
    (lastCheck.scenario_version !== scenario?.version ||
      Date.parse(project.updated_at) > Date.parse(lastCheck.created_at) ||
      Boolean(
        profile.data && Date.parse(profile.data.updated_at) > Date.parse(lastCheck.created_at),
      ));
  const scheduleIncomplete = calculation?.warnings.includes("cost_schedule_incomplete");
  const affordabilityRisk = Boolean(
    affordability &&
    (affordability.reserve_breached ||
      affordability.negative_months_count > 0 ||
      affordability.monthly_surplus_after_minor < 0),
  );
  const warnings = Array.from(
    new Set([...(calculation?.warnings ?? []), ...(summary?.warnings ?? [])]),
  );

  const steps: Step[] = [
    {
      title: "Kosten planen",
      detail: !hasCosts
        ? "Kostenpositionen und Beträge erfassen"
        : scheduleIncomplete
          ? "Zahlungsplan vervollständigen"
          : "Kosten und Puffer überprüfen",
      status: calculationLoading
        ? "Lädt"
        : calculationError
          ? "Keine Daten"
          : !hasCosts
            ? "Offen"
            : scheduleIncomplete
              ? "Prüfen"
              : "Erfasst",
      tone:
        hasCosts && !scheduleIncomplete ? "positive" : scheduleIncomplete ? "warning" : "neutral",
      href: projectHref(project.id, "kosten", scenarioId),
      needsAttention: !hasCosts || Boolean(scheduleIncomplete),
    },
    {
      title: "Förderung prüfen",
      detail: !project.region_code
        ? "Bundesland ergänzen für regionale Programme"
        : lastCheck
          ? `Letzte Prüfung: ${formatDate(lastCheck.created_at)} · ${lastCheck.matches.length} Programme`
          : "Programme mit deinem Profil abgleichen",
      status: funding.isError
        ? "Keine Daten"
        : !project.region_code
          ? "Standort fehlt"
          : !lastCheck
            ? "Offen"
            : olderCheck
              ? "Neu prüfen"
              : unresolved > 0
                ? `${unresolved} zu klären`
                : "Geprüft",
      tone:
        !project.region_code || olderCheck || unresolved > 0
          ? "warning"
          : lastCheck
            ? "positive"
            : "neutral",
      href: fundingCheckHref(project.id, scenarioId),
      needsAttention: !project.region_code || !lastCheck || Boolean(olderCheck) || unresolved > 0,
    },
    {
      title: "Finanzierung aufstellen",
      detail:
        gap && hasCosts
          ? `${money(positiveGap(gap.secured_gap_minor))} noch nicht gesichert`
          : "Eigenkapital, Kredite und Zuschüsse planen",
      status:
        !gap || !hasCosts
          ? "Offen"
          : gap.planned_gap_minor > 0
            ? "Lücke"
            : gap.secured_gap_minor > 0
              ? "Nur geplant"
              : "Gedeckt",
      tone:
        gap && hasCosts
          ? gap.secured_gap_minor > 0 || gap.planned_gap_minor > 0
            ? "warning"
            : "positive"
          : "neutral",
      href: projectHref(project.id, "finanzierung", scenarioId),
      needsAttention: !gap || !hasCosts || gap.secured_gap_minor > 0 || gap.planned_gap_minor > 0,
    },
    {
      title: "Haushalt & Belastung",
      detail: affordability
        ? "Liquidität, Raten und Sparziele im Blick behalten"
        : "Einnahmen, Lebenshaltung und Rücklagen hinterlegen",
      status: !affordability ? "Offen" : affordabilityRisk ? "Prüfen" : "Berechnet",
      tone: affordability ? (affordabilityRisk ? "warning" : "positive") : "neutral",
      href: projectHref(project.id, "annahmen", scenarioId),
      needsAttention: !affordability || affordabilityRisk,
    },
    {
      title: "Varianten vergleichen",
      detail:
        scenarioCount > 1
          ? `${scenarioCount} Szenarien gegenüberstellen`
          : "Alternativen oder einen Stresstest anlegen",
      status: scenarioCount > 1 ? "Vergleichbar" : "Optional",
      tone: scenarioCount > 1 ? "positive" : "neutral",
      href: projectHref(project.id, "vergleich", scenarioId),
      needsAttention: false,
    },
  ];
  const next = steps.find((step) => step.needsAttention);

  return (
    <div className="planning-overview">
      {scenario && (
        <dl className="planning-strip" aria-label="Finanzieller Planungsstand">
          <div>
            <dt>Projektkosten</dt>
            <dd>{money(cash)}</dd>
            <small>
              {calculation
                ? `inkl. ${money(calculation.contingency_minor)} Puffer`
                : "Forecast inkl. Puffer"}
            </small>
          </div>
          <div>
            <dt>Bereits bezahlt</dt>
            <dd>{money(calculation?.actual_cost_minor)}</dd>
            <small>
              {calculation
                ? `Rest: ${money(calculation.remaining_forecast_minor)}`
                : "Zugeordnete Ist-Kosten"}
            </small>
          </div>
          <div>
            <dt>Ungesicherte Finanzierung</dt>
            <dd
              className={
                hasCosts && gap && gap.secured_gap_minor > 0 ? "planning-value--warning" : ""
              }
            >
              {hasCosts ? money(positiveGap(gap?.secured_gap_minor)) : "–"}
            </dd>
            <small>
              {hasCosts && gap
                ? `${money(positiveGap(gap.planned_gap_minor))} planmäßig offen`
                : "Zusagen getrennt von Planung"}
            </small>
          </div>
          <div>
            <dt>Monatlich übrig</dt>
            <dd
              className={
                affordability && affordability.monthly_surplus_after_minor < 0
                  ? "planning-value--warning"
                  : ""
              }
            >
              {money(affordability?.monthly_surplus_after_minor)}
            </dd>
            <small>
              {affordability ? "Nach Projekt, laut Annahmen" : "Haushaltsannahmen fehlen"}
            </small>
          </div>
        </dl>
      )}
      {(calculationError || financials.isError || funding.isError) && (
        <p className="status-error" role="alert">
          Ein Teil des Planungsstands konnte nicht geladen werden. Fehlende Werte sind als „–“
          markiert.
        </p>
      )}

      <div className="planning-overview__grid">
        <div className="planning-card">
          <div className="planning-card__heading">
            <h2>Dein Planungsstand</h2>
            {next && scenario && (
              <Link to={next.href} className="btn-primary planning-next-action">
                {next.title} ›
              </Link>
            )}
          </div>
          <ol className="planning-steps">
            {steps.map((step, index) => (
              <li key={step.title}>
                <Link to={step.href} className="planning-step">
                  <span className="planning-step__number" aria-hidden="true">
                    {index + 1}
                  </span>
                  <span>
                    <span className="planning-step__title">{step.title}</span>
                    <span className="planning-step__detail">{step.detail}</span>
                  </span>
                  <span className={`planning-step__status planning-step__status--${step.tone}`}>
                    {step.status}
                  </span>
                </Link>
              </li>
            ))}
          </ol>
          <div className="planning-actions">
            <TheaPromptButton
              question={projectQuestion(
                "Prüfe den Planungsstand: Welche Kosten, Finanzierungsrisiken, offenen Förderfragen und fehlenden Annahmen sollte ich zuerst angehen? Gib mir eine kurze Aufgabenliste auf Basis der gespeicherten Daten.",
                project.id,
                scenarioId,
              )}
            >
              Plan mit Thea prüfen
            </TheaPromptButton>
          </div>
        </div>

        <div className="planning-card">
          <div className="planning-card__heading">
            <h2>Stammdaten</h2>
            {canEdit && (
              <button type="button" className="btn-secondary" onClick={onEditSettings}>
                Bearbeiten
              </button>
            )}
          </div>
          <dl className="planning-facts">
            <div>
              <dt>Art</dt>
              <dd>{projectTypeLabel(project.project_type)}</dd>
            </div>
            <div>
              <dt>Standort</dt>
              <dd>
                {[
                  project.postal_code,
                  project.municipality,
                  project.region_code && regionLabel(project.region_code),
                ]
                  .filter(Boolean)
                  .join(" · ") || "Nicht angegeben"}
              </dd>
            </div>
            <div>
              <dt>Start</dt>
              <dd>{project.planned_start_on ? formatDate(project.planned_start_on) : "Offen"}</dd>
            </div>
            <div>
              <dt>Zieltermin</dt>
              <dd>
                {project.planned_completion_on
                  ? formatDate(project.planned_completion_on)
                  : "Offen"}
              </dd>
            </div>
            <div>
              <dt>Entscheidungsstand</dt>
              <dd>{scenario?.status === "selected" ? scenario.name : "Nicht dieses Szenario"}</dd>
            </div>
            {calculation && (
              <div>
                <dt>Ökonomische Kosten</dt>
                <dd>{money(calculation.project_economic_cost_minor)}</dd>
              </div>
            )}
          </dl>
          {project.note && <p className="card-body">{project.note}</p>}
          {!project.region_code && (
            <div className="planning-note planning-note--warning">
              <div className="planning-note__copy">
                <strong>Standort fehlt</strong>
                <span>Ohne Bundesland werden regionale Förderungen nicht gefunden.</span>
              </div>
              {canEdit && (
                <button type="button" className="btn-secondary" onClick={onEditSettings}>
                  Ergänzen
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {warnings.length > 0 && (
        <div className="planning-card" aria-label="Offene Punkte">
          <div className="planning-card__heading">
            <h2>Offene Punkte ({warnings.length})</h2>
          </div>
          <ul className="planning-criteria">
            {warnings.map((warning) => (
              <li key={warning}>
                <span aria-hidden="true" className="planning-value--warning">
                  !
                </span>
                <span>
                  {PROJECT_WARNING_LABELS[warning] ?? `Weitere Prüfung erforderlich (${warning})`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
