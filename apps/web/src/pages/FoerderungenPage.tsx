import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  useProject,
  useProjectContext,
  useProjectList,
  useProjectScenarios,
} from "../hooks/useProjects";
import { FundingPanel } from "../components/projects/FundingPanel";
import { useFundingCatalogStatus, useFundingPrograms } from "../hooks/useFunding";
import { useFormatDate } from "../hooks/useProfile";
import {
  BENEFIT_TYPE_LABELS,
  FUNDING_SCOPE_LABELS,
  NORMALIZATION_STATUS_LABELS,
} from "../lib/funding";
import { regionLabel } from "../lib/regions";
import { projectHref, projectQuestion, projectTypeLabel } from "../lib/planningPresentation";
import type { FundingProgramSummary } from "../lib/types";
import { FundingImportExportModal } from "../components/FundingImportExportModal";
import { FundingProgramEditorModal } from "../components/FundingProgramEditorModal";
import { FundingProgramDetails } from "../components/projects/FundingProgramDetails";
import { TheaPromptButton } from "../components/thea/TheaPromptButton";
import {
  ProjectWorkPanelContext,
  useProjectWorkPanelScope,
} from "../components/projects/projectWorkPanel";
import { useHousehold } from "../household/HouseholdProvider";
import "../components/projects/projectWorkPanels.css";
import "../components/projects/planningWorkspace.css";

type FoerderTab = "register" | "pruefung";
type CatalogFilter = "all" | "review" | "own";

function needsReview(program: FundingProgramSummary) {
  return (
    program.is_active &&
    (program.is_stale ||
      program.normalization_status !== "rules_complete" ||
      !program.current_version_id)
  );
}

export function FoerderungenPage() {
  const { selectedHouseholdId } = useHousehold();
  return <FundingWorkspace key={selectedHouseholdId} />;
}

function FundingWorkspace() {
  const { selectedHouseholdId } = useHousehold();
  const { canEdit } = useProjectContext();
  const [params, setParams] = useSearchParams();
  const tab: FoerderTab = params.get("tab") === "pruefung" ? "pruefung" : "register";
  const programId = tab === "register" ? params.get("program_id") : null;
  const versionId = programId ? params.get("version_id") : null;
  const [includeInactive, setIncludeInactive] = useState(false);
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState("");
  const [filter, setFilter] = useState<CatalogFilter>("all");
  const [editingProgramId, setEditingProgramId] = useState<string | null>(null);
  const detailPanels = useProjectWorkPanelScope(
    `${selectedHouseholdId}:${tab}:${params.get("project_id")}:${params.get("scenario_id")}`,
  );
  const catalog = useFundingPrograms({ includeInactive });
  const catalogStatus = useFundingCatalogStatus();
  const { formatDate } = useFormatDate();

  const rows = catalog.data ?? [];
  const ownCount = rows.filter((program) => program.is_own).length;
  const reviewCount = rows.filter(needsReview).length;
  const staleCount = rows.filter((program) => program.is_active && program.is_stale).length;
  const activeCount = rows.filter((program) => program.is_active).length;
  const lastRun = (catalogStatus.data?.providers ?? [])
    .map((provider) => provider.last_success_at)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  const counts = { all: rows.length, review: reviewCount, own: ownCount };
  const displayed = rows.filter((program) => {
    const term = search.trim().toLocaleLowerCase("de-DE");
    const matchesSearch =
      !term ||
      `${program.title} ${program.provider_name} ${program.program_code ?? ""} ${program.region_codes.map(regionLabel).join(" ")}`
        .toLocaleLowerCase("de-DE")
        .includes(term);
    return (
      matchesSearch &&
      (!kind || program.benefit_type === kind) &&
      (filter === "all" ||
        (filter === "review" && needsReview(program)) ||
        (filter === "own" && program.is_own))
    );
  });

  const changeTab = (target: FoerderTab) => {
    setEditingProgramId(null);
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("tab", target);
      next.delete("program_id");
      next.delete("version_id");
      return next;
    });
  };
  const closeProgram = () => {
    setEditingProgramId(null);
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("program_id");
        next.delete("version_id");
        return next;
      },
      { replace: true },
    );
  };
  const openProgram = (id: string) => {
    detailPanels.close("import");
    setEditingProgramId(null);
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("program_id", id);
      next.delete("version_id");
      return next;
    });
  };
  const selectVersion = (id: string | null) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (id) next.set("version_id", id);
      else next.delete("version_id");
      return next;
    });
  };
  const openImport = () => {
    closeProgram();
    detailPanels.open("import");
  };

  return (
    <ProjectWorkPanelContext.Provider value={detailPanels}>
      <section className="page funding-register planning-workspace">
        <header className="page-header planning-header">
          <div>
            <h1 className="page-heading">Förderprogramme</h1>
            <p className="planning-subtitle">Programme finden, prüfen und in Vorhaben einplanen.</p>
          </div>
          <div className="planning-actions">
            <Link to="/vorhaben" className="btn-secondary">
              Vorhaben
            </Link>
            <button type="button" className="btn-secondary" onClick={openImport}>
              {canEdit ? "Importieren / Exportieren" : "Exportieren"}
            </button>
            {tab === "register" && (
              <button type="button" className="btn-primary" onClick={() => changeTab("pruefung")}>
                Fördercheck starten
              </button>
            )}
          </div>
        </header>

        <div className="filter-tabs" role="tablist" aria-label="Förderprogramme">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "register"}
            className={`filter-tab ${tab === "register" ? "filter-tab--active" : ""}`}
            onClick={() => changeTab("register")}
          >
            Katalog
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "pruefung"}
            className={`filter-tab ${tab === "pruefung" ? "filter-tab--active" : ""}`}
            onClick={() => changeTab("pruefung")}
          >
            Fördercheck
          </button>
        </div>

        {tab === "pruefung" && <FundingCheckSection canEdit={canEdit} />}

        {tab === "register" && (
          <>
            <dl className="planning-strip" aria-label="Katalogstand">
              <div>
                <dt>Aktive Programme</dt>
                <dd>{catalog.isSuccess ? activeCount : "–"}</dd>
                <small>Im lokalen Katalog</small>
              </div>
              <div>
                <dt>Prüfbedarf</dt>
                <dd className={reviewCount > 0 ? "planning-value--warning" : ""}>
                  {catalog.isSuccess ? reviewCount : "–"}
                </dd>
                <small>
                  {catalog.isSuccess ? `${staleCount} mit überfälligem Stand` : "Datenstand"}
                </small>
              </div>
              <div>
                <dt>Eigene Einträge</dt>
                <dd>{catalog.isSuccess ? ownCount : "–"}</dd>
                <small>Über Pakete / Datei</small>
              </div>
              <div>
                <dt>Letzter erfolgreicher Kataloglauf</dt>
                <dd>{lastRun ? formatDate(lastRun) : "–"}</dd>
                <small>Kein Live-Abruf</small>
              </div>
            </dl>

            {staleCount > 0 && (
              <div className="planning-note planning-note--warning">
                <div className="planning-note__copy">
                  <strong>
                    {staleCount} {staleCount === 1 ? "Programm benötigt" : "Programme benötigen"}{" "}
                    eine Aktualitätsprüfung.
                  </strong>
                  <span>
                    Vor einer Entscheidung Konditionen an der offiziellen Quelle bestätigen. Alte
                    Stände bleiben im Katalog sichtbar.
                  </span>
                </div>
                <div className="planning-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      setFilter("review");
                      setSearch("");
                      setKind("");
                    }}
                  >
                    Prüfbedarf anzeigen
                  </button>
                  <TheaPromptButton question="Prüfe den Datenstand des lokalen Förderkatalogs. Liste überfällige oder unvollständige Programme und sage mir, welche Angaben ich an den offiziellen Quellen überprüfen sollte. Keine erfundenen Live-Konditionen.">
                    Mit Thea prüfen
                  </TheaPromptButton>
                </div>
              </div>
            )}
            {catalogStatus.isError && (
              <p className="metric-hint">Der letzte Kataloglauf konnte nicht geladen werden.</p>
            )}
            <div className="planning-filters" role="group" aria-label="Katalog filtern">
              {(
                [
                  ["all", "Alle"],
                  ["review", "Prüfbedarf"],
                  ["own", "Eigene"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className="planning-filter"
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                >
                  {label}{" "}
                  <span className="planning-filter__number">
                    {catalog.isSuccess ? counts[key] : "–"}
                  </span>
                </button>
              ))}
              {staleCount === 0 && (
                <TheaPromptButton question="Gib mir eine verständliche Übersicht über die gespeicherten Förderprogramme nach Art und Region. Welche Angaben oder Katalogpakete fehlen möglicherweise? Kennzeichne veraltete Stände.">
                  Thea zum Katalog
                </TheaPromptButton>
              )}
            </div>
            <div className="planning-toolbar" role="search" aria-label="Förderkatalog durchsuchen">
              <input
                type="search"
                className="form-input"
                placeholder="Programm, Anbieter, Nummer …"
                aria-label="Förderprogramme suchen"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <select
                className="form-input"
                aria-label="Förderart"
                value={kind}
                onChange={(event) => setKind(event.target.value)}
              >
                <option value="">Alle Förderarten</option>
                {Object.entries(BENEFIT_TYPE_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <label className="form-label">
                <input
                  type="checkbox"
                  checked={includeInactive}
                  onChange={(event) => setIncludeInactive(event.target.checked)}
                />{" "}
                Deaktivierte zeigen
              </label>
              {catalog.isSuccess && (
                <span className="planning-toolbar__count">
                  {displayed.length} von {rows.length}
                </span>
              )}
            </div>
            {catalog.isLoading && (
              <p className="placeholder-note" role="status">
                Lade Förderprogramme …
              </p>
            )}
            {catalog.isError && (
              <div className="planning-note planning-note--warning" role="alert">
                <p>Förderprogramme konnten nicht geladen werden.</p>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void catalog.refetch()}
                >
                  Erneut laden
                </button>
              </div>
            )}
            {catalog.isSuccess && displayed.length === 0 && (
              <div className="planning-empty">
                <div>
                  <h2>{rows.length ? "Keine Programme gefunden" : "Noch keine Förderprogramme"}</h2>
                  <p>
                    {rows.length
                      ? "Versuche einen anderen Suchbegriff oder Filter."
                      : "Installiere ein mitgeliefertes Paket oder lade einen eigenen geprüften Katalog."}
                  </p>
                </div>
                {rows.length ? (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      setFilter("all");
                      setKind("");
                      setSearch("");
                    }}
                  >
                    Filter zurücksetzen
                  </button>
                ) : (
                  canEdit && (
                    <button type="button" className="btn-primary" onClick={openImport}>
                      Pakete ansehen
                    </button>
                  )
                )}
              </div>
            )}
            {catalog.isSuccess && displayed.length > 0 && (
              <ul className="planning-list" aria-label="Förderkatalog">
                {displayed.map((program) => (
                  <li key={program.id}>
                    <button
                      type="button"
                      className="planning-row"
                      aria-current={programId === program.id ? "true" : undefined}
                      onClick={() => openProgram(program.id)}
                    >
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
                            <path d="M4 9 12 4 20 9M5 10h14M6 11v7m4-7v7m4-7v7M4 20h16" />
                          </svg>
                        </span>
                        <span className="planning-row__copy">
                          <strong>{program.title}</strong>
                          <span className="planning-row__meta">
                            <span>{program.provider_name}</span>
                            <span>{program.is_own ? "Eigener Eintrag" : "Mitgeliefert"}</span>
                          </span>
                        </span>
                      </span>
                      <span className="planning-row__fact">
                        <span className="planning-row__label">Förderart / Region</span>
                        <strong>
                          {program.benefit_type
                            ? (BENEFIT_TYPE_LABELS[program.benefit_type] ?? program.benefit_type)
                            : "Nicht angegeben"}
                        </strong>
                        <span className="planning-row__label">
                          {program.region_codes.length
                            ? program.region_codes.map(regionLabel).join(", ")
                            : FUNDING_SCOPE_LABELS[program.scope]}
                        </span>
                      </span>
                      <span className="planning-row__fact planning-row__fact--extra">
                        <span
                          className={`status-badge status-badge--${!program.is_active ? "neutral" : program.is_stale || needsReview(program) ? "warning" : "positive"}`}
                        >
                          {!program.is_active
                            ? "Deaktiviert"
                            : program.is_stale
                              ? "Veraltet"
                              : needsReview(program)
                                ? "Regeln prüfen"
                                : "Stand nicht überfällig"}
                        </span>
                        <span className="planning-row__label">
                          {program.review_due_at
                            ? `Prüfen bis ${formatDate(program.review_due_at)}`
                            : program.normalization_status
                              ? NORMALIZATION_STATUS_LABELS[program.normalization_status]
                              : "Kein Prüfdatum"}
                        </span>
                      </span>
                      <span className="planning-row__arrow" aria-hidden="true">
                        ›
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {detailPanels.active === "import" && !programId && (
          <FundingImportExportModal
            onClose={() => detailPanels.close("import")}
            programs={rows}
            canEdit={canEdit}
          />
        )}
        {programId &&
          (editingProgramId === programId && canEdit ? (
            <FundingProgramEditorModal
              key={programId}
              programId={programId}
              onClose={() => setEditingProgramId(null)}
              onSaved={openProgram}
            />
          ) : (
            <FundingProgramDetails
              key={programId}
              programId={programId}
              versionId={versionId}
              onSelectVersion={selectVersion}
              canEdit={canEdit}
              onEdit={() => setEditingProgramId(programId)}
              onClose={closeProgram}
            />
          ))}
      </section>
    </ProjectWorkPanelContext.Provider>
  );
}

function FundingCheckSection({ canEdit }: { canEdit: boolean }) {
  const [params, setParams] = useSearchParams();
  const requestedProjectId = params.get("project_id");
  const requestedScenarioId = params.get("scenario_id");
  const projects = useProjectList({ includeArchived: Boolean(requestedProjectId) });
  const projectId =
    requestedProjectId ??
    projects.data?.find(
      (project) =>
        project.status === "active" || project.status === "planning" || project.status === "idea",
    )?.id ??
    projects.data?.[0]?.id ??
    null;
  const validProjectId = projects.data?.some((project) => project.id === projectId)
    ? projectId
    : null;
  const projectQuery = useProject(validProjectId);
  const scenarios = useProjectScenarios(validProjectId);
  const scenario = requestedScenarioId
    ? scenarios.data?.find((entry) => entry.id === requestedScenarioId)
    : (scenarios.data?.find((entry) => entry.status === "selected") ?? scenarios.data?.[0]);
  const project = projectQuery.data;
  const chooseProject = (id: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (id) next.set("project_id", id);
      else next.delete("project_id");
      next.delete("scenario_id");
      return next;
    });
  };
  const chooseScenario = (id: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (validProjectId) next.set("project_id", validProjectId);
      if (id) next.set("scenario_id", id);
      else next.delete("scenario_id");
      return next;
    });
  };

  if (projects.isLoading)
    return (
      <p className="placeholder-note" role="status">
        Lade Vorhaben …
      </p>
    );
  if (projects.isError)
    return (
      <p className="status-error" role="alert">
        Vorhaben konnten nicht geladen werden.
      </p>
    );
  if (!projects.data?.length)
    return (
      <div className="planning-empty">
        <div>
          <h2>Noch kein Vorhaben</h2>
          <p>Lege ein Vorhaben mit Art und Standort an, um passende Förderprogramme zu prüfen.</p>
        </div>
        <Link to="/vorhaben" className="btn-primary">
          Zu den Vorhaben
        </Link>
      </div>
    );

  return (
    <div className="planning-overview">
      <div className="planning-card">
        <div className="planning-card__heading">
          <h2>Förderung für ein Vorhaben prüfen</h2>
          {project && (
            <Link
              to={projectHref(project.id, "uebersicht", scenario?.id)}
              className="btn-secondary"
            >
              ‹ Zum Vorhaben
            </Link>
          )}
        </div>
        <div className="planning-form__two">
          <div className="form-field">
            <label className="form-label" htmlFor="funding-check-project">
              Vorhaben
            </label>
            <select
              id="funding-check-project"
              className="form-input"
              value={validProjectId ?? ""}
              onChange={(event) => chooseProject(event.target.value)}
            >
              {!validProjectId && <option value="">Vorhaben auswählen</option>}
              {projects.data.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </div>
          <div className="form-field">
            <label className="form-label" htmlFor="funding-check-scenario">
              Szenario
            </label>
            <select
              id="funding-check-scenario"
              className="form-input"
              value={scenario?.id ?? ""}
              onChange={(event) => chooseScenario(event.target.value)}
              disabled={!validProjectId || scenarios.isLoading}
            >
              {!scenario && (
                <option value="">{scenarios.isLoading ? "Lädt …" : "Szenario auswählen"}</option>
              )}
              {(scenarios.data ?? []).map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                  {entry.status === "selected" ? " (Entscheidungsstand)" : ""}
                </option>
              ))}
            </select>
          </div>
        </div>
        {project && (
          <div className="planning-card__heading">
            <p className="metric-hint">
              {projectTypeLabel(project.project_type)} ·{" "}
              {project.region_code ? regionLabel(project.region_code) : "Bundesland fehlt"}
            </p>
            <TheaPromptButton
              question={projectQuestion(
                "Welche Programme im gespeicherten Katalog passen grundsätzlich zur Art und Region meines Vorhabens? Welche Angaben sollte ich für den lokalen Fördercheck ergänzen? Gib keine Förderzusage und nenne den Katalogstand.",
                project.id,
                scenario?.id,
              )}
            >
              Mit Thea vorbereiten
            </TheaPromptButton>
          </div>
        )}
        {project && !project.region_code && (
          <div className="planning-note planning-note--warning">
            <p>Ohne Bundesland werden regionale Programme nicht gefunden.</p>
            <Link
              to={projectHref(project.id, "uebersicht", scenario?.id)}
              className="btn-secondary"
            >
              Standort ergänzen
            </Link>
          </div>
        )}
      </div>
      {requestedProjectId && !validProjectId && (
        <p className="status-error" role="alert">
          Das verlinkte Vorhaben ist nicht verfügbar. Bitte wähle ein Vorhaben.
        </p>
      )}
      {(projectQuery.isError || scenarios.isError) && (
        <p className="status-error" role="alert">
          Projekt oder Szenarien konnten nicht geladen werden.
        </p>
      )}
      {validProjectId &&
        requestedScenarioId &&
        !scenario &&
        !scenarios.isLoading &&
        !scenarios.isError && (
          <div className="planning-note planning-note--warning" role="alert">
            <p>Das verlinkte Szenario ist nicht verfügbar.</p>
            <button type="button" className="btn-secondary" onClick={() => chooseScenario("")}>
              Aktuelles Szenario wählen
            </button>
          </div>
        )}
      {validProjectId &&
        !requestedScenarioId &&
        !scenarios.isLoading &&
        !scenarios.isError &&
        !scenario && (
          <div className="planning-empty">
            <div>
              <h2>Kein Szenario vorhanden</h2>
              <p>Lege zuerst ein Planungsszenario für dieses Vorhaben an.</p>
            </div>
            <Link to={projectHref(validProjectId)} className="btn-secondary">
              Vorhaben öffnen
            </Link>
          </div>
        )}
      {project && scenario && (
        <FundingPanel
          key={`${project.id}:${scenario.id}`}
          project={project}
          scenario={scenario}
          canEdit={canEdit}
        />
      )}
    </div>
  );
}
