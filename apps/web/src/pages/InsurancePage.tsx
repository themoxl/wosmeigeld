import { useRef, useState, type ReactNode } from "react";
import { DetailPanel } from "../components/DetailPanel";
import { NavIcon } from "../components/NavIcon";
import { Tabs, type TabDefinition } from "../components/Tabs";
import { BackfillPanel } from "../components/insurance/BackfillPanel";
import { DeadlineDetail } from "../components/insurance/DeadlineDetail";
import { DeadlineTimeline } from "../components/insurance/DeadlineTimeline";
import { DoubleInsurance } from "../components/insurance/DoubleInsurance";
import { InsuranceSettings } from "../components/insurance/InsuranceSettings";
import { InsuranceOverviewStats } from "../components/insurance/InsuranceOverviewStats";
import { InsuranceTasks } from "../components/insurance/InsuranceTasks";
import { NeedsProfileForm } from "../components/insurance/NeedsProfileForm";
import { NeedsResults } from "../components/insurance/NeedsResults";
import { PolicyDetail, type PolicyFocusTarget } from "../components/insurance/PolicyDetail";
import { PolicyList } from "../components/insurance/PolicyList";
import type { PremiumRegisterData } from "../components/insurance/PremiumHistory";
import {
  INSURANCE_CHECK_QUESTION,
  INSURANCE_DEADLINES_QUESTION,
  INSURANCE_OVERVIEW_QUESTION,
  missingFieldForFinding,
} from "../components/insurance/insurancePresentation";
import type {
  BackfillPreview,
  ConfirmLineInput,
  DuplicateFinding,
  InsuranceLine,
  InsurancePolicy,
  InsuranceSettings as InsuranceSettingsValue,
  InsuranceSummary,
  InsuranceTask,
  InsuranceTaskKind,
  NeedsCheckResult,
  NeedsCompleteness,
  NeedsFinding,
  NeedsPersonProfileInput,
  NeedsProfile,
  NeedsProfileInput,
  PolicyPurpose,
  RuleDecisionInput,
} from "../lib/insuranceApi";
import { needsFactLabel } from "../lib/insuranceApi";
import "./insurance.css";
import "./insuranceOverview.css";
import "../components/insurance/insuranceCompactControls.css";
import "./insuranceWorkspace.css";

/**
 * Datenanbindung des Bedarfsabgleichs, als ein Buendel.
 *
 * Ein Buendel und nicht fuenfzehn Einzelfelder, aus demselben Grund wie beim
 * Beitragsregister: die drei Bloecke haengen an vier Abfragen, die entweder
 * gemeinsam da sind oder gemeinsam fehlen. Fehlt das Buendel, erscheint der
 * ganze Bereich nicht - eine Bedarfsansicht ohne Anbindung waere ein Formular
 * ohne Ziel und eine Befundliste ohne Regeln.
 */
export interface NeedsRegisterData {
  profile: NeedsProfile | null;
  completeness: NeedsCompleteness | null;
  check: NeedsCheckResult | null;
  duplicates: DuplicateFinding[];
  loading: boolean;
  error: string | null;
  /** Kein Fehler, sondern ein Ausbaustand: die Endpunkte antworten mit 404. */
  unavailable: boolean;
  /** Nur die Haushaltsangaben. Personen haben ihren eigenen Kanal - ein
   *  gemeinsames Flag meldete einen Speichervorgang an drei Stellen zugleich. */
  saving: boolean;
  saveError: string | null;
  /** Person, deren Angaben gerade geschrieben werden, sonst `null`. */
  savingPersonId: string | null;
  /** Fehler beim Speichern EINER Person - samt der Person, zu der er gehoert.
   *  Bei Angaben, deren Kern die Trennung nach Personenfreigabe ist, darf ein
   *  Fehler nicht unter einer fremden Person stehen. */
  personSaveError: { personId: string | null; message: string } | null;
  /** Regelschluessel der gerade schreibenden Entscheidung, sonst `null`. */
  decisionBusyRuleKey: string | null;
  decisionError: string | null;
  duplicatesLoading: boolean;
  duplicatesError: string | null;
  duplicatesUnavailable: boolean;
  onSaveProfile: (input: NeedsProfileInput) => void;
  onSavePerson: (personId: string, input: NeedsPersonProfileInput) => void;
  onDecide: (ruleKey: string, input: RuleDecisionInput) => void;
  onClearDecision: (ruleKey: string, policyId: string | null) => void;
}

export interface InsurancePageProps {
  policies: InsurancePolicy[];
  tasks: InsuranceTask[];
  summary: InsuranceSummary | null;
  backfillPreview: BackfillPreview | null;
  lines: InsuranceLine[];
  loading: boolean;
  error: string | null;
  onReload: () => void;
  canEdit: boolean;
  /** Ausgewaehlte Police. Die Route haelt die Auswahl, weil an ihr ein
   *  eigener Abruf haengt (Zwecktext). */
  selectedPolicyId: string | null;
  onSelectPolicy: (policyId: string | null) => void;
  purpose: PolicyPurpose | null;
  purposeLoading: boolean;
  purposeError: string | null;
  actionBusy: boolean;
  actionError: string | null;
  backfillBusy: boolean;
  backfillError: string | null;
  onRunBackfill: () => void;
  renderCreatePolicy?: (onClose: () => void, initialLineKey?: string) => ReactNode;
  onConfirmMainDue: (policyId: string, mainDueOn?: string) => void;
  onConfirmNoticeTerms: (policyId: string, months: number) => void;
  onConfirmLine: (policyId: string, input: ConfirmLineInput) => void;

  /* ---- Erinnerungen ------------------------------------------------------
   *
   * Bewusst optional: der Einstellungsblock haengt an einem eigenen Abruf, und
   * ohne `onSaveSettings` erscheint er gar nicht. So bleibt die Seite ohne
   * diesen Abruf vollstaendig bedienbar - und ein Formular, das nirgendwo
   * hinspeichert, kann nicht entstehen.
   */
  settings?: InsuranceSettingsValue | null;
  settingsLoading?: boolean;
  settingsError?: string | null;
  settingsSaving?: boolean;
  settingsSaveError?: string | null;
  onSaveSettings?: (input: InsuranceSettingsValue) => void;

  /** Datenanbindung des Beitragsregisters. Nur durchgereicht - die Seite
   *  selbst zeigt keine Beitragshistorie, sie gehoert ins Policendetail.
   *  Fehlt sie, gibt es dort weder das Register noch das
   *  Sonderkuendigungsband. */
  premiumRegister?: PremiumRegisterData;

  /** Datenanbindung des Bedarfsabgleichs. Fehlt sie, gibt es weder das
   *  Bedarfsprofil noch Befunde noch Doppelungen - und keinen halben
   *  Bildschirm, der ohne Server nichts beantworten kann. */
  needs?: NeedsRegisterData;
  /** Öffnet Thea mit einem sichtbaren, noch nicht gesendeten Frageentwurf. */
  onAskThea?: (question: string) => void;

  /* ---- Deep-Links (docs/THEA.md 4.1) --------------------------------------
   *
   * Die Route liest "?policy_id=" und "?claim_id=" und reicht hier nur das
   * Ergebnis durch: welcher Schadenfall im Policendetail gleich offen sein
   * soll und ob ein Verweis ins Leere zeigt.
   */
  /** Schadenfall, der im Register "Schäden" der geoeffneten Police sofort
   *  aufgeht. */
  linkedClaimId?: string | null;
  linkedClaimTitle?: string;
  onLinkedClaimClose?: () => void;
  /** Dezenter Hinweis statt Fehlerseite, wenn ein Verweis ins Leere zeigt. */
  linkNotice?: string | null;
  onDismissLinkNotice?: () => void;
}

const VIEW_PREFIX = "insurance-overview";
type InsuranceView = "policies" | "deadlines" | "needs";
type AuxiliaryPanel =
  | { kind: "deadline"; policyId: string }
  | { kind: "needs-profile"; personId: string | null; field: string | null }
  | { kind: "register"; lineKey?: string }
  | { kind: "import" | "reminders" };

const TASK_TARGETS: Record<InsuranceTaskKind, PolicyFocusTarget | null> = {
  deadline_approaching: null,
  missing_main_due: "main-due",
  unconfirmed_main_due: "main-due",
  unknown_line: "line",
  missing_premium_source: "premium",
};

function InsuranceViewPane({
  view,
  active,
  children,
}: {
  view: InsuranceView;
  active: InsuranceView;
  children: ReactNode;
}) {
  return (
    <div
      role="tabpanel"
      id={`${VIEW_PREFIX}-panel-${view}`}
      aria-labelledby={`${VIEW_PREFIX}-tab-${view}`}
      hidden={view !== active}
      tabIndex={0}
    >
      {children}
    </div>
  );
}

export function InsurancePage({
  policies,
  tasks,
  summary,
  backfillPreview,
  lines,
  loading,
  error,
  onReload,
  canEdit,
  selectedPolicyId,
  onSelectPolicy,
  purpose,
  purposeLoading,
  purposeError,
  actionBusy,
  actionError,
  backfillBusy,
  backfillError,
  onRunBackfill,
  renderCreatePolicy,
  onConfirmMainDue,
  onConfirmNoticeTerms,
  onConfirmLine,
  settings = null,
  settingsLoading = false,
  settingsError = null,
  settingsSaving = false,
  settingsSaveError = null,
  onSaveSettings,
  premiumRegister,
  needs,
  onAskThea,
  linkedClaimId = null,
  linkedClaimTitle,
  onLinkedClaimClose,
  linkNotice = null,
  onDismissLinkNotice,
}: InsurancePageProps) {
  const [view, setView] = useState<InsuranceView>("policies");
  const [panel, setPanel] = useState<AuxiliaryPanel | null>(null);
  const [seenPolicyId, setSeenPolicyId] = useState(selectedPolicyId);
  const sequence = useRef(0);
  const [policyFocus, setPolicyFocus] = useState<{
    policyId: string;
    target: PolicyFocusTarget;
    sequence: number;
  } | null>(null);
  const previewCount = backfillPreview?.items.length ?? 0;

  if (seenPolicyId !== selectedPolicyId) {
    setSeenPolicyId(selectedPolicyId);
    if (selectedPolicyId) setPanel(null);
    if (policyFocus && policyFocus.policyId !== selectedPolicyId) setPolicyFocus(null);
  }
  if (panel?.kind === "import" && previewCount === 0) setPanel(null);

  const activeView = view === "needs" && !needs ? "policies" : view;
  const views: TabDefinition<InsuranceView>[] = [
    { key: "policies", label: "Policen" },
    { key: "deadlines", label: "Fristen & Aufgaben" },
  ];
  if (needs) views.push({ key: "needs", label: "Bedarfscheck" });

  const selectedPolicy = panel ? null : policies.find((policy) => policy.id === selectedPolicyId);
  const deadlinePolicy =
    panel?.kind === "deadline"
      ? policies.find((policy) => policy.id === panel.policyId)
      : undefined;
  const profileMissing = needs?.completeness?.missing ?? [];

  const selectPolicy = (policyId: string | null, target: PolicyFocusTarget | null = null) => {
    setPanel(null);
    setPolicyFocus(policyId && target ? { policyId, target, sequence: ++sequence.current } : null);
    onSelectPolicy(policyId);
  };

  const openPanel = (next: AuxiliaryPanel) => {
    setPolicyFocus(null);
    if (selectedPolicyId) onSelectPolicy(null);
    setPanel(next);
  };
  const closePanel = () => setPanel(null);

  const openDeadlines = () => {
    setView("deadlines");
    document.getElementById(`${VIEW_PREFIX}-tab-deadlines`)?.focus();
  };

  const openCreatePolicy = (lineKey?: string) =>
    openPanel({
      kind: "register",
      lineKey: lines.some((line) => line.line_key === lineKey) ? lineKey : undefined,
    });

  const openProfile = (finding?: NeedsFinding) => {
    const missing = finding && missingFieldForFinding(finding, profileMissing);
    openPanel({
      kind: "needs-profile",
      personId: missing ? (missing.person_id ?? null) : null,
      field: missing?.field ?? null,
    });
  };

  const openTask = (task: InsuranceTask) => {
    if (
      task.kind === "deadline_approaching" &&
      policies.some((policy) => policy.id === task.policy_id)
    ) {
      openPanel({ kind: "deadline", policyId: task.policy_id });
      return;
    }
    selectPolicy(task.policy_id, canEdit ? TASK_TARGETS[task.kind] : null);
  };

  return (
    <section className="page insurance-page insurance-overview">
      <header className="page-header">
        <h1 className="page-heading">Versicherungen</h1>
        <div className="insurance-overview-actions">
          <button
            type="button"
            className="btn-secondary insurance-icon-action"
            aria-label="Neu laden"
            title={loading ? "Wird geladen …" : "Neu laden"}
            onClick={onReload}
            disabled={loading}
          >
            <svg
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 4v6h-6M20.2 10a8 8 0 1 0-.6 6" />
            </svg>
          </button>
          {onSaveSettings && (
            <button
              type="button"
              className="btn-secondary insurance-quiet-action"
              onClick={() => openPanel({ kind: "reminders" })}
            >
              Erinnerungen
            </button>
          )}
          {canEdit && renderCreatePolicy && (
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setView("policies");
                openCreatePolicy();
              }}
            >
              <span aria-hidden="true" className="insurance-add-icon">
                +
              </span>
              Police hinzufügen
            </button>
          )}
        </div>
      </header>

      {error && (
        <p className="insurance-error" role="alert">
          {error}
        </p>
      )}

      {linkNotice && (
        <p className="insurance-note insurance-link-notice" role="status">
          {linkNotice}{" "}
          {onDismissLinkNotice && (
            <button type="button" className="btn-secondary" onClick={onDismissLinkNotice}>
              Hinweis ausblenden
            </button>
          )}
        </p>
      )}

      {actionError && !selectedPolicy && (
        <p className="insurance-error" role="alert">
          {actionError}
        </p>
      )}

      <Tabs
        idPrefix={VIEW_PREFIX}
        label="Versicherungsbereiche"
        tabs={views}
        active={activeView}
        onChange={setView}
      />

      <InsuranceViewPane view="policies" active={activeView}>
        {activeView === "policies" && !error && (!loading || policies.length > 0) && (
          <InsuranceOverviewStats
            summary={summary}
            policies={policies}
            tasks={tasks}
            onOpenTasks={openDeadlines}
            onOpenDeadline={(policyId) => openPanel({ kind: "deadline", policyId })}
          />
        )}

        {activeView === "policies" && (previewCount > 0 || (onAskThea && policies.length > 0)) && (
          <div className="insurance-overview-shortcuts">
            {previewCount > 0 && (
              <button
                type="button"
                className="btn-secondary insurance-overview-import"
                aria-label="Vertragsvorschau"
                aria-description={`${previewCount} ${previewCount === 1 ? "Vertrag ohne Police" : "Verträge ohne Police"}`}
                onClick={() => openPanel({ kind: "import" })}
              >
                <NavIcon name="inbox" className="insurance-glyph" />
                Aus Verträgen übernehmen{" "}
                <span className="insurance-overview-import-count">{previewCount}</span>
              </button>
            )}
            {onAskThea && policies.length > 0 && (
              <button
                type="button"
                className="btn-secondary insurance-thea-action"
                onClick={() => onAskThea(INSURANCE_OVERVIEW_QUESTION)}
              >
                <NavIcon name="sparkles" className="insurance-glyph" />
                Bestand mit Thea besprechen
              </button>
            )}
          </div>
        )}

        {loading && policies.length === 0 && !error && (
          <p className="card" role="status">
            Bestand wird geladen …
          </p>
        )}
        {(policies.length > 0 || (!loading && !error)) && (
          <PolicyList
            policies={policies}
            selectedPolicyId={selectedPolicyId}
            onSelectPolicy={selectPolicy}
            onCreatePolicy={canEdit && renderCreatePolicy ? () => openCreatePolicy() : undefined}
          />
        )}
      </InsuranceViewPane>

      <InsuranceViewPane view="deadlines" active={activeView}>
        {activeView === "deadlines" && onAskThea && policies.length > 0 && (
          <div className="insurance-overview-shortcuts insurance-overview-shortcuts--end">
            <button
              type="button"
              className="btn-secondary insurance-thea-action"
              onClick={() => onAskThea(INSURANCE_DEADLINES_QUESTION)}
            >
              <NavIcon name="sparkles" className="insurance-glyph" /> Fristen mit Thea besprechen
            </button>
          </div>
        )}
        <InsuranceTasks
          tasks={tasks}
          canEdit={canEdit}
          busy={actionBusy}
          onOpenTask={openTask}
          onConfirmSuggestedMainDue={(policyId) => onConfirmMainDue(policyId)}
        />
        <DeadlineTimeline
          policies={policies}
          selectedPolicyId={deadlinePolicy?.id}
          onSelectPolicy={(policyId) => {
            if (deadlinePolicy?.id === policyId) closePanel();
            else openPanel({ kind: "deadline", policyId });
          }}
        />
        {!loading && !error && tasks.length === 0 && policies.length === 0 && (
          <p className="card">Fristen erscheinen, sobald Policen erfasst sind.</p>
        )}
      </InsuranceViewPane>

      {needs && (
        <InsuranceViewPane view="needs" active={activeView}>
          {needs.unavailable ? (
            <p className="insurance-needs-unavailable card" role="status">
              Der Bedarfscheck ist auf diesem Server noch nicht eingerichtet.
            </p>
          ) : (
            <div
              className="insurance-check-context"
              role="group"
              aria-label="Bedarfscheck-Aktionen"
            >
              <button
                type="button"
                className="insurance-check-context-card"
                onClick={() => openProfile()}
              >
                <NavIcon name="sliders" className="insurance-glyph insurance-context-glyph" />
                <span className="insurance-check-context-copy">
                  <strong>{canEdit ? "Angaben ergänzen" : "Angaben ansehen"}</strong>
                  <span className="insurance-check-context-meta">
                    {needs.completeness ? (
                      profileMissing.length > 0 ? (
                        <>
                          <span className="insurance-context-count">
                            {profileMissing.length}{" "}
                            {profileMissing.length === 1 ? "offene Angabe" : "offene Angaben"}
                          </span>
                          <span className="insurance-check-context-examples">
                            ·{" "}
                            {profileMissing
                              .slice(0, 2)
                              .map((item) => item.label ?? needsFactLabel(item.field))
                              .join(", ")}
                            {profileMissing.length > 2 ? " …" : ""}
                          </span>
                        </>
                      ) : (
                        "Haushalt & Personen"
                      )
                    ) : (
                      "Haushalt & Personen"
                    )}
                  </span>
                </span>
                <span className="insurance-context-arrow" aria-hidden="true">
                  ›
                </span>
              </button>
              {onAskThea && (
                <button
                  type="button"
                  className="insurance-check-context-card insurance-check-context-card--thea"
                  title="Hinweise und Policen erklären lassen"
                  aria-description="Hinweise und Policen erklären lassen"
                  onClick={() => onAskThea(INSURANCE_CHECK_QUESTION)}
                >
                  <NavIcon name="sparkles" className="insurance-glyph insurance-context-glyph" />
                  <span className="insurance-check-context-copy">
                    <strong>Mit Thea verstehen</strong>
                  </span>
                  <span className="insurance-context-arrow" aria-hidden="true">
                    ›
                  </span>
                </button>
              )}
            </div>
          )}
          <NeedsResults
            result={needs.check}
            policies={policies}
            loading={needs.loading}
            error={needs.error}
            unavailable={needs.unavailable}
            canEdit={canEdit}
            busyRuleKey={needs.decisionBusyRuleKey}
            actionError={needs.decisionError}
            onDecide={needs.onDecide}
            onClearDecision={needs.onClearDecision}
            onOpenPolicy={selectPolicy}
            onOpenProfile={needs.profile ? openProfile : undefined}
            missingFields={needs.completeness?.missing}
            onCreatePolicy={canEdit && renderCreatePolicy ? openCreatePolicy : undefined}
            onAskThea={onAskThea}
          />

          <DoubleInsurance
            findings={needs.duplicates}
            policies={policies}
            loading={needs.duplicatesLoading}
            error={needs.duplicatesError}
            unavailable={needs.duplicatesUnavailable}
            onOpenPolicy={selectPolicy}
          />
        </InsuranceViewPane>
      )}

      {deadlinePolicy?.deadline && (
        <DetailPanel
          title="Frist"
          onClose={closePanel}
          size="wide"
          className="insurance-side-panel"
        >
          <DeadlineDetail
            key={deadlinePolicy.id}
            policy={deadlinePolicy}
            onOpenPolicy={selectPolicy}
          />
        </DetailPanel>
      )}

      {panel?.kind === "register" && canEdit && renderCreatePolicy && (
        <DetailPanel
          title="Police hinzufügen"
          onClose={closePanel}
          className="insurance-side-panel insurance-overview-panel"
        >
          {renderCreatePolicy(closePanel, panel.lineKey)}
        </DetailPanel>
      )}

      {panel?.kind === "import" && previewCount > 0 && (
        <DetailPanel
          title="Bestand übernehmen"
          onClose={closePanel}
          size="wide"
          className="insurance-side-panel insurance-overview-panel"
        >
          <BackfillPanel
            preview={backfillPreview}
            policies={policies}
            summary={summary}
            canEdit={canEdit}
            busy={backfillBusy}
            error={backfillError}
            onRunBackfill={onRunBackfill}
            embedded
          />
        </DetailPanel>
      )}

      {panel?.kind === "reminders" && onSaveSettings && (
        <DetailPanel
          title="Erinnerungen"
          onClose={closePanel}
          className="insurance-side-panel insurance-overview-panel"
        >
          <InsuranceSettings
            settings={settings}
            loading={settingsLoading}
            error={settingsError}
            saving={settingsSaving}
            saveError={settingsSaveError}
            canEdit={canEdit}
            onSave={onSaveSettings}
            embedded
          />
        </DetailPanel>
      )}

      {panel?.kind === "needs-profile" && needs && (
        <DetailPanel
          title="Haushaltsangaben"
          subtitle="Grundlage für den Bedarfscheck"
          onClose={closePanel}
          size="wide"
          className="insurance-side-panel insurance-profile-panel"
        >
          <NeedsProfileForm
            profile={needs.profile}
            completeness={needs.completeness}
            loading={needs.loading}
            error={needs.error}
            unavailable={needs.unavailable}
            saving={needs.saving}
            saveError={needs.saveError}
            savingPersonId={needs.savingPersonId}
            personSaveError={needs.personSaveError}
            canEdit={canEdit}
            onSave={needs.onSaveProfile}
            onSavePerson={needs.onSavePerson}
            embedded
            initialPersonId={panel.personId}
            initialField={panel.field}
          />
        </DetailPanel>
      )}

      {selectedPolicy && (
        <PolicyDetail
          key={selectedPolicy.id}
          policy={selectedPolicy}
          purpose={purpose}
          purposeLoading={purposeLoading}
          purposeError={purposeError}
          lines={lines}
          canEdit={canEdit}
          busy={actionBusy}
          error={actionError}
          onClose={() => selectPolicy(null)}
          onConfirmMainDue={(policyId, mainDueOn) => onConfirmMainDue(policyId, mainDueOn)}
          onConfirmNoticeTerms={onConfirmNoticeTerms}
          onConfirmLine={onConfirmLine}
          premiumRegister={premiumRegister}
          linkedClaimId={linkedClaimId}
          linkedClaimTitle={linkedClaimTitle}
          onLinkedClaimClose={onLinkedClaimClose}
          focusRequest={policyFocus?.policyId === selectedPolicy.id ? policyFocus : null}
        />
      )}
    </section>
  );
}
