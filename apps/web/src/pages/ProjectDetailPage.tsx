import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  useApplyCompletion,
  useCloneProjectScenario,
  useCompletionPreview,
  useCreateProjectScenario,
  useProject,
  useProjectContext,
  useProjectScenarios,
  useScenarioCalculation,
  useSelectProjectScenario,
  useTransitionProject,
  useUpdateProject,
} from "../hooks/useProjects";
import { formatMinorUnitsAsEuro } from "../lib/money";
import { GERMAN_REGION_OPTIONS } from "../lib/regions";
import {
  fundingCheckHref,
  PROJECT_STATUS_LABELS,
  PROJECT_WARNING_LABELS,
  projectQuestion,
  projectStatusTone,
  projectTypeLabel,
  type ProjectTab,
} from "../lib/planningPresentation";
import type {
  MajorProject,
  MajorProjectUpdateInput,
  ProjectStatus,
  ScenarioKind,
} from "../lib/types";
import { AssumptionsPanel } from "../components/projects/AssumptionsPanel";
import { CostImportExportPanel } from "../components/projects/CostImportExportPanel";
import { CostPlanTable } from "../components/projects/CostPlanTable";
import { FinancingPanel } from "../components/projects/FinancingPanel";
import { ScenarioComparisonView } from "../components/projects/ScenarioComparisonView";
import { ProjectOverview } from "../components/projects/ProjectOverview";
import { TheaPromptButton } from "../components/thea/TheaPromptButton";
import { DetailPanel } from "../components/DetailPanel";
import { EntityDocuments } from "../components/documents/EntityDocuments";
import { useHousehold } from "../household/HouseholdProvider";
import {
  ProjectWorkPanelContext,
  useProjectWorkPanelScope,
} from "../components/projects/projectWorkPanel";
import "../components/projects/projectWorkPanels.css";
import "../components/projects/planningWorkspace.css";

const NEXT_STATUS: Partial<Record<ProjectStatus, ProjectStatus[]>> = {
  idea: ["planning", "cancelled"],
  planning: ["idea", "approved", "cancelled"],
  approved: ["planning", "active", "cancelled"],
  active: ["planning", "completed"],
  cancelled: ["idea"],
  archived: ["idea"],
  completed: [],
};

const TABS: { key: ProjectTab; label: string }[] = [
  { key: "uebersicht", label: "Übersicht" },
  { key: "kosten", label: "Kosten" },
  { key: "finanzierung", label: "Finanzierung" },
  { key: "annahmen", label: "Haushalt & Belastung" },
  { key: "vergleich", label: "Vergleich" },
  { key: "dokumente", label: "Dokumente" },
  { key: "import-export", label: "Import/Export" },
];

export function ProjectDetailPage() {
  const { selectedHouseholdId } = useHousehold();
  const { id } = useParams<{ id: string }>();
  return <ProjectDetailWorkspace key={`${selectedHouseholdId}:${id}`} projectId={id ?? null} />;
}

function ProjectDetailWorkspace({ projectId }: { projectId: string | null }) {
  const { selectedHouseholdId } = useHousehold();
  const { canEdit } = useProjectContext();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const requestedScenarioId = searchParams.get("scenario_id");
  const aiTaskId = searchParams.get("ai_task");
  const focusedFinancingSourceId = searchParams.get("source");
  const routeTab = TABS.some((entry) => entry.key === requestedTab)
    ? (requestedTab as ProjectTab)
    : null;
  const tab = routeTab ?? "uebersicht";

  const { data: project, isLoading: projectLoading, error: projectError } = useProject(projectId);
  const {
    data: scenarios,
    isLoading: scenariosLoading,
    isFetching: scenariosFetching,
    isError: scenariosError,
  } = useProjectScenarios(projectId);
  const transitionMutation = useTransitionProject();
  const selectMutation = useSelectProjectScenario();
  const createScenarioMutation = useCreateProjectScenario();

  const activeScenario = requestedScenarioId
    ? (scenarios?.find((scenario) => scenario.id === requestedScenarioId) ?? null)
    : (scenarios?.find((scenario) => scenario.status === "selected") ?? scenarios?.[0] ?? null);
  const activeScenarioId = activeScenario?.id ?? null;
  const {
    data: calculation,
    isLoading: calculationLoading,
    isError: calculationError,
  } = useScenarioCalculation(projectId, activeScenarioId);
  const detailPanels = useProjectWorkPanelScope(
    `${selectedHouseholdId}:${projectId}:${activeScenarioId}:${tab}`,
  );

  if (projectLoading) {
    return (
      <section className="page">
        <p className="placeholder-note">Lade Vorhaben...</p>
      </section>
    );
  }

  if (projectError || !project) {
    return (
      <section className="page">
        <p className="status-error" role="alert">
          Vorhaben konnte nicht geladen werden.
        </p>
        <button type="button" className="btn-secondary" onClick={() => navigate("/vorhaben")}>
          Zurück zur Liste
        </button>
      </section>
    );
  }

  const nextStatuses = NEXT_STATUS[project.status] ?? [];
  const changeScenario = (scenarioId: string) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (scenarioId) next.set("scenario_id", scenarioId);
      else next.delete("scenario_id");
      next.delete("ai_task");
      next.delete("source");
      return next;
    });
  };
  const transitionTo = (next: ProjectStatus) =>
    transitionMutation.mutate({
      projectId: project.id,
      version: project.version,
      input: { to_status: next },
    });
  const mainStatus = nextStatuses.find(
    (next) =>
      (project.status === "idea" && next === "planning") ||
      (project.status === "planning" && next === "approved") ||
      (project.status === "approved" && next === "active") ||
      (project.status === "active" && next === "completed") ||
      ((project.status === "cancelled" || project.status === "archived") && next === "idea"),
  );

  const content = (
    <section className="page project-detail-page planning-workspace">
      <nav className="planning-breadcrumb" aria-label="Pfad">
        <Link to="/vorhaben">‹ Vorhaben</Link>
        <span aria-hidden="true">/</span>
        <span>{projectTypeLabel(project.project_type)}</span>
      </nav>
      <header className="page-header planning-header">
        <div>
          <div className="planning-header__title">
            <h1 className="page-heading">{project.name}</h1>
            <span className={`status-badge status-badge--${projectStatusTone(project.status)}`}>
              {PROJECT_STATUS_LABELS[project.status]}
            </span>
          </div>
        </div>
        <div className="planning-actions">
          <TheaPromptButton
            question={projectQuestion(
              "Hilf mir bei diesem Vorhaben. Erkläre den aktuellen Stand, konkrete Risiken und die nächsten sinnvollen Schritte.",
              project.id,
              activeScenarioId,
            )}
          >
            Thea fragen
          </TheaPromptButton>
          {canEdit && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => detailPanels.open("settings")}
            >
              Stammdaten
            </button>
          )}
          {canEdit && mainStatus && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => transitionTo(mainStatus)}
              disabled={transitionMutation.isPending}
            >
              → {PROJECT_STATUS_LABELS[mainStatus]}
            </button>
          )}
          {canEdit && nextStatuses.some((next) => next !== mainStatus) && (
            <details className="planning-status-menu">
              <summary className="btn-secondary" aria-label="Weitere Statuswechsel">
                ⋯
              </summary>
              <div>
                {nextStatuses
                  .filter((next) => next !== mainStatus)
                  .map((next) => (
                    <button
                      key={next}
                      type="button"
                      className="btn-secondary"
                      onClick={(event) => {
                        event.currentTarget.closest("details")?.removeAttribute("open");
                        transitionTo(next);
                      }}
                      disabled={transitionMutation.isPending}
                    >
                      {PROJECT_STATUS_LABELS[next]}
                    </button>
                  ))}
              </div>
            </details>
          )}
        </div>
      </header>
      {transitionMutation.isError && (
        <p className="status-error" role="alert">
          Status konnte nicht geändert werden.
        </p>
      )}

      <div className="planning-scenario-bar">
        <label className="form-label project-scenario-controls__picker" htmlFor="scenario-switcher">
          Szenario
          <select
            id="scenario-switcher"
            className="form-input"
            value={activeScenarioId ?? ""}
            onChange={(e) => changeScenario(e.target.value)}
          >
            {!activeScenario && (
              <option value="">{scenariosFetching ? "Lädt …" : "Szenario auswählen"}</option>
            )}
            {(scenarios ?? []).map((scenario) => (
              <option key={scenario.id} value={scenario.id}>
                {scenario.name}
                {scenario.status === "selected" ? " (ausgewählt)" : ""}
              </option>
            ))}
          </select>
        </label>
        {canEdit && activeScenario && activeScenario.status !== "selected" && (
          <button
            type="button"
            className="btn-secondary"
            onClick={() =>
              selectMutation.mutate({ projectId: project.id, scenarioId: activeScenario.id })
            }
            disabled={selectMutation.isPending}
          >
            Als Entscheidungsstand auswählen
          </button>
        )}
        <div className="planning-actions planning-scenario-bar__actions">
          {canEdit && activeScenario && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => detailPanels.open("clone")}
            >
              Szenario klonen / Stresstest
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() =>
                createScenarioMutation.mutate(
                  { projectId: project.id, input: { name: "Neues Szenario" } },
                  { onSuccess: (created) => changeScenario(created.id) },
                )
              }
              disabled={createScenarioMutation.isPending}
            >
              + Leeres Szenario
            </button>
          )}
        </div>
      </div>
      {scenariosError && (
        <p className="status-error" role="alert">
          Szenarien konnten nicht geladen werden.
        </p>
      )}
      {!scenariosFetching && !scenariosError && requestedScenarioId && !activeScenario && (
        <div className="planning-note planning-note--warning" role="alert">
          <p>Dieses Szenario gehört nicht zum Vorhaben oder ist nicht mehr verfügbar.</p>
          <button type="button" className="btn-secondary" onClick={() => changeScenario("")}>
            Zum aktuellen Szenario
          </button>
        </div>
      )}
      {createScenarioMutation.isError && (
        <p className="status-error" role="alert">
          Szenario konnte nicht angelegt werden.
        </p>
      )}

      {selectMutation.isError && (
        <p className="status-error" role="alert">
          {(selectMutation.error as { message?: string })?.message?.includes(
            "cost_schedule_incomplete",
          )
            ? PROJECT_WARNING_LABELS.cost_schedule_incomplete
            : "Szenario konnte nicht ausgewählt werden."}
        </p>
      )}

      <div className="planning-nav">
        <div className="filter-tabs project-detail-tabs" role="tablist" aria-label="Vorhaben">
          {TABS.map((entry) => (
            <button
              key={entry.key}
              type="button"
              role="tab"
              aria-selected={tab === entry.key}
              className={`filter-tab ${tab === entry.key ? "filter-tab--active" : ""}`}
              onClick={() => {
                if (tab !== entry.key)
                  setSearchParams((current) => {
                    const next = new URLSearchParams(current);
                    next.set("tab", entry.key);
                    next.delete("ai_task");
                    next.delete("source");
                    return next;
                  });
              }}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <Link
          className="btn-secondary project-funding-link"
          to={fundingCheckHref(project.id, activeScenarioId)}
        >
          Fördercheck ↗
        </Link>
      </div>

      {tab === "uebersicht" && (
        <ProjectOverview
          project={project}
          scenario={activeScenario}
          calculation={calculation}
          calculationLoading={calculationLoading}
          calculationError={calculationError}
          scenarioCount={scenarios?.length ?? 0}
          onEditSettings={() => detailPanels.open("settings")}
          canEdit={canEdit}
        />
      )}

      {tab !== "uebersicht" &&
        tab !== "vergleich" &&
        tab !== "dokumente" &&
        !activeScenarioId &&
        !scenariosLoading && (
          <p className="placeholder-note">Wähle ein Szenario aus oder lege eines an.</p>
        )}

      {tab !== "uebersicht" && tab !== "dokumente" && activeScenarioId && (
        <div className="planning-note">
          <div className="planning-note__copy">
            <strong>
              {tab === "kosten"
                ? "Kostenplan"
                : tab === "finanzierung"
                  ? "Finanzierung"
                  : tab === "annahmen"
                    ? "Haushalt & Belastung"
                    : tab === "vergleich"
                      ? "Szenarien vergleichen"
                      : "Kosten importieren und exportieren"}
            </strong>
            <span>
              {tab === "kosten"
                ? "Schätzung, Angebote, Zahlungen und KI-Kostenvorschläge an einem Ort."
                : tab === "finanzierung"
                  ? "Geplante und gesicherte Quellen unterscheiden."
                  : tab === "annahmen"
                    ? "Prüfe, wie sich das Vorhaben auf deinen Haushalt auswirkt."
                    : tab === "vergleich"
                      ? "Alternativen anhand derselben Kennzahlen beurteilen."
                      : "Vorhandene Kostenpläne in einer Vorschau überprüfen."}
            </span>
          </div>
          <div className="planning-actions">
            {tab === "finanzierung" && (
              <Link to={fundingCheckHref(project.id, activeScenarioId)} className="btn-secondary">
                Fördercheck öffnen
              </Link>
            )}
            <TheaPromptButton
              question={projectQuestion(
                tab === "kosten"
                  ? "Prüfe meinen Kostenplan. Welche Positionen oder Zahlungsinformationen fehlen? Erfinde keine Beträge."
                  : tab === "finanzierung"
                    ? "Erkläre meine Finanzierung: Welche Quellen sind gesichert, welche sind nur geplant, und welche Risiken bleiben?"
                    : tab === "annahmen"
                      ? "Erkläre die Auswirkung des Vorhabens auf die Haushaltsliquidität und meine Sparziele anhand der vorhandenen Annahmen."
                      : tab === "vergleich"
                        ? "Welche Szenarien meines Vorhabens sollte ich vergleichen und worauf muss ich achten?"
                        : "Hilf mir, einen Kostenimport vorzubereiten. Erkläre, welche Informationen ich prüfen und welche Beträge ich nicht ungeprüft übernehmen sollte.",
                project.id,
                activeScenarioId,
              )}
            >
              Mit Thea prüfen
            </TheaPromptButton>
          </div>
        </div>
      )}

      {tab === "kosten" && activeScenarioId && (
        <CostPlanTable
          key={activeScenarioId}
          projectId={project.id}
          scenarioId={activeScenarioId}
          initialAiTaskId={aiTaskId}
          onAiTaskClose={() => {
            if (!aiTaskId) return;
            const next = new URLSearchParams(searchParams);
            next.delete("ai_task");
            setSearchParams(next, { replace: true });
          }}
        />
      )}

      {tab === "import-export" && activeScenarioId && (
        <CostImportExportPanel
          key={activeScenarioId}
          projectId={project.id}
          scenarioId={activeScenarioId}
        />
      )}

      {tab === "finanzierung" && activeScenarioId && (
        <FinancingPanel
          key={activeScenarioId}
          projectId={project.id}
          scenarioId={activeScenarioId}
          focusSourceId={focusedFinancingSourceId}
        />
      )}

      {tab === "annahmen" && activeScenarioId && (
        <AssumptionsPanel
          key={activeScenarioId}
          projectId={project.id}
          scenarioId={activeScenarioId}
        />
      )}

      {tab === "vergleich" && (
        <ScenarioComparisonView projectId={project.id} scenarios={scenarios ?? []} />
      )}

      {tab === "dokumente" && (
        <div className="card">
          <EntityDocuments
            entityType="project"
            entityId={project.id}
            entityLabel={`dem Vorhaben "${project.name}"`}
          />
        </div>
      )}

      {canEdit && tab === "uebersicht" && project.status === "active" && (
        <CompletionSection projectId={project.id} />
      )}

      {detailPanels.active === "clone" && activeScenario && (
        <CloneScenarioDialog
          projectId={project.id}
          scenarioId={activeScenario.id}
          onClose={() => detailPanels.close("clone")}
          onCloned={(scenario) => {
            changeScenario(scenario.id);
            detailPanels.close("clone");
          }}
        />
      )}
      {canEdit && detailPanels.active === "settings" && (
        <ProjectSettingsPanel
          key={project.id}
          project={project}
          onClose={() => detailPanels.close("settings")}
        />
      )}
    </section>
  );
  return (
    <ProjectWorkPanelContext.Provider value={detailPanels}>
      {content}
    </ProjectWorkPanelContext.Provider>
  );
}

/** Standort des Vorhabens.
 *
 * Das Bundesland ist keine Kosmetik: `region_code` ist die einzige Angabe, über die
 * Landesprogramme im Fördercheck überhaupt gefunden werden. Fehlt sie, filtert das
 * Matching jedes regionale Programm vorab weg — deshalb steht der Hinweis direkt an
 * der Eingabe und nicht in der Dokumentation.
 */
function ProjectSettingsPanel({
  project,
  onClose,
}: {
  project: MajorProject;
  onClose: () => void;
}) {
  const updateMutation = useUpdateProject();
  const [openedVersion] = useState(project.version);
  const versionChanged = project.version !== openedVersion;
  const [name, setName] = useState(project.name);
  const [regionCode, setRegionCode] = useState(project.region_code ?? "");
  const [postalCode, setPostalCode] = useState(project.postal_code ?? "");
  const [municipality, setMunicipality] = useState(project.municipality ?? "");
  const [plannedStart, setPlannedStart] = useState(project.planned_start_on ?? "");
  const [plannedCompletion, setPlannedCompletion] = useState(project.planned_completion_on ?? "");
  const [note, setNote] = useState(project.note ?? "");

  const trimmedPostal = postalCode.trim();
  const trimmedMunicipality = municipality.trim();
  const isDirty =
    name.trim() !== project.name ||
    plannedStart !== (project.planned_start_on ?? "") ||
    plannedCompletion !== (project.planned_completion_on ?? "") ||
    note.trim() !== (project.note ?? "") ||
    regionCode !== (project.region_code ?? "") ||
    trimmedPostal !== (project.postal_code ?? "") ||
    trimmedMunicipality !== (project.municipality ?? "");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (
      versionChanged ||
      !name.trim() ||
      (plannedStart && plannedCompletion && plannedStart > plannedCompletion)
    )
      return;
    const clearFields: string[] = [];
    const input: MajorProjectUpdateInput = { name: name.trim(), clear_fields: clearFields };
    if (regionCode) input.region_code = regionCode;
    else if (project.region_code) clearFields.push("region_code");
    if (trimmedPostal) input.postal_code = trimmedPostal;
    else if (project.postal_code) clearFields.push("postal_code");
    if (trimmedMunicipality) input.municipality = trimmedMunicipality;
    else if (project.municipality) clearFields.push("municipality");
    if (plannedStart) input.planned_start_on = plannedStart;
    else if (project.planned_start_on) clearFields.push("planned_start_on");
    if (plannedCompletion) input.planned_completion_on = plannedCompletion;
    else if (project.planned_completion_on) clearFields.push("planned_completion_on");
    if (note.trim()) input.note = note.trim();
    else if (project.note) clearFields.push("note");

    updateMutation.mutate(
      { projectId: project.id, version: openedVersion, input },
      { onSuccess: onClose },
    );
  };

  return (
    <DetailPanel
      title="Stammdaten"
      subtitle="Name, Standort und Termine"
      className="project-work-panel"
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="planning-form">
        <div className="form-field">
          <label className="form-label" htmlFor="project-detail-name">
            Name *
          </label>
          <input
            id="project-detail-name"
            className="form-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={160}
          />
        </div>
        <fieldset>
          <legend>Standort</legend>
          <div className="form-field">
            <label className="form-label" htmlFor="project-detail-region">
              Bundesland
            </label>
            <select
              id="project-detail-region"
              className="form-input"
              value={regionCode}
              onChange={(e) => setRegionCode(e.target.value)}
            >
              <option value="">Keine Angabe</option>
              {GERMAN_REGION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="form-field">
            <label className="form-label" htmlFor="project-detail-postal">
              Postleitzahl
            </label>
            <input
              id="project-detail-postal"
              type="text"
              inputMode="numeric"
              className="form-input form-input--mono"
              value={postalCode}
              onChange={(e) => setPostalCode(e.target.value)}
            />
          </div>
          <div className="form-field">
            <label className="form-label" htmlFor="project-detail-municipality">
              Gemeinde
            </label>
            <input
              id="project-detail-municipality"
              type="text"
              className="form-input"
              value={municipality}
              onChange={(e) => setMunicipality(e.target.value)}
            />
          </div>
          <p className="metric-hint">
            Das Bundesland entscheidet, welche regionalen Förderprogramme geprüft werden.
          </p>
        </fieldset>
        <fieldset>
          <legend>Termine</legend>
          <div className="planning-form__two">
            <div className="form-field">
              <label className="form-label" htmlFor="project-detail-start">
                Geplanter Start
              </label>
              <input
                id="project-detail-start"
                type="date"
                className="form-input"
                value={plannedStart}
                onChange={(e) => setPlannedStart(e.target.value)}
              />
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="project-detail-completion">
                Geplanter Abschluss
              </label>
              <input
                id="project-detail-completion"
                type="date"
                className="form-input"
                value={plannedCompletion}
                onChange={(e) => setPlannedCompletion(e.target.value)}
                min={plannedStart || undefined}
              />
            </div>
          </div>
        </fieldset>
        <div className="form-field">
          <label className="form-label" htmlFor="project-detail-note">
            Notiz
          </label>
          <textarea
            id="project-detail-note"
            className="form-input"
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        {updateMutation.isError && (
          <p className="status-error" role="alert">
            Stammdaten konnten nicht gespeichert werden. Lade den aktuellen Stand und versuche es
            erneut.
          </p>
        )}
        {versionChanged && (
          <p className="status-error" role="alert">
            Die Stammdaten wurden zwischenzeitlich geändert. Schließe die Maske und öffne den
            aktuellen Stand erneut.
          </p>
        )}
        <div className="planning-form__actions">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Abbrechen
          </button>
          <button
            type="submit"
            className="btn-primary"
            disabled={
              !isDirty ||
              versionChanged ||
              !name.trim() ||
              Boolean(plannedStart && plannedCompletion && plannedStart > plannedCompletion) ||
              updateMutation.isPending
            }
          >
            {updateMutation.isPending ? "Wird gespeichert…" : "Speichern"}
          </button>
        </div>
      </form>
    </DetailPanel>
  );
}

function CloneScenarioDialog({
  projectId,
  scenarioId,
  onClose,
  onCloned,
}: {
  projectId: string;
  scenarioId: string;
  onClose: () => void;
  onCloned: (scenario: { id: string }) => void;
}) {
  const [name, setName] = useState("Kosten-Stress");
  const [kind, setKind] = useState<ScenarioKind>("stress");
  const [costIncreasePercent, setCostIncreasePercent] = useState("15");
  const [delayMonths, setDelayMonths] = useState("0");
  const cloneMutation = useCloneProjectScenario();
  const createEmptyMutation = useCreateProjectScenario();

  const handleClone = (e: React.FormEvent) => {
    e.preventDefault();
    cloneMutation.mutate(
      {
        projectId,
        scenarioId,
        input: {
          name,
          scenario_kind: kind,
          stress_cost_increase_bps: costIncreasePercent
            ? Math.round(Number(costIncreasePercent.replace(",", ".")) * 100)
            : undefined,
          stress_delay_months: delayMonths ? Number(delayMonths) : undefined,
        },
      },
      { onSuccess: onCloned },
    );
  };

  return (
    <DetailPanel title="Szenario klonen" className="project-work-panel" onClose={onClose}>
      <form
        onSubmit={handleClone}
        style={{ display: "flex", flexDirection: "column", gap: "var(--space-4)" }}
      >
        <div className="form-field">
          <label className="form-label" htmlFor="clone-name">
            Name
          </label>
          <input
            id="clone-name"
            className="form-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </div>
        <div className="form-field">
          <label className="form-label" htmlFor="clone-kind">
            Art
          </label>
          <select
            id="clone-kind"
            className="form-input"
            value={kind}
            onChange={(e) => setKind(e.target.value as ScenarioKind)}
          >
            <option value="stress">Stress</option>
            <option value="optimistic">Günstig</option>
            <option value="custom">Frei</option>
          </select>
        </div>
        <div className="form-field">
          <label className="form-label" htmlFor="clone-cost-increase">
            Kostenaufschlag auf pufferfähige Positionen (%)
          </label>
          <input
            id="clone-cost-increase"
            className="form-input form-input--mono"
            value={costIncreasePercent}
            onChange={(e) => setCostIncreasePercent(e.target.value)}
          />
        </div>
        <div className="form-field">
          <label className="form-label" htmlFor="clone-delay">
            Terminverschiebung (Monate)
          </label>
          <input
            id="clone-delay"
            className="form-input form-input--mono"
            value={delayMonths}
            onChange={(e) => setDelayMonths(e.target.value)}
          />
        </div>
        {cloneMutation.isError && (
          <p className="status-error" role="alert">
            Klonen fehlgeschlagen.
          </p>
        )}
        <button type="submit" className="btn-primary" disabled={cloneMutation.isPending}>
          Klonen
        </button>
      </form>
      <p className="metric-hint" style={{ marginTop: "var(--space-3)" }}>
        Ein leeres, unabhängiges Szenario lässt sich alternativ direkt anlegen:{" "}
        <button
          type="button"
          className="btn-secondary"
          onClick={() =>
            createEmptyMutation.mutate(
              { projectId, input: { name: "Neues Szenario" } },
              { onSuccess: onCloned },
            )
          }
        >
          Leeres Szenario
        </button>
      </p>
    </DetailPanel>
  );
}

function CompletionSection({ projectId }: { projectId: string }) {
  const { data: preview } = useCompletionPreview(projectId);
  const applyMutation = useApplyCompletion();

  if (!preview || preview.already_applied) {
    return null;
  }

  return (
    <div className="card" style={{ marginTop: "var(--space-4)" }}>
      <h2 className="card-heading">Vorhaben abschließen</h2>
      <p className="card-body">
        Legt ein Vermögens-/Schuldenobjekt „{preview.result_asset_name}“ mit{" "}
        {formatMinorUnitsAsEuro(preview.result_asset_value_minor)} an und aktiviert{" "}
        {preview.debt_plans_to_activate.length} verknüpfte(n) Tilgungsplan/-pläne.
      </p>
      {applyMutation.isError && (
        <p className="status-error" role="alert">
          Abschluss fehlgeschlagen.
        </p>
      )}
      <button
        type="button"
        className="btn-primary"
        onClick={() => applyMutation.mutate(projectId)}
        disabled={applyMutation.isPending}
      >
        Vorhaben abschließen
      </button>
    </div>
  );
}
