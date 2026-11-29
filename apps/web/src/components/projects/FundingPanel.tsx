import { useState } from "react";
import { Link } from "react-router-dom";
import {
  useAdoptFundingMatch,
  useEligibilityProfile,
  useEvaluateFundingCombinations,
  useFundingMatches,
  useFundingProgram,
  useFundingPrograms,
  useRunFundingCheck,
  useSaveEligibilityProfile,
} from "../../hooks/useFunding";
import { useFinancingSources } from "../../hooks/useProjects";
import { useFormatDate } from "../../hooks/useProfile";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import {
  APPLICANT_TYPE_OPTIONS,
  FUNDING_STATUS_BADGE_CLASS,
  FUNDING_STATUS_LABELS,
} from "../../lib/funding";
import {
  collectFundingProfileFacts,
  fundingProfileDraft,
  type FundingProfileDraft,
  type YesNoUnknown,
} from "../../lib/fundingProfile";
import { loanRateOptions, loanTermVariants } from "../../lib/fundingTerms";
import { fundingProgramHref, projectHref, projectQuestion } from "../../lib/planningPresentation";
import type {
  AdoptMatchResponse,
  CombinationEvaluateResponse,
  EligibilityProfile,
  FundingCheckRunResponse,
  FundingMatch,
  MajorProject,
  ProjectScenario,
} from "../../lib/types";
import { DetailPanel } from "../DetailPanel";
import { TheaPromptButton } from "../thea/TheaPromptButton";
import { useProjectWorkPanel } from "./projectWorkPanel";

interface FundingPanelProps {
  project: MajorProject;
  scenario: ProjectScenario;
  canEdit: boolean;
}

const UNKNOWN_REASON: Record<string, string> = {
  funding_data_stale: "Der vorgesehene Prüfzeitpunkt ist zum gewählten Stichtag überschritten.",
  normalization_incomplete: "Die hinterlegten Förderregeln reichen für eine Auswertung nicht aus.",
  funding_rule_unsupported:
    "Eine hinterlegte Regel kann noch nicht automatisch ausgewertet werden.",
};

const COMBINATION_LABELS = {
  compatible: "Kombinierbar laut Katalog",
  incompatible: "Nicht kombinierbar",
  manual_check: "Manuell prüfen",
  unknown: "Unklar",
} as const;

const ADOPTION_WARNINGS: Record<string, string> = {
  kein_zinssatz_im_katalog:
    "Kein Zinssatz hinterlegt; ergänze die Darlehenskonditionen in der Finanzierung.",
  keine_tilgungsvorgabe_im_katalog: "Keine Tilgungsvorgabe hinterlegt; ergänze den Tilgungsplan.",
};

type AdoptedSource = { title: string; result: AdoptMatchResponse };

function amount(value: number | null | undefined) {
  return value == null ? "–" : formatMinorUnitsAsEuro(value);
}

function reason(match: FundingMatch) {
  return match.unknown_reason
    ? (UNKNOWN_REASON[match.unknown_reason] ??
        "Der Regelcheck konnte keine eindeutige Bewertung ermitteln.")
    : null;
}

export function FundingPanel({ project, scenario, canEdit }: FundingPanelProps) {
  const projectId = project.id;
  const scenarioId = scenario.id;
  const profileQuery = useEligibilityProfile(projectId);
  const matchesQuery = useFundingMatches(projectId, scenarioId);
  const runCheck = useRunFundingCheck();
  const profilePanel = useProjectWorkPanel();
  const { formatDate } = useFormatDate();
  const [adopted, setAdopted] = useState<AdoptedSource | null>(null);

  const profile = profileQuery.data ?? null;
  const lastRun = runCheck.data ?? matchesQuery.data;
  const facts = profile?.facts ?? {};
  const count = Object.values(fundingProfileDraft(facts)).filter((value) => value !== "").length;
  const profileNewer = Boolean(
    lastRun && profile && Date.parse(profile.updated_at) > Date.parse(lastRun.created_at),
  );
  const contextNewer = Boolean(
    lastRun &&
    (lastRun.scenario_version !== scenario.version ||
      Date.parse(project.updated_at) > Date.parse(lastRun.created_at)),
  );
  const outdated = profileNewer || contextNewer;
  const startCheck = () => {
    setAdopted(null);
    runCheck.mutate({ projectId, scenarioId });
  };
  const saved = (check: boolean) => {
    profilePanel.close();
    runCheck.reset();
    if (check) startCheck();
  };

  return (
    <div className="planning-overview">
      <div className="planning-card">
        <div className="planning-card__heading">
          <h2>Förderprofil</h2>
          <div className="planning-actions">
            {canEdit && (
              <button
                type="button"
                className="btn-secondary"
                disabled={profileQuery.isPending || profileQuery.isError || runCheck.isPending}
                onClick={profilePanel.open}
              >
                {profile ? "Profil bearbeiten" : "Profil ergänzen"}
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                className="btn-primary"
                disabled={runCheck.isPending || profileQuery.isPending || profileQuery.isError}
                onClick={startCheck}
              >
                {runCheck.isPending ? "Prüft …" : "Förderung prüfen"}
              </button>
            )}
          </div>
        </div>
        {profileQuery.isPending ? (
          <p className="placeholder-note" role="status">
            Lade Förderprofil …
          </p>
        ) : profileQuery.isError ? (
          <div className="planning-note planning-note--warning" role="alert">
            <p>Förderprofil konnte nicht geladen werden.</p>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => void profileQuery.refetch()}
            >
              Erneut laden
            </button>
          </div>
        ) : (
          <div className="planning-card__heading">
            <p className="card-body">
              {count > 0
                ? count + " Angaben hinterlegt"
                : "Noch keine Angaben hinterlegt. Unbekannte Angaben bleiben offen."}
              {profile?.manual_confirmations.length
                ? " · " + profile.manual_confirmations.length + " manuelle Bestätigungen"
                : ""}
            </p>
            <p className="metric-hint">
              Prüfdatum:{" "}
              {typeof facts.application_date === "string" && facts.application_date
                ? formatDate(facts.application_date)
                : formatDate(scenario.as_of_date) + " (Szenariodatum)"}
            </p>
          </div>
        )}
        <p className="metric-hint">
          Der Regelcheck läuft lokal. Thea kann Katalogdaten und gespeicherten Prüfstatus erklären,
          nicht deine privaten Profilwerte.
        </p>
      </div>

      {profilePanel.isOpen && !profileQuery.isPending && !profileQuery.isError && canEdit && (
        <FundingProfileEditor
          key={projectId}
          projectId={projectId}
          profile={profile}
          onClose={profilePanel.close}
          onSaved={saved}
        />
      )}

      <div className="planning-card">
        <div className="planning-card__heading">
          <h2>Prüfergebnis</h2>
          {lastRun && (
            <span className="metric-hint">
              Gespeicherter Stand: {formatDate(lastRun.created_at)}
            </span>
          )}
        </div>
        {runCheck.isError && (
          <p className="status-error" role="alert">
            Fördercheck fehlgeschlagen. Es wurde keine Finanzierung angelegt.
          </p>
        )}
        {matchesQuery.isError && !lastRun && (
          <p className="status-error" role="alert">
            Das letzte Prüfergebnis konnte nicht geladen werden.
          </p>
        )}
        {matchesQuery.isPending && !lastRun && (
          <p className="placeholder-note" role="status">
            Lade Prüfergebnis …
          </p>
        )}
        {outdated && lastRun && (
          <div className="planning-note planning-note--warning" role="status">
            <p>
              Vorhaben, Szenario oder Profil wurden seit dieser Prüfung geändert. Bitte erneut
              prüfen, bevor du etwas einplanst.
            </p>
          </div>
        )}
        {!lastRun && !matchesQuery.isPending && !matchesQuery.isError && (
          <div className="planning-empty">
            <div>
              <h2>Bereit für den Fördercheck</h2>
              <p>
                Ergänze bekannte Profilangaben und starte die Prüfung. Gründe für fehlende oder
                nicht passende Programme werden anschließend angezeigt.
              </p>
            </div>
          </div>
        )}
        {lastRun && (
          <FundingResults
            key={lastRun.id}
            project={project}
            scenario={scenario}
            run={lastRun}
            profile={profile}
            canEdit={canEdit && !profileQuery.isError && !profileQuery.isPending}
            outdated={outdated || runCheck.isPending}
            onProfileSaved={() => saved(true)}
            onAdopted={setAdopted}
          />
        )}
        {adopted && (
          <div className="planning-note" role="status">
            <div className="planning-note__copy">
              <strong>{adopted.title} wurde als Finanzierungsquelle eingeplant.</strong>
              {adopted.result.warnings?.map((warning) => (
                <span key={warning} style={{ display: "block" }}>
                  {ADOPTION_WARNINGS[warning] ?? `Konditionen prüfen (${warning})`}
                </span>
              ))}
            </div>
            <Link
              to={`${projectHref(project.id, "finanzierung", scenarioId)}&source=${encodeURIComponent(adopted.result.financing_source_id)}`}
              className="btn-secondary"
            >
              In Finanzierung ansehen
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}

function YesNoField({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: YesNoUnknown;
  onChange: (value: YesNoUnknown) => void;
}) {
  return (
    <div className="form-field">
      <label className="form-label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="form-input"
        value={value}
        onChange={(event) => onChange(event.target.value as YesNoUnknown)}
      >
        <option value="">Keine Angabe</option>
        <option value="yes">Ja</option>
        <option value="no">Nein</option>
      </select>
    </div>
  );
}

function FundingProfileEditor({
  projectId,
  profile,
  onClose,
  onSaved,
}: {
  projectId: string;
  profile: EligibilityProfile | null;
  onClose: () => void;
  onSaved: (check: boolean) => void;
}) {
  const [draft, setDraft] = useState(() => fundingProfileDraft(profile?.facts ?? {}));
  const [openedVersion] = useState(profile?.version ?? null);
  const [formError, setFormError] = useState<string | null>(null);
  const saveProfile = useSaveEligibilityProfile();
  const field = <K extends keyof FundingProfileDraft>(name: K, value: FundingProfileDraft[K]) =>
    setDraft((current) => ({ ...current, [name]: value }));

  const save = (check: boolean) => {
    setFormError(null);
    if ((profile?.version ?? null) !== openedVersion) {
      setFormError(
        "Das Profil wurde zwischenzeitlich geändert. Öffne das Profil erneut, bevor du speicherst.",
      );
      return;
    }
    try {
      const facts = collectFundingProfileFacts(profile?.facts ?? {}, draft);
      saveProfile.mutate(
        { projectId, input: { facts, manual_confirmations: profile?.manual_confirmations ?? [] } },
        { onSuccess: () => onSaved(check) },
      );
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Eingaben prüfen.");
    }
  };

  return (
    <DetailPanel
      title="Förderprofil"
      subtitle="Trage nur ein, was du weißt. Leer bedeutet unbekannt."
      className="project-work-panel"
      onClose={onClose}
    >
      <form
        className="planning-form"
        onSubmit={(event) => {
          event.preventDefault();
          save(true);
        }}
      >
        <fieldset>
          <legend>Antrag &amp; Haushalt</legend>
          <div className="form-field">
            <label className="form-label" htmlFor="funding-applicant-type">
              Antragstellerart
            </label>
            <select
              id="funding-applicant-type"
              className="form-input"
              value={draft.applicantType}
              onChange={(event) => field("applicantType", event.target.value)}
            >
              <option value="">Keine Angabe</option>
              {draft.applicantType &&
                !APPLICANT_TYPE_OPTIONS.some((option) => option.value === draft.applicantType) && (
                  <option value={draft.applicantType}>{draft.applicantType}</option>
                )}
              {APPLICANT_TYPE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="form-field">
            <label className="form-label" htmlFor="funding-application-date">
              Geplantes Antragsdatum
            </label>
            <input
              id="funding-application-date"
              type="date"
              className="form-input"
              value={draft.applicationDate}
              onChange={(event) => field("applicationDate", event.target.value)}
            />
            <p className="metric-hint">Ohne Angabe gilt das Datum des Szenarios.</p>
          </div>
          <div className="form-field">
            <label className="form-label" htmlFor="funding-income">
              Jahreshaushaltseinkommen (€)
            </label>
            <input
              id="funding-income"
              className="form-input form-input--mono"
              inputMode="decimal"
              value={draft.incomeEuro}
              onChange={(event) => field("incomeEuro", event.target.value)}
              placeholder="Keine Angabe"
            />
          </div>
          <div className="form-field">
            <label className="form-label" htmlFor="funding-children">
              Anzahl Kinder im Haushalt
            </label>
            <input
              id="funding-children"
              className="form-input"
              inputMode="numeric"
              value={draft.childrenCount}
              onChange={(event) => field("childrenCount", event.target.value)}
              placeholder="Keine Angabe"
            />
          </div>
          <div className="form-field">
            <label className="form-label" htmlFor="funding-disability">
              Grad der Behinderung (%)
            </label>
            <input
              id="funding-disability"
              className="form-input"
              inputMode="numeric"
              value={draft.disabilityPercent}
              onChange={(event) => field("disabilityPercent", event.target.value)}
              placeholder="Optional"
            />
          </div>
        </fieldset>
        <fieldset>
          <legend>Wohneigentum</legend>
          <YesNoField
            id="funding-self-occupied"
            label="Immobilie wird nach Erwerb/Bau selbst genutzt"
            value={draft.selfOccupied}
            onChange={(value) => field("selfOccupied", value)}
          />
          <YesNoField
            id="funding-existing-homeowner"
            label="Es besteht bereits Wohneigentum"
            value={draft.existingHomeowner}
            onChange={(value) => field("existingHomeowner", value)}
          />
        </fieldset>
        <p className="metric-hint">
          Deine Profilwerte werden nicht an die KI oder Förderstellen übergeben.
        </p>
        {(formError || saveProfile.isError) && (
          <p className="status-error" role="alert">
            {formError ?? "Förderprofil konnte nicht gespeichert werden."}
          </p>
        )}
        <div className="planning-form__actions">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Abbrechen
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={saveProfile.isPending}
            onClick={() => save(false)}
          >
            Profil speichern
          </button>
          <button type="submit" className="btn-primary" disabled={saveProfile.isPending}>
            {saveProfile.isPending ? "Speichert …" : "Speichern & prüfen"}
          </button>
        </div>
      </form>
    </DetailPanel>
  );
}

type MatchFilter = "all" | "eligible" | "open" | "ineligible";

function FundingResults({
  project,
  scenario,
  run,
  profile,
  canEdit,
  outdated,
  onProfileSaved,
  onAdopted,
}: FundingPanelProps & {
  run: FundingCheckRunResponse;
  profile: EligibilityProfile | null;
  outdated: boolean;
  onProfileSaved: () => void;
  onAdopted: (adopted: AdoptedSource) => void;
}) {
  const projectId = project.id;
  const scenarioId = scenario.id;
  const [filter, setFilter] = useState<MatchFilter>("all");
  const [selected, setSelected] = useState<string[]>([]);
  const [matchId, setMatchId] = useState<string | null>(null);
  const detail = useProjectWorkPanel();
  const combinations = useEvaluateFundingCombinations();
  const financing = useFinancingSources(projectId, scenarioId);
  const catalog = useFundingPrograms({
    countryCode: project.country_code,
    projectType: project.project_type,
    regionCode: project.region_code ?? undefined,
    includeInactive: false,
  });
  const byProgramId = new Map((catalog.data ?? []).map((program) => [program.id, program]));
  const obsoleteCatalog =
    catalog.isSuccess &&
    run.matches.some((match) => {
      const program = byProgramId.get(match.program_id);
      return (
        !program || !program.is_active || program.current_version_id !== match.program_version_id
      );
    });
  const requiresCheck = outdated || obsoleteCatalog;
  const counts = {
    all: run.matches.length,
    eligible: run.matches.filter((match) => match.status === "eligible").length,
    open: run.matches.filter(
      (match) => match.status === "unknown" || match.status === "potentially_eligible",
    ).length,
    ineligible: run.matches.filter((match) => match.status === "ineligible").length,
  };
  const results = run.matches.filter(
    (match) =>
      filter === "all" ||
      match.status === filter ||
      (filter === "open" &&
        (match.status === "unknown" || match.status === "potentially_eligible")),
  );
  const current = run.matches.find((match) => match.id === matchId);
  const toggle = (id: string) => {
    setSelected((previous) =>
      previous.includes(id)
        ? previous.filter((entry) => entry !== id)
        : previous.length < 10
          ? [...previous, id]
          : previous,
    );
    combinations.reset();
  };

  return (
    <>
      {obsoleteCatalog && !outdated && (
        <p className="status-error" role="status">
          Der Katalog wurde seit dieser Prüfung verändert. Starte einen neuen Fördercheck.
        </p>
      )}
      {run.warnings.length > 0 && (
        <ul className="planning-criteria">
          {run.warnings.map((warning) => (
            <li key={warning}>{UNKNOWN_REASON[warning] ?? warning}</li>
          ))}
        </ul>
      )}
      <div className="planning-card__heading">
        <div className="planning-filters" role="group" aria-label="Prüfergebnisse filtern">
          {(
            [
              ["all", "Alle"],
              ["eligible", "Förderfähig"],
              ["open", "Zu klären"],
              ["ineligible", "Nicht passend"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="planning-filter"
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {label} <span className="planning-filter__number">{counts[key]}</span>
            </button>
          ))}
        </div>
        <TheaPromptButton
          question={projectQuestion(
            "Erkläre das gespeicherte Ergebnis meines Förderchecks. Welche Programme sind unklar und welche Voraussetzungen muss ich noch klären? Verwende ausschließlich Katalog und Prüfstatus, keine privaten Profilwerte; unterscheide Schätzung und Zusage.",
            projectId,
            scenarioId,
          )}
        >
          Ergebnis mit Thea klären
        </TheaPromptButton>
      </div>
      {run.matches.length === 0 ? (
        <div className="planning-empty">
          <div>
            <h2>Keine passenden Programme im Katalog</h2>
            <p>
              Prüfe Standort, Vorhabenart und Antragsdatum oder ergänze geeignete Katalogpakete.
            </p>
          </div>
          <Link to="/foerderungen" className="btn-secondary">
            Katalog ansehen
          </Link>
        </div>
      ) : results.length === 0 ? (
        <p className="placeholder-note">Keine Treffer mit diesem Status.</p>
      ) : (
        <ul className="planning-list" aria-label="Fördercheck Ergebnisse">
          {results.map((match) => {
            const planned = (financing.data ?? []).some(
              (source) =>
                source.funding_program_version_id === match.program_version_id &&
                source.status !== "rejected",
            );
            const program = byProgramId.get(match.program_id);
            const canAdopt =
              canEdit &&
              !requiresCheck &&
              !planned &&
              !financing.isPending &&
              !financing.isError &&
              catalog.isSuccess &&
              program &&
              !program.is_stale &&
              (match.status === "eligible" || match.status === "potentially_eligible") &&
              ((match.estimated_grant_max_minor ?? 0) > 0 ||
                (match.estimated_loan_max_minor ?? 0) > 0);
            const openCriteria = match.criteria_missing.length + match.criteria_manual.length;
            return (
              <li key={match.id} className="planning-match">
                <input
                  type="checkbox"
                  aria-label={match.program_title + " für Kombinationsprüfung auswählen"}
                  checked={selected.includes(match.id)}
                  onChange={() => toggle(match.id)}
                  disabled={
                    combinations.isPending ||
                    (!selected.includes(match.id) && selected.length >= 10)
                  }
                />
                <button
                  type="button"
                  className="planning-row"
                  onClick={() => {
                    setMatchId(match.id);
                    detail.open();
                  }}
                  aria-current={detail.isOpen && current?.id === match.id ? "true" : undefined}
                >
                  <span className="planning-row__copy planning-match__identity">
                    <strong>{match.program_title}</strong>
                    <span className="planning-row__meta">
                      {match.provider_name}
                      {openCriteria > 0 ? " · " + openCriteria + " offene Voraussetzungen" : ""}
                      {reason(match) ? " · Stand klären" : ""}
                    </span>
                    <span className={"status-badge " + FUNDING_STATUS_BADGE_CLASS[match.status]}>
                      {FUNDING_STATUS_LABELS[match.status]}
                    </span>
                  </span>
                  <span className="planning-row__fact">
                    <span className="planning-row__label">Zuschuss (bis zu)</span>
                    <strong>{amount(match.estimated_grant_max_minor)}</strong>
                  </span>
                  <span className="planning-row__fact planning-row__fact--extra">
                    <span className="planning-row__label">Darlehen (bis zu)</span>
                    <strong>{amount(match.estimated_loan_max_minor)}</strong>
                  </span>
                  <span className="planning-row__arrow" aria-hidden="true">
                    ›
                  </span>
                </button>
                {canAdopt && (
                  <AdoptFundingMatchButton
                    projectId={projectId}
                    scenarioId={scenarioId}
                    match={match}
                    onAdopted={(result) => onAdopted({ title: match.program_title, result })}
                  />
                )}
                {planned && (
                  <span className="planning-match__planned status-badge status-badge--neutral">
                    Eingeplant
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {run.matches.length > 0 && (
        <div className="planning-card__heading">
          <p className="metric-hint">
            {selected.length
              ? selected.length + " ausgewählt"
              : "Programme anhaken, um ihre Kombinierbarkeit zu prüfen."}
          </p>
          <div className="planning-actions">
            {selected.length > 0 && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setSelected([]);
                  combinations.reset();
                }}
                disabled={combinations.isPending}
              >
                Auswahl aufheben
              </button>
            )}
            <button
              type="button"
              className="btn-secondary"
              disabled={selected.length < 2 || combinations.isPending || requiresCheck}
              onClick={() =>
                combinations.mutate({ projectId, scenarioId, input: { match_ids: selected } })
              }
            >
              {combinations.isPending ? "Prüft …" : "Kombinierbarkeit prüfen"}
            </button>
          </div>
        </div>
      )}
      {combinations.isError && (
        <p className="status-error" role="alert">
          Kombinierbarkeit konnte nicht geprüft werden.
        </p>
      )}
      {combinations.data && <CombinationResults result={combinations.data} />}
      <p className="metric-hint">
        Ergebnisse und Beträge beziehen sich auf den gespeicherten Prüfstand, nicht auf eine Zusage.
        Geplante Quellen sind erst nach ausdrücklicher Übernahme Teil der Finanzierung.
      </p>
      {detail.isOpen && current && (
        <FundingMatchDetails
          key={current.id}
          match={current}
          project={project}
          scenario={scenario}
          profile={profile}
          canEdit={canEdit && !requiresCheck}
          onClose={detail.close}
          onProfileSaved={() => {
            detail.close();
            onProfileSaved();
          }}
        />
      )}
    </>
  );
}

function CombinationResults({ result }: { result: CombinationEvaluateResponse }) {
  return (
    <div className="planning-card">
      <h3 className="planning-section-title">Kombinierbarkeit</h3>
      {result.combinations.length === 0 ? (
        <p className="card-body">Keine Kombination auswertbar.</p>
      ) : (
        <ul className="planning-criteria">
          {result.combinations.map((entry) => (
            <li key={entry.match_ids.join(":")}>
              <span
                className={
                  "status-badge status-badge--" +
                  (entry.status === "compatible"
                    ? "positive"
                    : entry.status === "incompatible"
                      ? "error"
                      : "warning")
                }
              >
                {COMBINATION_LABELS[entry.status]}
              </span>
              <span>{entry.program_titles.join(" + ")}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FundingMatchDetails({
  match,
  project,
  scenario,
  profile,
  canEdit,
  onClose,
  onProfileSaved,
}: FundingPanelProps & {
  match: FundingMatch;
  profile: EligibilityProfile | null;
  onClose: () => void;
  onProfileSaved: () => void;
}) {
  const [confirmations, setConfirmations] = useState(profile?.manual_confirmations ?? []);
  const saveProfile = useSaveEligibilityProfile();
  const changed =
    confirmations.length !== (profile?.manual_confirmations.length ?? 0) ||
    confirmations.some((key) => !profile?.manual_confirmations.includes(key));
  const manualCriteria = [
    ...match.criteria_manual,
    ...match.criteria_met.filter((criterion) =>
      profile?.manual_confirmations.includes(criterion.key),
    ),
  ];
  const groups = [
    {
      label: "Erfüllt laut Check",
      tone: "positive",
      items: match.criteria_met.filter(
        (criterion) => !profile?.manual_confirmations.includes(criterion.key),
      ),
    },
    { label: "Nicht erfüllt", tone: "warning", items: match.criteria_violated },
    { label: "Angaben fehlen", tone: "warning", items: match.criteria_missing },
  ];
  return (
    <DetailPanel
      title={match.program_title}
      subtitle={match.provider_name}
      className="project-work-panel"
      size="wide"
      onClose={onClose}
    >
      <div className="planning-detail">
        <div className="planning-actions">
          <span className={"status-badge " + FUNDING_STATUS_BADGE_CLASS[match.status]}>
            {FUNDING_STATUS_LABELS[match.status]}
          </span>
          <TheaPromptButton
            question={projectQuestion(
              "Erkläre den gespeicherten Prüfstatus des Förderprogramms (ID " +
                match.program_id +
                "). Welche Schritte sind sinnvoll, welche Kriterien oder Quellen sind noch zu prüfen? Keine Zusage und keine privaten Profilwerte.",
              project.id,
              scenario.id,
            )}
            onBeforeOpen={onClose}
          >
            Mit Thea klären
          </TheaPromptButton>
        </div>
        {reason(match) && (
          <div className="planning-note planning-note--warning">
            <p>{reason(match)}</p>
          </div>
        )}
        <div className="planning-card">
          <h3>Geschätzter Rahmen</h3>
          <dl className="planning-facts">
            <div>
              <dt>Zuschuss bis zu</dt>
              <dd>{amount(match.estimated_grant_max_minor)}</dd>
            </div>
            <div>
              <dt>Darlehen bis zu</dt>
              <dd>{amount(match.estimated_loan_max_minor)}</dd>
            </div>
          </dl>
          <p className="metric-hint">
            Keine Förderzusage. Prüfe die aktuelle Quelle vor der Planung.
          </p>
        </div>
        {groups
          .filter((group) => group.items.length > 0)
          .map((group) => (
            <div key={group.label} className="planning-card">
              <h3>
                {group.label} ({group.items.length})
              </h3>
              <ul className="planning-criteria">
                {group.items.map((criterion, index) => (
                  <li key={criterion.key + ":" + index}>
                    <span aria-hidden="true" className={"planning-value--" + group.tone}>
                      {group.tone === "positive" ? "✓" : "!"}
                    </span>
                    <span>{criterion.label}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        {manualCriteria.length > 0 && (
          <div className="planning-card">
            <h3>Selbst zu prüfen ({manualCriteria.length})</h3>
            <p className="card-body">
              Bestätige nur nachgewiesene Voraussetzungen. Das ist keine Zusage.
            </p>
            <ul className="planning-criteria">
              {manualCriteria.map((criterion) => (
                <li key={criterion.key}>
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmations.includes(criterion.key)}
                      disabled={!canEdit || saveProfile.isPending}
                      onChange={() =>
                        setConfirmations((previous) =>
                          previous.includes(criterion.key)
                            ? previous.filter((key) => key !== criterion.key)
                            : [...previous, criterion.key],
                        )
                      }
                    />
                    <span>{criterion.label}</span>
                  </label>
                </li>
              ))}
            </ul>
            {canEdit && (
              <button
                type="button"
                className="btn-primary"
                disabled={!changed || saveProfile.isPending}
                onClick={() =>
                  saveProfile.mutate(
                    {
                      projectId: project.id,
                      input: { facts: profile?.facts ?? {}, manual_confirmations: confirmations },
                    },
                    { onSuccess: onProfileSaved },
                  )
                }
              >
                {saveProfile.isPending ? "Speichert …" : "Bestätigungen speichern & neu prüfen"}
              </button>
            )}
            {saveProfile.isError && (
              <p className="status-error" role="alert">
                Bestätigungen konnten nicht gespeichert werden.
              </p>
            )}
          </div>
        )}
        <div className="planning-actions">
          <Link to={fundingProgramHref(match.program_id)} className="btn-secondary">
            Katalog &amp; Quelle öffnen
          </Link>
          <Link to={projectHref(project.id, "finanzierung", scenario.id)} className="btn-secondary">
            Zur Finanzierung
          </Link>
        </div>
      </div>
    </DetailPanel>
  );
}

function AdoptFundingMatchButton({
  projectId,
  scenarioId,
  match,
  onAdopted,
}: {
  projectId: string;
  scenarioId: string;
  match: FundingMatch;
  onAdopted: (result: AdoptMatchResponse) => void;
}) {
  const adoption = useProjectWorkPanel();
  const programQuery = useFundingProgram(adoption.isOpen ? match.program_id : null);
  const adopt = useAdoptFundingMatch();
  const [variantId, setVariantId] = useState("");
  const [rateOptionId, setRateOptionId] = useState("");
  const [termMonths, setTermMonths] = useState("");
  const [graceMonths, setGraceMonths] = useState("");
  const [followUpPercent, setFollowUpPercent] = useState("4,5");
  const [requestId] = useState(() => crypto.randomUUID());

  const terms = (programQuery.data?.current_version?.loan_terms_json ?? {}) as Record<
    string,
    unknown
  >;
  const variants = loanTermVariants(terms);
  const rateOptions = loanRateOptions(terms);
  const rateAsOf = typeof terms.rate_as_of === "string" ? terms.rate_as_of : null;
  const selected = variants.find((variant) => variant.id === variantId) ?? null;
  const selectedRateOption = rateOptions.find((option) => option.id === rateOptionId) ?? null;
  const needsFollowUp = Boolean(
    selectedRateOption || (selected && Number(termMonths) > selected.fixedRateMonths),
  );
  const isCurrent =
    programQuery.data?.is_active &&
    !programQuery.data.is_stale &&
    programQuery.data.current_version?.id === match.program_version_id;
  const isReady =
    Boolean(isCurrent) &&
    ((variants.length === 0 && rateOptions.length === 0) ||
      Boolean(selected && termMonths && graceMonths && (!needsFollowUp || followUpPercent)) ||
      Boolean(selectedRateOption && followUpPercent));

  const chooseVariant = (id: string) => {
    const variant = variants.find((item) => item.id === id);
    setVariantId(id);
    setTermMonths("");
    setGraceMonths(variant?.repaymentType === "bullet" ? "0" : "");
  };

  const submit = () => {
    if (!isReady) return;
    adopt.mutate(
      {
        projectId,
        matchId: match.id,
        input: {
          scenario_id: scenarioId,
          request_id: requestId,
          ...(selected
            ? {
                loan_term_variant_id: selected.id,
                term_months: Number(termMonths),
                repayment_free_months: Number(graceMonths),
                follow_up_rate_bps_annual: needsFollowUp
                  ? Math.round(Number(followUpPercent.replace(",", ".")) * 100)
                  : undefined,
              }
            : selectedRateOption
              ? {
                  loan_rate_option_id: selectedRateOption.id,
                  follow_up_rate_bps_annual: Math.round(
                    Number(followUpPercent.replace(",", ".")) * 100,
                  ),
                }
              : {}),
        },
      },
      {
        onSuccess: (result) => {
          adoption.close();
          onAdopted(result);
        },
      },
    );
  };

  return (
    <>
      <button type="button" className="btn-secondary" onClick={adoption.open}>
        Planen
      </button>
      {adoption.isOpen && (
        <DetailPanel
          title={`Förderung übernehmen: ${match.program_title}`}
          subtitle="Als geplante Quelle – keine Förderzusage"
          size="wide"
          className="project-work-panel"
          onClose={adoption.close}
        >
          {programQuery.isLoading && <p className="placeholder-note">Lade Konditionsvarianten…</p>}
          {programQuery.isError && (
            <p className="status-error" role="alert">
              Programmkonditionen konnten nicht geladen werden.
            </p>
          )}
          {!programQuery.isLoading && !programQuery.isError && !isCurrent && (
            <div className="planning-note planning-note--warning">
              <p>
                Konditionen sind nicht mehr aktuell oder die Programmversion stimmt nicht überein.
                Prüfe die Quelle und starte einen neuen Fördercheck.
              </p>
              <Link to={fundingProgramHref(match.program_id)} className="btn-secondary">
                Programm prüfen
              </Link>
            </div>
          )}
          {!programQuery.isLoading && !programQuery.isError && isCurrent && (
            <div className="funding-editor">
              <div className="planning-note">
                <div className="planning-note__copy">
                  <strong>Geplante Finanzierung</strong>
                  <span>
                    {match.status === "potentially_eligible"
                      ? "Voraussetzungen sind noch offen. "
                      : ""}
                    Du übernimmst die geschätzten Beträge des Prüfstands (Zuschuss:{" "}
                    {amount(match.estimated_grant_max_minor)}, Darlehen:{" "}
                    {amount(match.estimated_loan_max_minor)}). Das ist keine Zusage.
                  </span>
                </div>
              </div>
              {variants.length > 0 && (
                <fieldset className="funding-variant-section">
                  <legend>Konditionsvariante auswählen</legend>
                  <div className="funding-variant-list" role="radiogroup">
                    {variants.map((variant) => (
                      <label
                        className={`funding-variant-option${variant.id === variantId ? " funding-variant-option--selected" : ""}`}
                        key={variant.id}
                      >
                        <input
                          type="radio"
                          name={`match-variant-${match.id}`}
                          checked={variant.id === variantId}
                          onChange={() => chooseVariant(variant.id)}
                        />
                        <span className="funding-variant-copy">
                          <strong>{variant.label}</strong>
                          <span>
                            {variant.repaymentType === "bullet"
                              ? `${variant.fixedRateMonths / 12} Jahre Zinsbindung · Nur Zinsen, Gesamttilgung am Ende`
                              : `${variant.fixedRateMonths / 12} Jahre Zinsbindung · ${variant.minRepaymentFreeMonths / 12}-${variant.maxRepaymentFreeMonths / 12} tilgungsfreie Jahre`}
                          </span>
                        </span>
                        <span className="funding-variant-rate">
                          <strong>
                            {(variant.nominalRateBpsAnnual / 100).toLocaleString("de-DE", {
                              minimumFractionDigits: 2,
                            })}{" "}
                            %
                          </strong>
                          <span>
                            Sollzins ·{" "}
                            {(variant.effectiveRateBpsAnnual / 100).toLocaleString("de-DE", {
                              minimumFractionDigits: 2,
                            })}{" "}
                            % effektiv
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                  {rateAsOf && (
                    <p className="funding-variant-asof">
                      Veröffentlichter Konditionsstand:{" "}
                      {new Date(rateAsOf).toLocaleDateString("de-DE")}
                    </p>
                  )}
                </fieldset>
              )}
              {rateOptions.length > 0 && (
                <fieldset className="funding-variant-section">
                  <legend>Zinsbindung auswählen</legend>
                  <p className="metric-hint">
                    Die Kondition wird automatisch übernommen; eine Gesamtlaufzeit ist nicht
                    vorgegeben.
                  </p>
                  <div className="funding-variant-list" role="radiogroup">
                    {rateOptions.map((option) => (
                      <label
                        className={`funding-variant-option${option.id === rateOptionId ? " funding-variant-option--selected" : ""}`}
                        key={option.id}
                      >
                        <input
                          type="radio"
                          name={`match-rate-option-${match.id}`}
                          checked={option.id === rateOptionId}
                          onChange={() => setRateOptionId(option.id)}
                        />
                        <span className="funding-variant-copy">
                          <strong>{option.label}</strong>
                          <span>{option.fixedRateMonths / 12} Jahre festgeschrieben</span>
                        </span>
                        <span className="funding-variant-rate">
                          <strong>
                            {(option.nominalRateBpsAnnual / 100).toLocaleString("de-DE", {
                              minimumFractionDigits: 2,
                            })}{" "}
                            %
                          </strong>
                          <span>
                            nominal ·{" "}
                            {(option.effectiveRateBpsAnnual / 100).toLocaleString("de-DE", {
                              minimumFractionDigits: 2,
                            })}{" "}
                            % effektiv
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                  {rateAsOf && (
                    <p className="funding-variant-asof">
                      Veröffentlichter Konditionsstand:{" "}
                      {new Date(rateAsOf).toLocaleDateString("de-DE")}
                    </p>
                  )}
                </fieldset>
              )}
              {selected && (
                <div className="funding-variant-selection">
                  <label className="form-field">
                    <span className="form-label">Gesamtlaufzeit</span>
                    <select
                      className="form-input"
                      value={termMonths}
                      onChange={(event) => setTermMonths(event.target.value)}
                    >
                      <option value="">Bitte auswählen</option>
                      {Array.from(
                        {
                          length: (selected.maxTermMonths - selected.minTermMonths) / 12 + 1,
                        },
                        (_, index) => selected.minTermMonths + index * 12,
                      ).map((months) => (
                        <option key={months} value={months}>
                          {months / 12} Jahre
                        </option>
                      ))}
                    </select>
                  </label>
                  {selected.repaymentType === "annuity" && (
                    <label className="form-field">
                      <span className="form-label">Tilgungsfreie Anlaufzeit</span>
                      <select
                        className="form-input"
                        value={graceMonths}
                        onChange={(event) => setGraceMonths(event.target.value)}
                      >
                        <option value="">Bitte auswählen</option>
                        {Array.from(
                          {
                            length:
                              (selected.maxRepaymentFreeMonths - selected.minRepaymentFreeMonths) /
                                12 +
                              1,
                          },
                          (_, index) => selected.minRepaymentFreeMonths + index * 12,
                        ).map((months) => (
                          <option key={months} value={months}>
                            {months / 12} Jahre
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              )}
              {needsFollowUp && (
                <label className="form-field">
                  <span className="form-label">Anschlusszins (%) – Planungsannahme</span>
                  <input
                    className="form-input form-input--mono"
                    value={followUpPercent}
                    onChange={(event) => setFollowUpPercent(event.target.value)}
                  />
                  <span className="metric-hint">
                    Keine Förderbank-Zusage; nur für die Planung nach der Zinsbindung.
                  </span>
                </label>
              )}
              {adopt.isError && (
                <p className="status-error">Förderung konnte nicht übernommen werden.</p>
              )}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={adoption.close}>
                  Abbrechen
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!isReady || adopt.isPending}
                  onClick={submit}
                >
                  Als Finanzierung übernehmen
                </button>
              </div>
            </div>
          )}
        </DetailPanel>
      )}
    </>
  );
}
