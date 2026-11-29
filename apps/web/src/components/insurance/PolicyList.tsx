import { useMemo, useState } from "react";
import { NavIcon } from "../NavIcon";
import { useFormatDate } from "../../hooks/useProfile";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import { countdownLabel, countdownTone } from "./countdown";
import {
  deadlineOriginLabel,
  nextDeadlineDate,
  FREQUENCY_LABEL,
  POLICY_STATUS_LABEL,
  PREMIUM_PAYER_LABEL,
  type Certainty,
  type Frequency,
  type InsurancePolicy,
  type PolicyPremium,
  type PolicyStatus,
  type RiskField,
} from "../../lib/insuranceApi";
import { InsuranceAreaIcon } from "./InsuranceAreaIcon";
import { RISK_AREAS } from "./insurancePresentation";

/** Statusfilter der Liste. Der Status gehoert in den Filter, nicht in eine
 *  Spalte - "aktiv" beantwortet keine Frage. */
const STATUS_FILTERS: { value: string; label: string; matches: PolicyStatus[] }[] = [
  { value: "all", label: "Alle Policen", matches: [] },
  { value: "active", label: "Aktiv", matches: ["active", "applied", "draft"] },
  { value: "suspended", label: "Ruhend", matches: ["suspended", "dormant"] },
  { value: "paid_up", label: "Beitragsfrei", matches: ["paid_up"] },
  { value: "cancelled", label: "Gekündigt", matches: ["cancelled"] },
  { value: "ended", label: "Beendet", matches: ["ended", "entered_in_error"] },
];

function frequencyLabel(value: string | null): string {
  if (!value) return "Zahlweise unbekannt";
  return FREQUENCY_LABEL[value as Frequency] ?? value;
}

interface DeadlineValueProps {
  date: string | null;
  certainty: Certainty;
  /** Herkunft in Worten. Sie steht immer da - ein Datum ohne Herkunft wird
   *  in diesem Modul nicht angezeigt. */
  originLabel: string;
  daysLeft: number | null;
  actionOn?: string | null;
  /** Herleitung des Rechners, als Titel am Datum. */
  reason?: string;
  compact?: boolean;
  showMissingReason?: boolean;
}

/**
 * Der einzige Renderpfad fuer ein Fristdatum.
 *
 * Er liegt in der Liste, weil sie seine haeufigste Verwendung ist; Detail und
 * Aufgabenliste holen ihn sich von hier. Gaebe es zwei Pfade, waere einer
 * davon frueher oder spaeter der, der ein angenommenes Datum wie ein
 * bestaetigtes aussehen laesst - und genau das ist der teuerste Fehler dieses
 * Moduls: ein Countdown auf einen Termin, den niemand geprueft hat.
 */
export function DeadlineValue({
  date,
  certainty,
  originLabel,
  daysLeft,
  actionOn,
  reason,
  compact = false,
  showMissingReason = true,
}: DeadlineValueProps) {
  const { formatDate } = useFormatDate();

  // Kein Datum ist eine Aussage, kein leeres Feld.
  if (certainty === "not_computable" || !date) {
    return (
      <span className="insurance-date insurance-date--none">
        <span className="insurance-date-value">
          <span className="insurance-date-dot" aria-hidden="true" />
          nicht berechenbar
        </span>
        {showMissingReason && (
          <span className="insurance-date-origin">
            {reason && reason.trim() ? reason : "Angabe fehlt"}
          </span>
        )}
      </span>
    );
  }

  const confirmed = certainty === "confirmed";
  return (
    <span className={`insurance-date insurance-date--${confirmed ? "confirmed" : "assumed"}`}>
      <span className="insurance-date-value" title={reason || undefined}>
        <span className="insurance-date-dot" aria-hidden="true" />
        {formatDate(date)}
      </span>
      <span className="insurance-date-origin">{originLabel}</span>
      {confirmed ? (
        daysLeft !== null && (
          <span className={`insurance-countdown insurance-countdown--${countdownTone(daysLeft)}`}>
            {actionOn && actionOn !== date && <span>Empfohlen bis {formatDate(actionOn)} · </span>}
            <span>{countdownLabel(daysLeft)}</span>
          </span>
        )
      ) : !compact ? (
        <span className="insurance-countdown insurance-countdown--muted">
          kein Countdown, solange das Datum angenommen ist
        </span>
      ) : null}
    </span>
  );
}

/** Der Beitrag traegt immer seine Herkunft. Ein Betrag ohne Herkunft wird
 *  nicht angezeigt. */
function PremiumValue({ premium }: { premium: PolicyPremium }) {
  if (premium.kind === "contract") {
    const amount = premium.contract_amount_minor;
    return (
      <span className="insurance-amount">
        <span className="insurance-amount-value">
          {amount === null ? "—" : formatMinorUnitsAsEuro(amount)}
        </span>
        <span className="insurance-amount-origin">
          {frequencyLabel(premium.contract_frequency)} · aus Vertrag
          {premium.contract_name ? ` „${premium.contract_name}“` : ""}
        </span>
      </span>
    );
  }
  if (premium.kind === "external") {
    const payer = premium.premium_payer;
    return (
      <span className="insurance-amount insurance-amount--external">
        <span className="insurance-amount-value">
          {premium.external_premium_minor === null
            ? "—"
            : formatMinorUnitsAsEuro(premium.external_premium_minor)}
        </span>
        <span className="insurance-amount-origin">
          {frequencyLabel(premium.external_frequency)}
          {payer ? ` · ${PREMIUM_PAYER_LABEL[payer]}` : ""} · nicht in den Fixkosten
        </span>
      </span>
    );
  }
  return (
    <span className="insurance-amount insurance-amount--none">
      <span className="insurance-amount-value">—</span>
      <span className="insurance-amount-origin">kein Beitrag hinterlegt</span>
    </span>
  );
}

export interface PolicyListProps {
  policies: InsurancePolicy[];
  selectedPolicyId: string | null;
  onSelectPolicy: (policyId: string) => void;
  onCreatePolicy?: () => void;
}

export function PolicyList({
  policies,
  selectedPolicyId,
  onSelectPolicy,
  onCreatePolicy,
}: PolicyListProps) {
  const [statusFilter, setStatusFilter] = useState("all");
  const [areaFilter, setAreaFilter] = useState<RiskField | "all">("all");
  const [search, setSearch] = useState("");
  const areas = Object.keys(RISK_AREAS) as RiskField[];

  const visible = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase("de-DE");
    const filter = STATUS_FILTERS.find((entry) => entry.value === statusFilter);
    return policies.filter((policy) => {
      if (areaFilter !== "all" && policy.risk_field !== areaFilter) return false;
      if (filter && filter.matches.length > 0 && !filter.matches.includes(policy.status)) {
        return false;
      }
      if (!needle) return true;
      return [policy.line_label, policy.label, policy.insurer_name, policy.policy_number]
        .join(" ")
        .toLocaleLowerCase("de-DE")
        .includes(needle);
    });
  }, [policies, search, statusFilter, areaFilter]);
  const showTasksColumn = visible.some((policy) => Boolean(policy.next_task));

  if (policies.length === 0) {
    return (
      <div className="card insurance-empty insurance-empty-stock">
        <span className="insurance-empty-stock-icon" aria-hidden="true">
          <NavIcon name="shield" className="insurance-glyph" />
        </span>
        <strong>Noch keine Police erfasst</strong>
        <p>
          Hier erscheinen die erfassten Policen mit Beiträgen, Fristen und offenen Angaben.
          {onCreatePolicy &&
            " Erfassen Sie eine Police oder übernehmen Sie einen vorhandenen Versicherungsvertrag."}
        </p>
        {onCreatePolicy && (
          <button type="button" className="btn-primary" onClick={onCreatePolicy}>
            Erste Police erfassen
          </button>
        )}
      </div>
    );
  }

  return (
    <section
      className="insurance-register"
      aria-label="Policenliste"
      data-task-column={showTasksColumn ? "yes" : "no"}
    >
      <div className="insurance-register-heading">
        <h2>Bestand</h2>
        <span>Police auswählen, um Details zu öffnen</span>
      </div>
      <div className="insurance-register-tools">
        <label className="insurance-register-search">
          <span className="insurance-visually-hidden">Policen durchsuchen</span>
          <NavIcon name="search" className="insurance-glyph" />
          <input
            type="search"
            className="form-input"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Policen durchsuchen"
          />
        </label>
        <label className="insurance-register-filter">
          <span className="insurance-visually-hidden">Versicherungsbereich</span>
          <select
            className="form-input"
            value={areaFilter}
            onChange={(event) => setAreaFilter(event.target.value as RiskField | "all")}
          >
            <option value="all">Alle Bereiche</option>
            {areas.map((area) => (
              <option value={area} key={area}>
                {RISK_AREAS[area].label}
              </option>
            ))}
          </select>
        </label>
        <label className="insurance-register-filter">
          <span className="insurance-register-filter-label">Status</span>
          <select
            className="form-input"
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
          >
            {STATUS_FILTERS.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>
        <span className="insurance-register-count" role="status">
          {visible.length === policies.length
            ? `${policies.length} ${policies.length === 1 ? "Police" : "Policen"}`
            : `${visible.length} von ${policies.length}`}
        </span>
      </div>

      {visible.length === 0 ? (
        <div className="card insurance-empty insurance-register-empty">
          <strong>Keine passenden Policen</strong>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setSearch("");
              setStatusFilter("all");
              setAreaFilter("all");
            }}
          >
            Filter zurücksetzen
          </button>
        </div>
      ) : (
        <div className="insurance-register-table">
          <div className="insurance-register-columns" aria-hidden="true">
            <span>Police & Anbieter</span>
            <span className="insurance-register-facts">
              <span>Beitrag</span>
              <span>Fristende</span>
              {showTasksColumn && <span>Offene Aufgabe</span>}
            </span>
            <span />
          </div>
          <ul className="insurance-register-list">
            {visible.map((policy) => {
              const name = policy.label || policy.line_label;
              const selected = policy.id === selectedPolicyId;
              const factsId = `insurance-policy-facts-${policy.id}`;
              const taskText = policy.next_task?.trim().replace(/\.$/, "");
              const reasonText = policy.deadline.reason.trim().replace(/\.$/, "");
              return (
                <li key={policy.id}>
                  <button
                    type="button"
                    className="insurance-register-row"
                    onClick={() => onSelectPolicy(policy.id)}
                    aria-label={`${name} bei ${policy.insurer_name} öffnen`}
                    aria-describedby={factsId}
                    aria-current={selected ? "true" : undefined}
                  >
                    <span className="insurance-register-identity">
                      <InsuranceAreaIcon area={policy.risk_field} />
                      <span className="insurance-register-name-block">
                        <span className="insurance-line-name">
                          {name}
                          {policy.status !== "active" && (
                            <span className="insurance-status-chip">
                              {POLICY_STATUS_LABEL[policy.status]}
                            </span>
                          )}
                        </span>
                        <span className="insurance-register-meta">
                          <span>{policy.insurer_name}</span>
                          {name !== policy.line_label && <span>{policy.line_label}</span>}
                          {policy.policy_number && <span>{policy.policy_number}</span>}
                        </span>
                      </span>
                    </span>
                    <span id={factsId} className="insurance-register-facts">
                      <span className="insurance-register-fact">
                        <span className="insurance-register-label">Beitrag</span>
                        <PremiumValue premium={policy.premium} />
                      </span>
                      <span className="insurance-register-fact">
                        <span className="insurance-register-label">Fristende</span>
                        <DeadlineValue
                          date={nextDeadlineDate(policy.deadline)}
                          certainty={policy.deadline.certainty}
                          originLabel={deadlineOriginLabel(policy)}
                          daysLeft={policy.deadline.days_left}
                          actionOn={policy.deadline.recommended_action_on}
                          reason={policy.deadline.reason}
                          showMissingReason={!taskText || taskText !== reasonText}
                          compact
                        />
                      </span>
                      {policy.next_task && (
                        <span className="insurance-register-fact insurance-register-task">
                          <span className="insurance-register-label">Aufgabe</span>
                          <span className="insurance-task-hint">{policy.next_task}</span>
                        </span>
                      )}
                    </span>
                    <span className="insurance-register-arrow" aria-hidden="true">
                      →
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
