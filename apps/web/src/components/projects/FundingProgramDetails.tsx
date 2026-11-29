import { useState } from "react";
import { Link } from "react-router-dom";
import {
  useDeactivateFundingProgram,
  useFundingProgram,
  useFundingProgramVersion,
  useFundingProgramVersions,
} from "../../hooks/useFunding";
import { useFormatDate } from "../../hooks/useProfile";
import {
  APPLICANT_TYPE_OPTIONS,
  BENEFIT_TYPE_LABELS,
  FUNDING_SCOPE_LABELS,
  NORMALIZATION_STATUS_LABELS,
} from "../../lib/funding";
import { describeBenefit, describeLoanTerms, type CatalogFact } from "../../lib/fundingTerms";
import { PROJECT_TYPE_OPTIONS } from "../../lib/planningPresentation";
import { regionLabel } from "../../lib/regions";
import { DetailPanel } from "../DetailPanel";
import { EntityDocuments } from "../documents/EntityDocuments";
import { TheaPromptButton } from "../thea/TheaPromptButton";

function safeFundingSource(value: string | null | undefined): string | undefined {
  try {
    if (!value) return undefined;
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function Facts({ facts }: { facts: CatalogFact[] }) {
  return (
    <dl className="planning-facts">
      {facts.map((fact, index) => (
        <div key={`${fact.label}-${index}`}>
          <dt>
            {fact.label}
            {fact.hint && (
              <small className="metric-hint" style={{ display: "block" }}>
                {fact.hint}
              </small>
            )}
          </dt>
          <dd>{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Nur den gespeicherten Regeltext anzeigen, die Logik weiterhin im Server auswerten. */
function RuleDescription({ node, depth = 0 }: { node: unknown; depth?: number }) {
  if (!node || typeof node !== "object" || Array.isArray(node) || depth > 8)
    return <span>Voraussetzung an der Quelle prüfen.</span>;
  const rule = node as Record<string, unknown>;
  for (const [key, title] of [
    ["all", "Alle Bedingungen"],
    ["any", "Mindestens eine Alternative"],
  ] as const) {
    const children = rule[key];
    if (Array.isArray(children))
      return children.length ? (
        <div className="planning-rule-group">
          <strong>{title}</strong>
          <ul>
            {children.map((child, index) => (
              <li key={index}>
                <RuleDescription node={child} depth={depth + 1} />
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <span>Keine Einzelbedingungen gespeichert.</span>
      );
  }
  if (rule.not)
    return (
      <div className="planning-rule-group">
        <strong>Darf nicht zutreffen</strong>
        <RuleDescription node={rule.not} depth={depth + 1} />
      </div>
    );
  for (const key of [
    "present",
    "compare",
    "date_compare",
    "linear_threshold",
    "tier_lookup",
    "manual_check",
  ]) {
    const item = rule[key];
    if (item && typeof item === "object") {
      const label = (item as Record<string, unknown>).label;
      if (typeof label === "string" && label.trim()) return <span>{label}</span>;
    }
  }
  return <span>Keine lesbare Beschreibung hinterlegt – Quelle prüfen.</span>;
}

export function FundingProgramDetails({
  programId,
  versionId,
  onSelectVersion,
  canEdit,
  onEdit,
  onClose,
}: {
  programId: string;
  versionId: string | null;
  onSelectVersion: (id: string | null) => void;
  canEdit: boolean;
  onEdit: () => void;
  onClose: () => void;
}) {
  const query = useFundingProgram(programId);
  const versionsQuery = useFundingProgramVersions(programId);
  const versionQuery = useFundingProgramVersion(programId, versionId);
  const deactivate = useDeactivateFundingProgram();
  const [confirmDeactivate, setConfirmDeactivate] = useState(false);
  const { formatDate } = useFormatDate();
  const program = query.data;
  // Ein verlinkter alter Stand darf niemals stillschweigend auf den aktuellen
  // Stand fallen. Alle Informationen und Dokumente beziehen sich auf genau ihn.
  const version = versionId ? versionQuery.data : program?.current_version;
  const versions = Array.isArray(versionsQuery.data) ? versionsQuery.data : [];
  const storedVersionLabel = versions.find((item) => item.id === version?.id)?.source_version;
  const versionLabel = storedVersionLabel || version?.source_version || program?.source_version;
  const readStoredVersion = Boolean(versionId);
  const source =
    safeFundingSource(version?.source_url) ??
    (!versionId ? safeFundingSource(program?.source_url) : undefined) ??
    safeFundingSource(program?.official_url);
  const benefitType = version?.benefit_type ?? (!versionId ? program?.benefit_type : null);
  const normalizationStatus =
    version?.normalization_status ?? (!versionId ? program?.normalization_status : null);
  const retrievedAt = version?.retrieved_at ?? (!versionId ? program?.retrieved_at : null);
  const reviewDueAt = version?.review_due_at ?? (!versionId ? program?.review_due_at : null);
  const benefit = describeBenefit(version?.benefit_json as Record<string, unknown> | undefined);
  const loan = describeLoanTerms(version?.loan_terms_json as Record<string, unknown> | undefined);
  const manual = (version?.manual_checks_json ?? []).filter(
    (item): item is string => typeof item === "string",
  );

  return (
    <DetailPanel
      title={program?.title ?? "Förderprogramm"}
      subtitle={program?.provider_name}
      size="wide"
      className="project-work-panel"
      onClose={onClose}
    >
      {query.isLoading && (
        <p className="placeholder-note" role="status">
          Lade Programmdetails …
        </p>
      )}
      {query.isError && (
        <p className="status-error" role="alert">
          Programm nicht verfügbar oder konnte nicht geladen werden.
        </p>
      )}
      {program && (
        <div className="planning-detail">
          <div className="planning-card">
            <label className="documents-field-input">
              <span>Konditionsstand</span>
              <select
                className="form-input"
                value={versionId ?? ""}
                onChange={(event) => onSelectVersion(event.target.value || null)}
                aria-label="Konditionsstand"
              >
                <option value="">Aktueller Katalogstand</option>
                {versions.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.source_version} · {formatDate(item.retrieved_at)}
                    {item.id === program.current_version_id ? " (zuletzt gespeichert)" : ""}
                  </option>
                ))}
                {versionId && !versions.some((item) => item.id === versionId) && (
                  <option value={versionId}>Verlinkter Stand</option>
                )}
              </select>
            </label>
            {versionsQuery.isError && (
              <p className="metric-hint">Weitere gespeicherte Stände sind gerade nicht abrufbar.</p>
            )}
            {readStoredVersion && (
              <p className="metric-hint">Gespeicherter, unveränderter Stand.</p>
            )}
          </div>
          {readStoredVersion && versionQuery.isLoading && (
            <p className="placeholder-note" role="status">
              Lade gespeicherten Stand …
            </p>
          )}
          {readStoredVersion && versionQuery.isError && (
            <p className="status-error" role="alert">
              Der verlinkte Konditionsstand ist nicht verfügbar. Es wurde keine andere Version
              geöffnet.
            </p>
          )}
          {(!readStoredVersion || version) && (
            <>
              <div className="planning-actions">
                {benefitType && (
                  <span className="status-badge status-badge--neutral">
                    {BENEFIT_TYPE_LABELS[benefitType]}
                  </span>
                )}
                <span
                  className={`status-badge status-badge--${!readStoredVersion && program.is_stale ? "warning" : "neutral"}`}
                >
                  {!program.is_active
                    ? "Deaktiviert"
                    : readStoredVersion
                      ? "Gespeicherte Version"
                      : program.is_stale
                        ? "Veraltet"
                        : !program.current_version_id
                          ? "Kein Konditionsstand"
                          : "Stand nicht überfällig"}
                </span>
                <span className="status-badge status-badge--neutral">
                  {program.is_own ? "Eigener Eintrag" : "Mitgeliefert"}
                </span>
              </div>
              {!readStoredVersion && program.is_stale && (
                <div className="planning-note planning-note--warning">
                  <div className="planning-note__copy">
                    <strong>Konditionsstand überprüfen</strong>
                    <span>
                      Der gespeicherte Prüfzeitpunkt ist überschritten. Beim Fördercheck ist der
                      Stand deshalb unklar, nicht automatisch ungültig.
                    </span>
                  </div>
                </div>
              )}
              <div className="planning-actions">
                {source && (
                  <a className="btn-secondary" href={source} target="_blank" rel="noreferrer">
                    Offizielle Quelle ↗
                  </a>
                )}
                {canEdit && !readStoredVersion && program.is_active && version && (
                  <button type="button" className="btn-primary" onClick={onEdit}>
                    Konditionen bearbeiten
                  </button>
                )}
                <TheaPromptButton
                  question={
                    version
                      ? `Erkläre den Dokumentenstand des Förderprogramms (ID ${program.id}, konkrete Förderprogramm-Version ${version.id}, Stand ${versionLabel ?? "unbekannt"}). Berücksichtige die im DMS genau mit entity_type funding_program_version und entity_id ${version.id} verknüpften Unterlagen. Welche Voraussetzungen und Leistungen sind dokumentiert, welche Fragen muss ich an der offiziellen Quelle prüfen? Verwechsle keine älteren Stände mit aktuellen Konditionen.`
                      : `Erkläre das im Förderkatalog gespeicherte Programm (ID ${program.id}). Beachte den Datenstand und erfinde keine aktuellen Konditionen.`
                  }
                  onBeforeOpen={onClose}
                >
                  Mit Thea verstehen
                </TheaPromptButton>
                {canEdit && (
                  <Link
                    className="btn-secondary"
                    to={`/dokumente?${new URLSearchParams({
                      new_collection: "1",
                      collection_name: program.title.slice(0, 100),
                    }).toString()}`}
                  >
                    Wissensakte anlegen
                  </Link>
                )}
              </div>
              <div className="planning-card">
                <h3>Förderleistung laut Katalog</h3>
                {benefit.length ? (
                  <Facts facts={benefit} />
                ) : (
                  <p className="card-body">Kein berechenbarer Förderbetrag hinterlegt.</p>
                )}
                {loan.length > 0 && (
                  <>
                    <h3>Darlehenskonditionen</h3>
                    <Facts facts={loan} />
                  </>
                )}
                <p className="metric-hint">Gespeicherte Konditionen, keine Förderzusage.</p>
              </div>
              <div className="planning-card">
                <h3>Geltungsbereich und Voraussetzungen</h3>
                <dl className="planning-facts">
                  <div>
                    <dt>Region</dt>
                    <dd>
                      {program.region_codes.length
                        ? program.region_codes.map(regionLabel).join(", ")
                        : FUNDING_SCOPE_LABELS[program.scope]}
                    </dd>
                  </div>
                  <div>
                    <dt>Vorhabenarten</dt>
                    <dd>
                      {version?.project_types
                        .map(
                          (type) =>
                            PROJECT_TYPE_OPTIONS.find((option) => option.value === type)?.label ??
                            type,
                        )
                        .join(", ") || "Nicht eingeschränkt / angegeben"}
                    </dd>
                  </div>
                  <div>
                    <dt>Antragsteller</dt>
                    <dd>
                      {version?.applicant_types
                        ?.map(
                          (type) =>
                            APPLICANT_TYPE_OPTIONS.find((option) => option.value === type)?.label ??
                            type,
                        )
                        .join(", ") || "Nicht angegeben"}
                    </dd>
                  </div>
                  <div>
                    <dt>Regelstand</dt>
                    <dd>
                      {normalizationStatus
                        ? NORMALIZATION_STATUS_LABELS[normalizationStatus]
                        : "Nicht angegeben"}
                    </dd>
                  </div>
                </dl>
                {version?.criteria_json && Object.keys(version.criteria_json).length > 0 && (
                  <details className="planning-rule-details">
                    <summary>Hinterlegte Voraussetzungen ansehen</summary>
                    <RuleDescription node={version.criteria_json} />
                    <p className="metric-hint">
                      Die persönliche Bewertung erfolgt im Fördercheck. Das Regelwerk kann
                      unvollständig sein.
                    </p>
                  </details>
                )}
                {manual.length > 0 && (
                  <>
                    <h3>Manuell zu klären</h3>
                    <ul className="planning-criteria">
                      {manual.map((item, index) => (
                        <li key={index}>
                          <span aria-hidden="true">•</span>
                          {item}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
              <div className="planning-card">
                <h3>Stand der Daten</h3>
                <dl className="planning-facts">
                  <div>
                    <dt>Version</dt>
                    <dd>
                      {version?.source_version ||
                        (!versionId ? program.source_version : null) ||
                        "-"}
                    </dd>
                  </div>
                  <div>
                    <dt>Abgerufen am</dt>
                    <dd>{retrievedAt ? formatDate(retrievedAt) : "-"}</dd>
                  </div>
                  <div>
                    <dt>Erneut prüfen bis</dt>
                    <dd>{reviewDueAt ? formatDate(reviewDueAt) : "-"}</dd>
                  </div>
                  {version?.valid_from && (
                    <div>
                      <dt>Gültig ab (laut Katalog)</dt>
                      <dd>{formatDate(version.valid_from)}</dd>
                    </div>
                  )}
                  {version?.valid_to && (
                    <div>
                      <dt>Gültig bis (laut Katalog)</dt>
                      <dd>{formatDate(version.valid_to)}</dd>
                    </div>
                  )}
                </dl>
              </div>
              {version && (
                <div className="planning-card">
                  <p className="metric-hint">
                    Unterlagen gelten für den gespeicherten Stand {versionLabel || "–"}. Neuere
                    Versionen übernehmen sie nicht automatisch.
                  </p>
                  <EntityDocuments
                    key={version.id}
                    entityType="funding_program_version"
                    entityId={version.id}
                    entityLabel={`${program.title} · ${versionLabel ?? "Konditionsstand"}`}
                  />
                </div>
              )}
              {canEdit && !readStoredVersion && program.is_own && program.is_active && (
                <div className="planning-card">
                  {!confirmDeactivate ? (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setConfirmDeactivate(true)}
                    >
                      Programm deaktivieren …
                    </button>
                  ) : (
                    <>
                      <p className="card-body">
                        Das Programm wird nicht mehr im Fördercheck berücksichtigt. Bereits
                        angelegte Finanzierungsquellen bleiben unverändert.
                      </p>
                      <div className="planning-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => setConfirmDeactivate(false)}
                        >
                          Abbrechen
                        </button>
                        <button
                          type="button"
                          className="btn-danger"
                          disabled={deactivate.isPending}
                          onClick={() => deactivate.mutate(program.id, { onSuccess: onClose })}
                        >
                          Deaktivieren
                        </button>
                      </div>
                    </>
                  )}
                  {deactivate.isError && (
                    <p className="status-error" role="alert">
                      Programm konnte nicht deaktiviert werden.
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </DetailPanel>
  );
}
