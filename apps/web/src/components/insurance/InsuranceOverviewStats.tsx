import { NavIcon } from "../NavIcon";
import { useFormatDate } from "../../hooks/useProfile";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import {
  policyDisplayName,
  type InsurancePolicy,
  type InsuranceSummary,
  type InsuranceTask,
} from "../../lib/insuranceApi";

interface InsuranceOverviewStatsProps {
  summary: InsuranceSummary | null;
  policies: InsurancePolicy[];
  tasks: InsuranceTask[];
  onOpenTasks: () => void;
  onOpenDeadline: (policyId: string) => void;
}

export function InsuranceOverviewStats({
  summary,
  policies,
  tasks,
  onOpenTasks,
  onOpenDeadline,
}: InsuranceOverviewStatsProps) {
  const { formatDate } = useFormatDate();
  const nextTask = tasks.find((task) => task.kind === "deadline_approaching") ?? tasks[0];
  const nextPolicy = policies.find((policy) => policy.id === summary?.next_deadline_policy_id);

  if (policies.length === 0 && tasks.length === 0) return null;

  const deadlineOn = summary?.next_deadline_on;
  const deadlineContent = (
    <>
      <span className="insurance-metric-label">
        <NavIcon name="target" className="insurance-glyph" /> Nächstes Handlungsdatum
        {nextPolicy && deadlineOn && (
          <span className="insurance-metric-arrow" aria-hidden="true">
            →
          </span>
        )}
      </span>
      <strong className="insurance-metric-value insurance-metric-date">
        {deadlineOn ? formatDate(deadlineOn) : "—"}
      </strong>
      <span className="insurance-metric-note">
        {deadlineOn
          ? `${nextPolicy ? `${policyDisplayName(nextPolicy)} · ` : ""}bestätigte Frist`
          : summary
            ? "Kein bestätigter Termin erfasst"
            : "Fristen werden geladen"}
      </span>
    </>
  );

  return (
    <div
      className="insurance-overview-metrics"
      role="group"
      aria-label="Versicherungen auf einen Blick"
    >
      <div className="insurance-overview-metric">
        <span className="insurance-metric-label">
          <NavIcon name="shield" className="insurance-glyph" /> Bestand
        </span>
        <strong className="insurance-metric-value">
          {policies.length} <span>{policies.length === 1 ? "Police" : "Policen"}</span>
        </strong>
        <span className="insurance-metric-note">
          {summary ? `${summary.active_count} aktiv` : "Erfasster Bestand"}
        </span>
      </div>
      <div className="insurance-overview-metric">
        <span className="insurance-metric-label">
          <NavIcon name="credit-card" className="insurance-glyph" /> Versicherungsfixkosten
        </span>
        <strong className="insurance-metric-value">
          {summary
            ? formatMinorUnitsAsEuro(Math.round(summary.yearly_in_fixed_costs_minor / 12))
            : "—"}
          {summary && <span> / Monat (Ø)</span>}
        </strong>
        <span className="insurance-metric-note">
          {summary
            ? `${formatMinorUnitsAsEuro(summary.yearly_in_fixed_costs_minor)}/Jahr aus Verträgen`
            : "Beiträge werden geladen"}
        </span>
        {summary && summary.yearly_paid_by_others_minor > 0 && (
          <span className="insurance-metric-note">
            {formatMinorUnitsAsEuro(summary.yearly_paid_by_others_minor)}/Jahr zahlen Dritte (nicht
            in den Fixkosten)
          </span>
        )}
      </div>
      <button
        type="button"
        className="insurance-overview-metric insurance-metric-action"
        onClick={onOpenTasks}
      >
        <span className="insurance-metric-label">
          <NavIcon name="list" className="insurance-glyph" /> Aufgaben & Fristen{" "}
          <span className="insurance-metric-arrow" aria-hidden="true">
            →
          </span>
        </span>
        <strong className="insurance-metric-value">
          {tasks.length} <span>{tasks.length === 1 ? "offene Aufgabe" : "offene Aufgaben"}</span>
        </strong>
        <span className="insurance-metric-note">
          {nextTask
            ? `${nextTask.policy_label} · ${nextTask.what}`
            : "Keine offenen Bestandsaufgaben"}
        </span>
      </button>
      {nextPolicy && deadlineOn ? (
        <button
          type="button"
          className="insurance-overview-metric insurance-metric-action insurance-metric-deadline"
          onClick={() => onOpenDeadline(nextPolicy.id)}
        >
          {deadlineContent}
        </button>
      ) : (
        <div className="insurance-overview-metric insurance-metric-deadline">{deadlineContent}</div>
      )}
    </div>
  );
}
