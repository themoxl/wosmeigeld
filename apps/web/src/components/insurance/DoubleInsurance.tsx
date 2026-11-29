/**
 * Mutmassliche Doppelversicherungen.
 *
 * **Der ganze Block ist als Vermutung formuliert, und das ist keine Hoeflichkeit
 * gegenueber dem Nutzer, sondern die Wahrheit ueber die Erkennung.** Sie liest
 * `insurance_lines.covered_by_keys` und die erfassten Bausteine - also den
 * Katalog und das, was jemand eingetippt hat. Die Bedingungen der beiden
 * Policen kennt sie nicht. Ein Satz wie "Glasbruch ist doppelt versichert"
 * waere damit eine Behauptung ueber Papier, das dieses Werkzeug nie gesehen
 * hat; "Glasbruch koennte doppelt versichert sein" ist genau so belastbar, wie
 * die Datenlage hergibt.
 *
 * Drei Folgen daraus:
 *
 * 1. **Jeder Befund nennt beide Policen mit Namen.** Ein Hinweis auf eine
 *    Doppelung, bei dem man selbst suchen muss, welche zwei Vertraege gemeint
 *    sind, ist keiner.
 * 2. **Ein Befund ohne erfasste Bausteine wird nicht als Befund ausgespielt**,
 *    sondern als die Aufgabe, die ihn belastbar machen wuerde. Ein
 *    Befund, der sich selbst entwertet, ist schlechter als keiner.
 * 3. **Angezeigt wird die Rechtsfolge, kein Rat.** Doppelte Beitraege bringen
 *    kein doppeltes Geld, und bei nachgewiesener Doppelversicherung ist der
 *    spaeter geschlossene Vertrag fristlos kuendbar - das steht im Gesetz. Was
 *    daraus zu tun ist, entscheidet der Nutzer; dieses Werkzeug empfiehlt
 *    weder Kuendigung noch Anbieter.
 */

import { formatMinorUnitsAsEuro } from "../../lib/money";
import {
  policyDisplayName,
  type DuplicateFinding,
  type InsurancePolicy,
} from "../../lib/insuranceApi";

/** Stabile Kennung: dasselbe Policenpaar kann ueber zwei Bausteine
 *  ueberlappen (Glasbruch und Fahrrad in derselben Hausratversicherung). */
function findingKey(finding: DuplicateFinding): string {
  return [
    finding.kind,
    finding.policy_id,
    finding.other_policy_id,
    finding.coverage_key ?? "-",
  ].join("|");
}

/**
 * Die Vermutung als Satz.
 *
 * Bewusst im Konjunktiv und ohne Ausrufe: "koennte" ist das staerkste Wort, das
 * die Datenlage traegt.
 */
function question(finding: DuplicateFinding): string {
  if (finding.kind === "contained_in" && finding.coverage_label) {
    return `${finding.coverage_label} könnte doppelt versichert sein`;
  }
  if (finding.line_label) {
    return `${finding.line_label} könnte doppelt bestehen`;
  }
  return "Zwei Policen könnten sich überschneiden";
}

interface PolicyChipProps {
  policyId: string;
  label: string;
  onOpenPolicy: (policyId: string) => void;
}

function PolicyChip({ policyId, label, onOpenPolicy }: PolicyChipProps) {
  return (
    <button
      type="button"
      className="insurance-duplicate-policy"
      onClick={() => onOpenPolicy(policyId)}
    >
      {label}
    </button>
  );
}

export interface DoubleInsuranceProps {
  findings: DuplicateFinding[];
  /** Fuer die Namen der beteiligten Policen, wenn der Server keine mitliefert. */
  policies: InsurancePolicy[];
  loading: boolean;
  error: string | null;
  /** Der Endpunkt fehlt (404) - ein Ausbaustand, kein Fehler. */
  unavailable?: boolean;
  onOpenPolicy: (policyId: string) => void;
}

export function DoubleInsurance({
  findings,
  policies,
  loading,
  error,
  unavailable = false,
  onOpenPolicy,
}: DoubleInsuranceProps) {
  const names = new Map(policies.map((policy) => [policy.id, policyDisplayName(policy)]));
  const nameOf = (policyId: string, given?: string | null): string =>
    given ?? names.get(policyId) ?? "Police ohne Namen";

  // Belastbar sind nur die Befunde, bei denen die Bausteine beider Policen
  // erfasst sind. Der Rest wird zur Aufgabe, nicht zum Befund.
  const established = findings.filter((finding) => finding.certainty !== "unclear");
  const pending = findings.filter((finding) => finding.certainty === "unclear");

  // Kein Befund heisst: der Block verschwindet ganz. Ein Kasten "keine Doppelung
  // gefunden" wuerde eine Pruefung behaupten, die es so nicht gab - die
  // Erkennung sieht nur erfasste Bausteine.
  if (loading || unavailable) return null;
  if (findings.length === 0 && !error) return null;

  return (
    <section className="insurance-block" aria-labelledby="insurance-duplicates-title">
      <div className="insurance-block-head">
        <h2 className="insurance-block-title" id="insurance-duplicates-title">
          Könnte doppelt versichert sein
        </h2>
        <span className="insurance-block-hint">Hinweise aus dem Katalog</span>
      </div>

      <div className="insurance-duplicates-results">
        {error && (
          <p className="insurance-error" role="alert">
            {error}
          </p>
        )}

        {established.length > 0 && (
          <ul className="insurance-duplicate-list">
            {established.map((finding) => (
              <li key={findingKey(finding)} className="insurance-duplicate">
                <div className="insurance-duplicate-head">
                  <strong className="insurance-duplicate-question">{question(finding)}</strong>
                  <span className="insurance-finding-outcome">Mögliche Überschneidung</span>
                </div>

                <p className="insurance-duplicate-pair">
                  <PolicyChip
                    policyId={finding.policy_id}
                    label={nameOf(finding.policy_id, finding.policy_label)}
                    onOpenPolicy={onOpenPolicy}
                  />{" "}
                  <span aria-hidden="true">·</span>{" "}
                  <PolicyChip
                    policyId={finding.other_policy_id}
                    label={nameOf(finding.other_policy_id, finding.other_policy_label)}
                    onOpenPolicy={onOpenPolicy}
                  />
                </p>

                {finding.yearly_minor !== null && (
                  <p className="insurance-duplicate-amount">
                    Betroffener Jahresbeitrag {formatMinorUnitsAsEuro(finding.yearly_minor)}. Eine
                    mögliche Ersparnis hängt von den Bedingungen ab.
                  </p>
                )}
                <details className="insurance-duplicate-disclosure">
                  <summary>Grund für den Hinweis</summary>
                  {/* Der Begruendungssatz kommt unverändert vom Server. */}
                  <p className="insurance-duplicate-why">{finding.rationale}</p>
                </details>
              </li>
            ))}
          </ul>
        )}

        {pending.length > 0 && (
          <div className="insurance-duplicate-pending">
            <h3 className="insurance-panel-subtitle">Dafür fehlen noch Angaben</h3>
            <ul className="insurance-duplicate-list">
              {pending.map((finding) => {
                const missing =
                  finding.missing_coverage_policy_ids &&
                  finding.missing_coverage_policy_ids.length > 0
                    ? finding.missing_coverage_policy_ids
                    : [finding.policy_id, finding.other_policy_id];
                return (
                  <li key={findingKey(finding)} className="insurance-duplicate">
                    <div className="insurance-duplicate-head">
                      <strong className="insurance-duplicate-question">{question(finding)}</strong>
                      <span className="insurance-finding-outcome">Angaben fehlen</span>
                    </div>
                    {/* Die Aufgabe benennt der Server, nicht diese Komponente:
                        er weiss, WELCHE der beiden Policen ihre Bausteine
                        vermissen laesst. */}
                    {finding.hint && <p className="insurance-duplicate-why">{finding.hint}</p>}
                    <p className="insurance-duplicate-pair">
                      Bausteine erfassen bei:{" "}
                      {missing.map((policyId, index) => (
                        <span key={policyId}>
                          {index > 0 && " "}
                          <PolicyChip
                            policyId={policyId}
                            label={nameOf(policyId)}
                            onOpenPolicy={onOpenPolicy}
                          />
                        </span>
                      ))}
                    </p>
                    <details className="insurance-duplicate-disclosure">
                      <summary>Grund für den Hinweis</summary>
                      <p className="insurance-duplicate-why">{finding.rationale}</p>
                    </details>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {findings.length > 0 && (
          <details className="insurance-needs-missing">
            <summary>Einordnung und Rechtsfolge</summary>
            <p className="insurance-scope-note" role="note">
              Der Katalog gleicht die erfassten Bausteine ab. Für die tatsächliche
              Doppelversicherung gelten die Bedingungen beider Policen. Doppelte Beiträge bringen
              kein doppeltes Geld. Bei nachgewiesener Doppelversicherung ist der später geschlossene
              Vertrag fristlos kündbar.
            </p>
          </details>
        )}
      </div>
    </section>
  );
}
