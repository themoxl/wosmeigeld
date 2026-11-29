import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { Chart } from "../components/charts/Chart";
import { forecastCompareOption } from "../components/charts/buildOptions";
import { ChangeEditor } from "../components/forecast/ChangeEditor";
import { ForecastPreview } from "../components/forecast/ForecastPreview";
import { ForecastSetup } from "../components/forecast/ForecastSetup";
import { coveragePercent } from "../components/forecast/coverage";
import {
  changesToDrafts,
  nextMonthValue,
  validateDraft,
  type ChangeDraft,
} from "../components/forecast/changeDrafts";
import {
  parsePreviewScale,
  type PreviewScale as Scale,
} from "../components/forecast/previewPresentation";
import { ScenarioBar } from "../components/forecast/ScenarioBar";
import { ScenarioComparison } from "../components/forecast/ScenarioComparison";
import { MAX_COMPARED_SCENARIOS, useScenario } from "../hooks/useScenarios";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { useFormatDate } from "../hooks/useProfile";
import {
  useForecast,
  useForecastSettings,
  useForecastSimulation,
  useUpdateForecastSettings,
} from "../hooks/useForecast";
import { ApiError, listAccounts, listContracts, updateAccount } from "../lib/api";
import { formatMinorUnitsAsEuro } from "../lib/money";
import { monthNameShort } from "../lib/dates";
import type { Account, Contract, ForecastResponse, ForecastSimulationResponse } from "../lib/types";
import "./forecast.css";

// Entscheidungshilfe, kein Dashboard: was passiert, warum, wie viel fehlt, was
// loest es. Deshalb kaum Fliesstext - Zahlen, Kette und Tabellen sagen es
// genauer als ein Satz darueber.

/**
 * Ruhepause, bevor getippter Text gerechnet wird. Jeder Lauf kostet den
 * Server eine volle Vorschau je Zeile - ein Aufruf pro Tastendruck ist auf
 * einer NAS spuerbar.
 */
const SIM_DEBOUNCE_MS = 350;

const WARNING_LABELS: Record<string, string> = {
  below_zero: "Konto rutscht ins Minus",
  below_buffer: "Unter Sicherheitspuffer",
  stale_account_data: "Kontodaten veraltet",
  no_income_sources: "Keine Einnahmequelle gepflegt",
  income_below_booked: "Gepflegte Einnahmen unter dem gebuchten Schnitt",
  variable_from_history: "Variable Ausgaben aus der Historie",
  no_variable_basis: "Keine Grundlage für variable Ausgaben",
  horizon_beyond_contracts: "Horizont reicht über Vertragsenden hinaus",
  simulation_tax_class_hint: "Zweites Gehalt ändert die Steuerklasse",
};

const QUALITY_LABELS = { good: "gut", limited: "eingeschränkt", insufficient: "unzureichend" };

const eur = formatMinorUnitsAsEuro;
const signedEur = (minor: number) => (minor > 0 ? "+" : "") + eur(minor);
const percent = (value: number) => `${value.toFixed(1).replace(".", ",")} %`;
const months1 = (value: number) => `${value.toFixed(1).replace(".", ",")} Mon.`;

function isoToDate(value: string): Date {
  return new Date(`${value}T12:00:00`);
}

function shortDay(value: string): string {
  const date = isoToDate(value);
  return `${String(date.getDate()).padStart(2, "0")}.${String(date.getMonth() + 1).padStart(2, "0")}.`;
}

export function ForecastPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { formatDate } = useFormatDate();
  const { accessToken } = useAuth();
  const { selectedHouseholdId } = useHousehold();

  const tab = searchParams.get("tab") === "simulation" ? "simulation" : "vorschau";
  const scale = parsePreviewScale(searchParams.get("zeitraum"));
  const [includeSavings, setIncludeSavings] = useState(false);
  const [simScale, setSimScale] = useState<Scale>("365");
  const [simMode, setSimMode] = useState<"balance" | "diff">("balance");
  const [drafts, setDrafts] = useState<ChangeDraft[]>([]);
  const [setupSkipped, setSetupSkipped] = useState(false);
  const [activeScenarioId, setActiveScenarioId] = useState<string | null>(null);
  const [comparedIds, setComparedIds] = useState<string[]>([]);
  const [loadedScenarioId, setLoadedScenarioId] = useState<string | null>(null);
  // Das zuletzt vollstaendig gerechnete Ergebnis. react-query wirft `data`
  // schon beim Start des naechsten Laufs weg - ohne diese Kopie klappt die
  // halbe Seite bei jedem Tastendruck weg und wieder auf.
  const [lastResult, setLastResult] = useState<ForecastSimulationResponse | null>(null);
  const [lastSignature, setLastSignature] = useState<string | null>(null);
  const debounceRef = useRef<number | null>(null);
  const runRef = useRef(0);
  const simulatedScenarioRef = useRef<string | null>(null);

  const isDaily = !scale.startsWith("m");
  const settingsQuery = useForecastSettings();
  const minimumDailyMonths = scale === "365" ? 12 : scale === "90" ? 4 : 2;
  const horizonMonths =
    scale === "m24"
      ? 24
      : scale === "m12"
        ? 12
        : tab === "vorschau" &&
            settingsQuery.data &&
            settingsQuery.data.horizon_months < minimumDailyMonths
          ? minimumDailyMonths
          : undefined;

  const forecastQuery = useForecast(null, {
    horizonMonths,
    // Auch in der Monatsansicht bleiben Zahlungstage und Tagesdetails für
    // das erste Jahr nutzbar. Die langfristigen Monatswerte kommen aus der API.
    granularity: tab === "vorschau" || isDaily ? "day" : "month",
    includeSavings,
  });
  const simulation = useForecastSimulation();
  const saveSettings = useUpdateForecastSettings();

  const enabled = Boolean(accessToken && selectedHouseholdId);
  const accountsQuery = useQuery<Account[]>({
    queryKey: ["accounts", selectedHouseholdId],
    queryFn: () => listAccounts(accessToken as string, selectedHouseholdId as string),
    enabled,
  });
  const contractsQuery = useQuery<Contract[]>({
    queryKey: ["contracts", selectedHouseholdId, "forecast"],
    queryFn: () => listContracts(accessToken as string, selectedHouseholdId as string, {}),
    enabled,
  });

  const scenarioQuery = useScenario(activeScenarioId);

  // Ein geladenes Szenario ersetzt den Entwurf genau einmal - danach ist es
  // wieder ein normaler Entwurf, den der Nutzer weiterbearbeitet.
  if (
    scenarioQuery.data &&
    scenarioQuery.data.id === activeScenarioId &&
    loadedScenarioId !== activeScenarioId
  ) {
    setLoadedScenarioId(activeScenarioId);
    setDrafts(changesToDrafts(scenarioQuery.data.changes ?? []));
  }

  const forecast = forecastQuery.data;
  const settings = settingsQuery.data;
  const startMonth = nextMonthValue(new Date());

  // Nie eingerichtet: `updated_at` bleibt null, bis zum ersten PUT.
  const needsSetup = Boolean(settings && !settings.updated_at) && !setupSkipped;

  const setParam = (name: string, value: string) => {
    const next = new URLSearchParams(searchParams);
    next.set(name, value);
    setSearchParams(next, { replace: true });
  };

  const runSimulation = (
    list: ChangeDraft[],
    options?: { sofort?: boolean; includeSavings?: boolean },
  ) => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }

    const usable = list.filter((d) => d.enabled && validateDraft(d) === null);
    if (usable.length === 0) {
      // Nichts Rechenbares: auch das letzte Ergebnis muss weg, sonst stehen
      // Zahlen zu Zeilen da, die es nicht mehr gibt.
      runRef.current += 1;
      simulation.reset();
      setLastResult(null);
      setLastSignature(null);
      return;
    }

    const payload = {
      changes: usable.map((d) => d.change),
      include_savings: options?.includeSavings ?? includeSavings,
    };
    const signature = JSON.stringify(payload);
    // Aenderungen, die die Nutzlast nicht betreffen (Bezeichnung tippen,
    // Zeile umsortieren), brauchen keinen zweiten Lauf.
    if (signature === lastSignature && !simulation.isError) return;

    const start = () => {
      debounceRef.current = null;
      runRef.current += 1;
      const run = runRef.current;
      simulation.mutate(payload, {
        onSuccess: (data) => {
          // Eine spaet eintreffende Antwort darf ein neueres Ergebnis nicht
          // ueberschreiben.
          if (run !== runRef.current) return;
          setLastResult(data);
          setLastSignature(signature);
        },
      });
    };

    if (options?.sofort) start();
    else debounceRef.current = window.setTimeout(start, SIM_DEBOUNCE_MS);
  };

  // Der Aufruf liegt bewusst NEBEN setDrafts, nicht in dessen Updater: ein
  // State-Updater muss frei von Seiteneffekten sein, sonst schickt React im
  // StrictMode jede Aenderung zweimal an den Server.
  const changeDrafts = (next: ChangeDraft[], options?: { sofort?: boolean }) => {
    setDrafts(next);
    runSimulation(next, options);
  };

  // Ein geladenes Szenario muss gerechnet werden, ohne dass der Nutzer erst
  // etwas antippt - sonst stand "Keine Änderung aktiv." ueber acht sichtbaren
  // Zeilen. Der Lauf gehoert in einen Effekt, weil die Zeilen erst nach dem
  // Uebernehmen des Szenarios im Zustand stehen.
  useEffect(() => {
    if (loadedScenarioId === null) return;
    if (simulatedScenarioRef.current === loadedScenarioId) return;
    simulatedScenarioRef.current = loadedScenarioId;
    runSimulation(drafts, { sofort: true });
  });

  useEffect(
    () => () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    },
    [],
  );

  // Ein festgehaltenes Ergebnis passt nicht mehr zu den Zeilen, sobald sich
  // die Nutzlast geaendert hat. Es bleibt sichtbar, aber abgeblendet - besser
  // als ein leerer Bildschirm, solange klar ist, dass es der alte Stand ist.
  const currentSignature = JSON.stringify({
    changes: drafts.filter((d) => d.enabled && validateDraft(d) === null).map((d) => d.change),
    include_savings: includeSavings,
  });
  const isStale = simulation.isPending || simulation.isError || currentSignature !== lastSignature;

  if ((tab === "simulation" && forecastQuery.isLoading) || settingsQuery.isLoading) {
    return (
      <section className="page" data-testid="page-vorschau">
        <div className="page-header">
          <h1 className="page-heading">Vorschau</h1>
        </div>
        <p className="placeholder-note" role="status">
          Vorschau wird berechnet…
        </p>
      </section>
    );
  }

  if (tab === "simulation" && (forecastQuery.isError || !forecast)) {
    return (
      <section className="page" data-testid="page-vorschau">
        <div className="page-header">
          <h1 className="page-heading">Vorschau</h1>
        </div>
        <div className="card status-error" role="alert">
          Vorschau konnte nicht berechnet werden.
          <button
            type="button"
            className="btn-secondary"
            style={{ marginLeft: "var(--space-3)" }}
            onClick={() => void forecastQuery.refetch()}
          >
            Erneut versuchen
          </button>
        </div>
      </section>
    );
  }

  if (forecast && needsSetup && settings) {
    return (
      <section className="page" data-testid="page-vorschau">
        <div className="page-header">
          <div>
            <h1 className="page-heading">Vorschau</h1>
            <p className="placeholder-note">Einmalige Einrichtung</p>
          </div>
        </div>
        <ForecastSetup
          accounts={accountsQuery.data ?? []}
          contracts={contractsQuery.data ?? []}
          settings={settings}
          forecast={forecast}
          saving={saveSettings.isPending}
          onToggleAccount={(account, liquid) => {
            void updateAccount(accessToken as string, selectedHouseholdId as string, account.id, {
              forecast_liquidity: liquid,
            }).then(() => {
              void accountsQuery.refetch();
              void forecastQuery.refetch();
            });
          }}
          onFinish={(input) => {
            saveSettings.mutate(input, {
              onSuccess: () => {
                void settingsQuery.refetch();
                void forecastQuery.refetch();
              },
            });
          }}
          onSkip={() => setSetupSkipped(true)}
        />
      </section>
    );
  }

  return (
    <section
      className={tab === "vorschau" ? "page forecast-preview-page" : "page"}
      data-testid="page-vorschau"
    >
      <div className="page-header">
        <div>
          <h1 className="page-heading">Vorschau</h1>
          {forecast && <p className="placeholder-note">Stand {formatDate(forecast.as_of)}</p>}
        </div>
      </div>

      {tab === "simulation" && forecast && (
        <QualityBar forecast={forecast} formatDate={formatDate} />
      )}

      <div
        className="filter-tabs"
        role="tablist"
        style={{
          margin: tab === "vorschau" ? "var(--space-2) 0 var(--space-3)" : "var(--space-4) 0",
        }}
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "vorschau"}
          className={tab === "vorschau" ? "filter-tab filter-tab--active" : "filter-tab"}
          onClick={() => setParam("tab", "vorschau")}
        >
          Vorschau
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "simulation"}
          className={tab === "simulation" ? "filter-tab filter-tab--active" : "filter-tab"}
          onClick={() => setParam("tab", "simulation")}
        >
          Was wäre wenn
        </button>
      </div>

      {tab === "vorschau" ? (
        <ForecastPreview
          key={selectedHouseholdId}
          forecast={forecastQuery.isError ? undefined : forecast}
          loading={forecastQuery.isPending}
          refreshing={forecastQuery.isFetching && Boolean(forecast) && !forecastQuery.isError}
          scale={scale}
          onScale={(value) => setParam("zeitraum", value)}
          includeSavings={includeSavings}
          onIncludeSavings={(next) => {
            setIncludeSavings(next);
            // Der Schalter gehört weiterhin auch zur Nutzlast einer Simulation.
            if (drafts.length > 0) runSimulation(drafts, { sofort: true, includeSavings: next });
          }}
          onRetry={() => void forecastQuery.refetch()}
          onSimulate={() => setParam("tab", "simulation")}
          formatDate={formatDate}
        />
      ) : forecast ? (
        <SimulationView
          drafts={drafts}
          onChange={changeDrafts}
          activeScenarioId={activeScenarioId}
          onLoadScenario={(id) => {
            setActiveScenarioId(id);
            if (id === null) {
              setLoadedScenarioId(null);
              changeDrafts([]);
            }
          }}
          comparedIds={comparedIds}
          onCompare={setComparedIds}
          includeSavings={includeSavings}
          contracts={contractsQuery.data ?? []}
          simulation={simulation}
          lastResult={lastResult}
          isStale={isStale}
          onRetry={() => runSimulation(drafts, { sofort: true })}
          base={forecast}
          startMonth={startMonth}
          scale={simScale}
          onScale={setSimScale}
          mode={simMode}
          onMode={setSimMode}
          formatDate={formatDate}
        />
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------

function QualityBar({
  forecast,
  formatDate,
}: {
  forecast: ForecastResponse;
  formatDate: (value: string | Date) => string;
}) {
  const q = forecast.quality;
  const facts = [
    q.last_booking_on ? `Kontostände bis ${formatDate(q.last_booking_on)}` : "Keine Buchungen",
    `${q.contract_count} Verträge`,
    `${q.income_count} Einnahmen`,
    q.variable_basis === "history" ? "Variable aus Historie" : "Variable aus Budget",
    q.excluded_account_names.length
      ? `${q.excluded_account_names.join(", ")} nicht einbezogen`
      : "Alle Konten einbezogen",
    q.contracts_ending_in_horizon > 0
      ? `${q.contracts_ending_in_horizon} Verträge enden im Horizont`
      : "Keine Vertragsenden im Horizont",
    `${coveragePercent(forecast)} % der Zahlungsströme modelliert`,
  ];
  return (
    <div className="forecast-quality" data-testid="forecast-quality">
      <span className="forecast-quality-chip">
        <span className={`forecast-quality-dot forecast-quality-dot--${q.level}`} />
        Datenqualität: {QUALITY_LABELS[q.level]}
      </span>
      <span className="forecast-quality-facts">
        {facts.map((f) => (
          <span key={f}>{f}</span>
        ))}
      </span>
    </div>
  );
}

function SimulationView({
  drafts,
  onChange,
  activeScenarioId,
  onLoadScenario,
  comparedIds,
  onCompare,
  includeSavings,
  contracts,
  simulation,
  lastResult,
  isStale,
  onRetry,
  base,
  startMonth,
  scale,
  onScale,
  mode,
  onMode,
  formatDate,
}: {
  drafts: ChangeDraft[];
  onChange: (next: ChangeDraft[], options?: { sofort?: boolean }) => void;
  activeScenarioId: string | null;
  onLoadScenario: (id: string | null) => void;
  comparedIds: string[];
  onCompare: (ids: string[]) => void;
  includeSavings: boolean;
  contracts: Contract[];
  simulation: ReturnType<typeof useForecastSimulation>;
  /** Letztes vollstaendiges Ergebnis, auch waehrend ein Lauf unterwegs ist. */
  lastResult: ForecastSimulationResponse | null;
  /** Gehoert `lastResult` noch zum aktuellen Stand der Zeilen? */
  isStale: boolean;
  onRetry: () => void;
  base: ForecastResponse;
  startMonth: string;
  scale: Scale;
  onScale: (value: Scale) => void;
  mode: "balance" | "diff";
  onMode: (value: "balance" | "diff") => void;
  formatDate: (value: string | Date) => string;
}) {
  const result = simulation.data ?? lastResult;
  const active = drafts.filter((d) => d.enabled && validateDraft(d) === null);
  const enabledCount = drafts.filter((d) => d.enabled).length;

  /**
   * Genau ein Zustand statt dreier unabhaengiger Bedingungen. Vorher konnten
   * "Simulation fehlgeschlagen." und "Keine Änderung aktiv." zusammen
   * erscheinen, weil react-query im Fehlerfall `data` leert und damit beide
   * Bedingungen zugleich wahr wurden.
   */
  const status: "fehler" | "rechnet" | "ergebnis" | "unvollstaendig" | "leer" = simulation.isError
    ? "fehler"
    : simulation.isPending && !result
      ? "rechnet"
      : result
        ? "ergebnis"
        : enabledCount > 0
          ? "unvollstaendig"
          : "leer";

  const seriesFor = (forecast: ForecastResponse) =>
    scale.startsWith("m")
      ? forecast.monthly.slice(0, scale === "m12" ? 12 : 24).map((m) => m.closing_balance_minor)
      : forecast.daily.slice(0, Number(scale)).map((d) => d.balance_minor);

  const labels = scale.startsWith("m")
    ? base.monthly
        .slice(0, scale === "m12" ? 12 : 24)
        .map((m) => `${monthNameShort(m.month - 1)} ${String(m.year).slice(2)}`)
    : base.daily.slice(0, Number(scale)).map((d) => shortDay(d.on));

  return (
    <div className="forecast-sim">
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-4)", minWidth: 0 }}>
        <div className="card">
          <ScenarioBar
            drafts={drafts}
            activeId={activeScenarioId}
            onLoad={onLoadScenario}
            compared={comparedIds}
            onCompare={onCompare}
            maxCompared={MAX_COMPARED_SCENARIOS}
            canEdit
          />
        </div>

        <ScenarioComparison scenarioIds={comparedIds} includeSavings={includeSavings} />

        <div className="card">
          <h2 className="card-heading">Änderungen</h2>
          <ChangeEditor
            drafts={drafts}
            onChange={onChange}
            contracts={contracts}
            contributions={result?.contributions ?? []}
            contributionsFresh={!isStale}
            startMonth={startMonth}
            formatMoney={eur}
          />
        </div>

        {result ? (
          <div className={isStale ? "forecast-stale" : undefined}>
            <div className="card">
              <h2 className="card-heading">Wie der neue Überschuss entsteht</h2>
              <Waterfall base={base} result={result} drafts={active} />
            </div>

            <div className="card">
              <div className="forecast-card-head">
                <h2 className="card-heading">Basis und Simulation</h2>
                <div className="forecast-scales">
                  <div className="direction-toggle">
                    {(["90", "365", "m24"] as Scale[]).map((s) => (
                      <button
                        key={s}
                        type="button"
                        className={`direction-btn ${scale === s ? "direction-btn--active" : ""}`}
                        aria-pressed={scale === s}
                        onClick={() => onScale(s)}
                      >
                        {s === "m24" ? "24 Monate" : `${s} Tage`}
                      </button>
                    ))}
                  </div>
                  <div className="direction-toggle">
                    {(["balance", "diff"] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`direction-btn ${mode === m ? "direction-btn--active" : ""}`}
                        aria-pressed={mode === m}
                        onClick={() => onMode(m)}
                      >
                        {m === "balance" ? "Kontostand" : "Differenz"}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <Chart
                option={forecastCompareOption(
                  labels,
                  seriesFor(result.base),
                  seriesFor(result.simulation),
                  mode,
                )}
                height={260}
                description="Vergleich von Basis und Simulation"
                tableFallback={
                  <CompareTable
                    labels={labels}
                    base={seriesFor(result.base)}
                    sim={seriesFor(result.simulation)}
                  />
                }
              />
            </div>
          </div>
        ) : null}
      </div>

      <div className="forecast-sim-result" role="status" aria-live="polite">
        {status === "fehler" ? (
          <div className="card status-error" role="alert">
            <p className="card-body">
              {simulation.error instanceof ApiError && simulation.error.message
                ? simulation.error.message
                : "Simulation fehlgeschlagen."}
            </p>
            <button type="button" className="btn-secondary" onClick={onRetry}>
              Erneut versuchen
            </button>
          </div>
        ) : null}
        {status === "rechnet" ? <p className="placeholder-note">Wird gerechnet…</p> : null}
        {status === "unvollstaendig" ? (
          <div className="card">
            <p className="card-body">
              Eine Änderung ist noch unvollständig — sie wird nicht mitgerechnet.
            </p>
          </div>
        ) : null}
        {status === "leer" ? (
          <div className="card">
            <p className="card-body">Keine Änderung aktiv.</p>
          </div>
        ) : null}
        {result ? (
          <div className={isStale ? "forecast-stale" : undefined}>
            {isStale ? (
              <p className="forecast-stale-note">Stand vor der letzten Änderung.</p>
            ) : null}
            <SimVerdict result={result} formatDate={formatDate} />

            <div className="card">
              <h2 className="card-heading">Wirkung</h2>
              <div className="forecast-deltas">
                <Delta
                  label="Überschuss / Monat"
                  from={result.base.metrics.average_monthly_surplus_minor}
                  to={result.simulation.metrics.average_monthly_surplus_minor}
                  format={eur}
                  better="up"
                />
                <Delta
                  label="Sparquote"
                  from={result.base.metrics.savings_rate_percent}
                  to={result.simulation.metrics.savings_rate_percent}
                  format={percent}
                  better="up"
                />
                <Delta
                  label="Fixkostenquote"
                  from={result.base.metrics.fixed_cost_ratio_percent}
                  to={result.simulation.metrics.fixed_cost_ratio_percent}
                  format={percent}
                  better="down"
                />
                <Delta
                  label="Reserve ohne Einnahmen"
                  from={result.base.metrics.reserve_without_income_months}
                  to={result.simulation.metrics.reserve_without_income_months}
                  format={months1}
                  better="up"
                />
              </div>
              <div className="forecast-milestones" style={{ marginTop: "var(--space-4)" }}>
                {(
                  [
                    [
                      "3 Mon.",
                      result.base.metrics.balance_in_3_months_minor,
                      result.simulation.metrics.balance_in_3_months_minor,
                    ],
                    [
                      "6 Mon.",
                      result.base.metrics.balance_in_6_months_minor,
                      result.simulation.metrics.balance_in_6_months_minor,
                    ],
                    [
                      "12 Mon.",
                      result.base.metrics.balance_in_12_months_minor,
                      result.simulation.metrics.balance_in_12_months_minor,
                    ],
                    [
                      "24 Mon.",
                      result.base.metrics.balance_in_24_months_minor,
                      result.simulation.metrics.balance_in_24_months_minor,
                    ],
                  ] as [string, number, number][]
                ).map(([when, from, to]) => (
                  <div key={when} className="forecast-milestone">
                    <div className="forecast-milestone-when">{when}</div>
                    <div
                      className={`forecast-milestone-value ${to < 0 ? "transaction-amount--negative" : "transaction-amount--positive"}`}
                    >
                      {eur(to)}
                    </div>
                    <div
                      className="forecast-milestone-when"
                      style={{ textTransform: "none", fontWeight: 400 }}
                    >
                      statt {eur(from)}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {result.simulation.warnings.some((w) => w.code === "simulation_tax_class_hint") ? (
              <div className="forecast-hints">
                <div className="forecast-hint forecast-hint--watch">
                  <strong>{WARNING_LABELS.simulation_tax_class_hint}</strong> — beide Nettobeträge
                  prüfen. Der Finanzplaner rechnet ausschließlich mit Netto.
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function SimVerdict({
  result,
  formatDate,
}: {
  result: ForecastSimulationResponse;
  formatDate: (value: string | Date) => string;
}) {
  const baseNeg = result.base.metrics.first_negative_on;
  const simNeg = result.simulation.metrics.first_negative_on;

  let kicker: string;
  let tone: string;
  let text: string;

  if (!baseNeg && simNeg) {
    kicker = "Verschlechterung";
    tone = "";
    text = `Diese Änderungen erzeugen einen Engpass am ${formatDate(simNeg)}.`;
  } else if (baseNeg && !simNeg) {
    kicker = "Gelöst";
    tone = "forecast-verdict--ok";
    text = `Kein Tag im Minus mehr. Tiefster Stand ${eur(
      result.simulation.metrics.lowest_balance_minor,
    )} am ${formatDate(result.simulation.metrics.lowest_balance_on)}.`;
  } else if (baseNeg && simNeg) {
    kicker = "Teilweise";
    tone = "forecast-verdict--watch";
    const shift = result.comparison.first_negative_shift_days;
    text = shift
      ? `Engpass verschiebt sich um ${shift} Tage auf den ${formatDate(simNeg)}, bleibt aber.`
      : `Engpass bleibt am ${formatDate(simNeg)}. Was du änderst, wirkt erst danach.`;
  } else {
    kicker = "Kein Engpass";
    tone = "forecast-verdict--ok";
    text = `Kontostand nach 24 Monaten ${signedEur(result.comparison.balance_delta_24_months_minor)}.`;
  }

  return (
    <div className={`forecast-verdict ${tone}`} data-testid="forecast-sim-verdict">
      <div className="forecast-verdict-top" style={{ padding: "var(--space-4)" }}>
        <div className="forecast-verdict-lead">
          <div className="forecast-verdict-kicker">{kicker}</div>
          <p style={{ margin: 0, fontSize: 13.5 }}>{text}</p>
        </div>
      </div>
    </div>
  );
}

function Delta({
  label,
  from,
  to,
  format,
  better,
}: {
  label: string;
  from: number;
  to: number;
  format: (value: number) => string;
  better: "up" | "down";
}) {
  const diff = to - from;
  const good = better === "up" ? diff > 0 : diff < 0;
  const className =
    Math.abs(diff) < 0.005
      ? "forecast-delta-diff"
      : good
        ? "forecast-delta-diff transaction-amount--positive"
        : "forecast-delta-diff transaction-amount--negative";
  const mark = Math.abs(diff) < 0.005 ? "→" : good ? "▲" : "▼";
  return (
    <div className="forecast-delta">
      <span className="forecast-delta-label">{label}</span>
      <span className="forecast-delta-pair">
        <span className="forecast-delta-from">{format(from)}</span>
        <span className="forecast-delta-to">{format(to)}</span>
      </span>
      <span className={className}>
        {mark} {diff > 0 ? "+" : ""}
        {format(diff)}
      </span>
    </div>
  );
}

function Waterfall({
  base,
  result,
  drafts,
}: {
  base: ForecastResponse;
  result: ForecastSimulationResponse;
  drafts: ChangeDraft[];
}) {
  const rows = [
    { label: "Basisüberschuss", value: base.metrics.average_monthly_surplus_minor, base: true },
    ...drafts.map((d, index) => ({
      label: d.change.label,
      value: result.contributions.find((c) => c.change_index === index)?.monthly_minor ?? 0,
      base: false,
    })),
  ];
  const total = rows.reduce((sum, r) => sum + r.value, 0);
  const cumulative: number[] = [0];
  rows.forEach((r) => cumulative.push((cumulative[cumulative.length - 1] ?? 0) + r.value));
  const low = Math.min(0, ...cumulative);
  const high = Math.max(0, ...cumulative);
  const span = Math.max(1, high - low);
  const pos = (value: number) => ((value - low) / span) * 100;

  let running = 0;
  return (
    <div className="forecast-waterfall" data-testid="forecast-waterfall">
      {rows.map((r, index) => {
        const from = running;
        running += r.value;
        const a = pos(Math.min(from, running));
        const b = pos(Math.max(from, running));
        return (
          <div
            key={`${r.label}-${index}`}
            className={`forecast-wf-row ${r.base ? "forecast-wf-row--base" : ""}`}
          >
            <span className="forecast-wf-label">{r.label}</span>
            <span className="forecast-wf-track">
              <span className="forecast-wf-zero" style={{ left: `${pos(0)}%` }} />
              <span
                className={`forecast-wf-bar ${r.value < 0 ? "forecast-wf-bar--neg" : "forecast-wf-bar--pos"}`}
                style={{ left: `${a}%`, width: `${Math.max(b - a, 0.8)}%` }}
              />
            </span>
            <span
              className={`forecast-wf-amount ${r.value < 0 ? "transaction-amount--negative" : "transaction-amount--positive"}`}
            >
              {signedEur(r.value)}
            </span>
          </div>
        );
      })}
      <div className="forecast-wf-row forecast-wf-row--total">
        <span className="forecast-wf-label">Neuer Überschuss</span>
        <span className="forecast-wf-track">
          <span className="forecast-wf-zero" style={{ left: `${pos(0)}%` }} />
          <span
            className="forecast-wf-bar forecast-wf-bar--total"
            style={{
              left: `${Math.min(pos(0), pos(total))}%`,
              width: `${Math.max(Math.abs(pos(total) - pos(0)), 0.8)}%`,
            }}
          />
        </span>
        <span className="forecast-wf-amount">{signedEur(total)}</span>
      </div>
    </div>
  );
}

function CompareTable({ labels, base, sim }: { labels: string[]; base: number[]; sim: number[] }) {
  return (
    <div className="txn-table-wrapper">
      <table className="txn-table">
        <thead>
          <tr>
            <th className="txn-th">Zeitpunkt</th>
            <th className="txn-th txn-th--amount">Basis</th>
            <th className="txn-th txn-th--amount">Simulation</th>
          </tr>
        </thead>
        <tbody>
          {labels.map((label, index) => (
            <tr key={label + index}>
              <td className="txn-td">{label}</td>
              <td className="txn-td txn-td--amount">{eur(base[index] ?? 0)}</td>
              <td className="txn-td txn-td--amount">{eur(sim[index] ?? 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default ForecastPage;
