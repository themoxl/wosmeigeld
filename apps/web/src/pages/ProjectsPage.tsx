import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useCreateProject, useProjectContext, useProjectList } from "../hooks/useProjects";
import { useHousehold } from "../household/HouseholdProvider";
import { useFormatDate } from "../hooks/useProfile";
import { formatMinorUnitsAsEuro } from "../lib/money";
import { GERMAN_REGION_OPTIONS } from "../lib/regions";
import type { MajorProjectCreateInput, ProjectType } from "../lib/types";
import { DetailPanel } from "../components/DetailPanel";
import { TheaPromptButton } from "../components/thea/TheaPromptButton";
import {
  isPlanningProject,
  PROJECT_STATUS_LABELS,
  PROJECT_TYPE_OPTIONS,
  projectHref,
  projectStatusTone,
  projectTypeLabel,
} from "../lib/planningPresentation";
import "../components/projects/projectWorkPanels.css";
import "../components/projects/planningWorkspace.css";

const TEMPLATE_OPTIONS: { value: string; label: string; forType: ProjectType[] }[] = [
  { value: "", label: "Leer beginnen", forType: [] },
  { value: "home_build_de", label: "Hausbau Deutschland", forType: ["home_build"] },
  {
    value: "property_purchase_de",
    label: "Immobilienkauf Deutschland",
    forType: ["property_purchase"],
  },
  { value: "renovation_de", label: "Sanierung", forType: ["renovation"] },
  {
    value: "general_major_purchase",
    label: "Allgemeine Großanschaffung",
    forType: ["vehicle", "solar", "education", "business", "other"],
  },
];

type ListFilter = "all" | "planning" | "active" | "finished";

export function ProjectsPage() {
  const { selectedHouseholdId } = useHousehold();
  return <ProjectsWorkspace key={selectedHouseholdId} />;
}

function ProjectsWorkspace() {
  const navigate = useNavigate();
  const { canEdit } = useProjectContext();
  const { formatDate } = useFormatDate();
  const [statusFilter, setStatusFilter] = useState<ListFilter>("all");
  const [typeFilter, setTypeFilter] = useState("");
  const [search, setSearch] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [isWizardOpen, setIsWizardOpen] = useState(false);

  const { data: projects, isLoading, isError, refetch } = useProjectList({ includeArchived });
  const createMutation = useCreateProject();

  const [name, setName] = useState("");
  const [projectType, setProjectType] = useState<ProjectType>("home_build");
  const [templateKey, setTemplateKey] = useState("home_build_de");
  const [regionCode, setRegionCode] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [plannedCompletion, setPlannedCompletion] = useState("");

  const resetWizard = () => {
    setName("");
    setProjectType("home_build");
    setTemplateKey("home_build_de");
    setRegionCode("");
    setPostalCode("");
    setPlannedCompletion("");
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const input: MajorProjectCreateInput = {
      name: name.trim(),
      project_type: projectType,
      template_key: templateKey || undefined,
      region_code: regionCode || undefined,
      postal_code: postalCode.trim() || undefined,
      planned_completion_on: plannedCompletion || undefined,
    };
    createMutation.mutate(input, {
      onSuccess: (project) => {
        setIsWizardOpen(false);
        resetWizard();
        navigate(`/vorhaben/${project.id}`);
      },
    });
  };

  const availableTemplates = TEMPLATE_OPTIONS.filter(
    (option) => option.forType.length === 0 || option.forType.includes(projectType),
  );
  const rows = projects ?? [];
  const planning = rows.filter((project) => isPlanningProject(project.status)).length;
  const active = rows.filter((project) => project.status === "active").length;
  const finished = rows.filter(
    (project) => !isPlanningProject(project.status) && project.status !== "active",
  ).length;
  const counts = { all: rows.length, planning, active, finished };
  const filtered = rows.filter((project) => {
    const statusMatches =
      statusFilter === "all" ||
      (statusFilter === "planning" && isPlanningProject(project.status)) ||
      (statusFilter === "active" && project.status === "active") ||
      (statusFilter === "finished" &&
        !isPlanningProject(project.status) &&
        project.status !== "active");
    const term = search.trim().toLocaleLowerCase("de-DE");
    return (
      statusMatches &&
      (!typeFilter || project.project_type === typeFilter) &&
      (!term ||
        `${project.name} ${projectTypeLabel(project.project_type)} ${project.selected_scenario_name ?? ""}`
          .toLocaleLowerCase("de-DE")
          .includes(term))
    );
  });
  const resetFilters = () => {
    setSearch("");
    setStatusFilter("all");
    setTypeFilter("");
  };

  return (
    <section className="page project-register planning-workspace">
      <header className="page-header planning-header">
        <div>
          <h1 className="page-heading">Vorhaben</h1>
          <p className="planning-subtitle">Von der Idee bis zur Finanzierung.</p>
        </div>
        <div className="planning-actions">
          <Link to="/foerderungen" className="btn-secondary">
            Förderprogramme
          </Link>
          <TheaPromptButton question="Verschaffe mir einen Überblick über meine Vorhaben: Was ist in Planung, wo fehlen Entscheidungen oder Zahlen und was sollte ich als Nächstes tun?">
            Mit Thea planen
          </TheaPromptButton>
          <button
            type="button"
            className="btn-primary"
            onClick={() => {
              resetWizard();
              createMutation.reset();
              setIsWizardOpen(true);
            }}
            disabled={!canEdit}
          >
            + Vorhaben
          </button>
        </div>
      </header>

      <div className="planning-filters" role="group" aria-label="Vorhabenstatus filtern">
        {(
          [
            ["all", "Alle"],
            ["planning", "In Vorbereitung"],
            ["active", "In Umsetzung"],
            ["finished", "Beendet"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className="planning-filter"
            aria-pressed={statusFilter === key}
            onClick={() => setStatusFilter(key)}
          >
            {label}{" "}
            <span className="planning-filter__number">
              {isLoading || isError ? "–" : counts[key]}
            </span>
          </button>
        ))}
      </div>

      <div className="planning-toolbar" role="search" aria-label="Vorhaben filtern">
        <input
          type="search"
          className="form-input"
          placeholder="Vorhaben suchen …"
          aria-label="Vorhaben suchen"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select
          className="form-input"
          aria-label="Vorhabenart"
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
        >
          <option value="">Alle Arten</option>
          {PROJECT_TYPE_OPTIONS.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <label className="form-label">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(e) => setIncludeArchived(e.target.checked)}
          />
          Archivierte zeigen
        </label>
        {!isLoading && !isError && (
          <span className="planning-toolbar__count">
            {filtered.length} von {rows.length}
          </span>
        )}
      </div>

      {isLoading && (
        <p className="placeholder-note" role="status">
          Lade Vorhaben…
        </p>
      )}
      {isError && (
        <div className="planning-note planning-note--warning" role="alert">
          <p>Vorhaben konnten nicht geladen werden.</p>
          <button type="button" className="btn-secondary" onClick={() => void refetch()}>
            Erneut laden
          </button>
        </div>
      )}

      {!isLoading && !isError && filtered.length === 0 && (
        <div className="planning-empty">
          <div>
            <h2>{rows.length > 0 ? "Keine passenden Vorhaben" : "Noch kein Vorhaben angelegt"}</h2>
            <p>
              {rows.length > 0
                ? "Versuche einen anderen Filter oder Suchbegriff."
                : "Lege ein Ziel an und plane Kosten, Förderungen und Finanzierung Schritt für Schritt."}
            </p>
          </div>
          {rows.length > 0 ? (
            <button type="button" className="btn-secondary" onClick={resetFilters}>
              Filter zurücksetzen
            </button>
          ) : (
            canEdit && (
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  resetWizard();
                  createMutation.reset();
                  setIsWizardOpen(true);
                }}
              >
                Erstes Vorhaben anlegen
              </button>
            )
          )}
        </div>
      )}

      {!isError && filtered.length > 0 && (
        <ul className="planning-list" aria-label="Vorhabenliste">
          {filtered.map((project) => (
            <li key={project.id}>
              <Link className="planning-row" to={projectHref(project.id)} aria-label={project.name}>
                <span className="planning-row__identity">
                  <span className="planning-row__icon" aria-hidden="true">
                    <svg
                      viewBox="0 0 24 24"
                      width="20"
                      height="20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M3 10 12 3l9 7v10h-7v-6h-4v6H3z" />
                    </svg>
                  </span>
                  <span className="planning-row__copy">
                    <strong>{project.name}</strong>
                    <span className="planning-row__meta">
                      <span>{projectTypeLabel(project.project_type)}</span>
                      <span
                        className={`status-badge status-badge--${projectStatusTone(project.status)}`}
                      >
                        {PROJECT_STATUS_LABELS[project.status]}
                      </span>
                    </span>
                  </span>
                </span>
                <span className="planning-row__fact">
                  <span className="planning-row__label">Projektkosten</span>
                  <strong>
                    {project.project_cash_cost_minor == null
                      ? "Noch offen"
                      : formatMinorUnitsAsEuro(project.project_cash_cost_minor)}
                  </strong>
                  <span className="planning-row__label">
                    {project.selected_scenario_name || "Kein Entscheidungsstand"}
                  </span>
                </span>
                <span className="planning-row__fact planning-row__fact--extra">
                  <span className="planning-row__label">Zieltermin</span>
                  <strong>
                    {project.planned_completion_on
                      ? formatDate(project.planned_completion_on)
                      : "Nicht festgelegt"}
                  </strong>
                </span>
                <span className="planning-row__arrow" aria-hidden="true">
                  ›
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      {isWizardOpen && (
        <DetailPanel
          title="Neues Vorhaben"
          subtitle="Mit einer Vorlage starten oder frei planen."
          className="project-work-panel"
          onClose={() => setIsWizardOpen(false)}
        >
          <form onSubmit={handleSubmit} className="planning-form">
            <div className="form-field">
              <label className="form-label" htmlFor="project-name">
                Name *
              </label>
              <input
                id="project-name"
                type="text"
                className="form-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={160}
                placeholder="z. B. Haus sanieren"
              />
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="project-type">
                Art
              </label>
              <select
                id="project-type"
                className="form-input"
                value={projectType}
                onChange={(e) => {
                  const value = e.target.value as ProjectType;
                  setProjectType(value);
                  const firstMatch = TEMPLATE_OPTIONS.find((option) =>
                    option.forType.includes(value),
                  );
                  setTemplateKey(firstMatch?.value ?? "");
                }}
              >
                {PROJECT_TYPE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="project-template">
                Vorlage
              </label>
              <select
                id="project-template"
                className="form-input"
                value={templateKey}
                onChange={(e) => setTemplateKey(e.target.value)}
              >
                {availableTemplates.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <p className="metric-hint">
                Vorlagen bringen passende Kostenbereiche mit. Die Beträge legst du selbst fest.
              </p>
            </div>
            <fieldset>
              <legend>Standort und Termin (optional)</legend>
              <div className="form-field">
                <label className="form-label" htmlFor="project-region">
                  Bundesland
                </label>
                <select
                  id="project-region"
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
                <p className="metric-hint">
                  Wichtig für die Suche nach regionalen Förderprogrammen.
                </p>
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="project-postal-code">
                  Postleitzahl
                </label>
                <input
                  id="project-postal-code"
                  type="text"
                  inputMode="numeric"
                  className="form-input form-input--mono"
                  value={postalCode}
                  onChange={(e) => setPostalCode(e.target.value)}
                  placeholder="optional"
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="project-target-date">
                  Geplanter Abschluss
                </label>
                <input
                  id="project-target-date"
                  type="date"
                  className="form-input"
                  value={plannedCompletion}
                  onChange={(event) => setPlannedCompletion(event.target.value)}
                />
              </div>
            </fieldset>
            {createMutation.isError && (
              <p className="status-error" role="alert">
                Vorhaben konnte nicht angelegt werden.
              </p>
            )}
            <div className="planning-form__actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setIsWizardOpen(false)}
              >
                Abbrechen
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={!canEdit || createMutation.isPending || !name.trim()}
              >
                {createMutation.isPending ? "Wird angelegt…" : "Anlegen"}
              </button>
            </div>
          </form>
        </DetailPanel>
      )}
    </section>
  );
}
