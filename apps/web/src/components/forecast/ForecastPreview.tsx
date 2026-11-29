import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Chart } from "../charts/Chart";
import { forecastBalanceOption } from "../charts/buildOptions";
import { DetailPanel } from "../DetailPanel";
import { monthNameLong, monthNameShort } from "../../lib/dates";
import { formatMinorUnitsAsEuro as eur } from "../../lib/money";
import type { ForecastDayGroup, ForecastResponse } from "../../lib/types";
import { OpeningBreakdown } from "./OpeningBreakdown";
import { oldestIncludedBooking } from "./openingHelpers";
import { coveragePercent } from "./coverage";
import {
  buildPreviewView,
  paymentGroups,
  PREVIEW_DAY_SCALES,
  PREVIEW_MONTH_SCALES,
  type PreviewMonth,
  type PreviewScale,
  type PreviewView,
} from "./previewPresentation";
import "./forecastPreview.css";

const signedEur = (minor: number) => (minor > 0 ? "+" : "") + eur(minor === 0 ? 0 : minor);
const amountTone = (minor: number) => (minor < 0 ? "negative" : minor > 0 ? "positive" : "neutral");
const QUALITY_LABELS = { good: "gut", limited: "eingeschränkt", insufficient: "unzureichend" };
const WARNING_LABELS: Record<string, string> = {
  below_zero: "Konto rutscht ins Minus",
  below_buffer: "Unter Sicherheitspuffer",
  stale_account_data: "Kontodaten veraltet",
  no_income_sources: "Keine Einnahmequelle gepflegt",
  income_below_booked: "Gepflegte Einnahmen unter dem gebuchten Schnitt",
  variable_from_history: "Variable Ausgaben aus der Historie",
  no_variable_basis: "Keine Grundlage für variable Ausgaben",
  horizon_beyond_contracts: "Vorschau reicht über Vertragsenden hinaus",
};

type FormatDate = (value: string | Date) => string;
type Selection =
  | { kind: "day"; on: string; fromPayments?: boolean }
  | { kind: "month"; key: string }
  | { kind: "payments" };

function shortDay(on: string): string {
  return `${on.slice(8, 10)}.${on.slice(5, 7)}.`;
}

function monthLabel(month: PreviewMonth): string {
  return `${monthNameLong(month.month - 1)} ${month.year}`;
}

function balanceTone(minor: number, buffer: number): string {
  return minor < 0 ? "negative" : minor < buffer ? "watch" : "neutral";
}

interface ForecastPreviewProps {
  forecast: ForecastResponse | undefined;
  loading: boolean;
  refreshing: boolean;
  scale: PreviewScale;
  onScale: (scale: PreviewScale) => void;
  includeSavings: boolean;
  onIncludeSavings: (include: boolean) => void;
  onRetry: () => void;
  onSimulate: () => void;
  formatDate: FormatDate;
}

export function ForecastPreview({
  forecast,
  loading,
  refreshing,
  scale,
  onScale,
  includeSavings,
  onIncludeSavings,
  onRetry,
  onSimulate,
  formatDate,
}: ForecastPreviewProps) {
  const view = useMemo(
    () => (forecast ? buildPreviewView(forecast, scale) : null),
    [forecast, scale],
  );
  const [selection, setSelection] = useState<Selection | null>(null);
  const basisRef = useRef<HTMLDetailsElement>(null);

  const pickDay = (on: string, fromPayments = false) =>
    setSelection({ kind: "day", on, fromPayments });
  const pickMonth = (month: PreviewMonth) => setSelection({ kind: "month", key: month.key });
  const selectedMonth =
    selection?.kind === "month" ? view?.months.find((month) => month.key === selection.key) : null;
  const dataConcerns =
    forecast?.warnings
      .filter((warning) =>
        ["stale_account_data", "income_below_booked", "no_variable_basis"].includes(warning.code),
      )
      .map((warning) => WARNING_LABELS[warning.code]) ?? [];
  if (
    (forecast?.opening_accounts ?? []).some(
      (account) => !account.included && account.balance_minor < 0,
    )
  ) {
    dataConcerns.push("Minussalden auf ausgeschlossenen Konten");
  }

  return (
    <div className="forecast-preview" data-testid="forecast-preview" aria-busy={loading}>
      <div className="forecast-preview-toolbar">
        <div className="forecast-preview-periods" aria-label="Zeitraum">
          {[
            { label: "Tagesgenau", scales: PREVIEW_DAY_SCALES },
            { label: "Monatsansicht", scales: PREVIEW_MONTH_SCALES },
          ].map((group) => (
            <div className="forecast-preview-period" key={group.label}>
              <span className="forecast-preview-field-label">{group.label}</span>
              <div className="forecast-preview-segmented" role="group" aria-label={group.label}>
                {group.scales.map((s) => (
                  <button
                    key={s.value}
                    type="button"
                    aria-pressed={scale === s.value}
                    onClick={() => {
                      setSelection(null);
                      onScale(s.value);
                    }}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="forecast-preview-toolbar-right">
          <label className="forecast-preview-savings">
            <input
              type="checkbox"
              checked={includeSavings}
              onChange={(event) => {
                setSelection(null);
                onIncludeSavings(event.target.checked);
              }}
            />
            <span>Sparkonten einbeziehen</span>
          </label>
          {forecast && (
            <button
              className="forecast-preview-quality-link"
              type="button"
              aria-label={`Datenqualität: ${QUALITY_LABELS[forecast.quality.level]} – Rechenbasis öffnen`}
              onClick={() => {
                if (!basisRef.current) return;
                basisRef.current.open = true;
                basisRef.current.querySelector("summary")?.focus({ preventScroll: true });
                basisRef.current.scrollIntoView?.({ block: "start" });
              }}
            >
              <span
                className={`forecast-quality-dot forecast-quality-dot--${forecast.quality.level}`}
              />
              Daten: {QUALITY_LABELS[forecast.quality.level]} <span aria-hidden="true">↗</span>
            </button>
          )}
        </div>
      </div>

      {!forecast || !view ? (
        loading ? (
          <div className="card forecast-preview-loading" role="status">
            Vorschau wird berechnet …
          </div>
        ) : (
          <div className="card status-error" role="alert">
            <p>Vorschau konnte nicht berechnet werden.</p>
            <button type="button" className="btn-secondary" onClick={onRetry}>
              Erneut versuchen
            </button>
          </div>
        )
      ) : (
        <>
          {dataConcerns.length > 0 && (
            <p className="forecast-preview-data-note" role="status">
              <strong>Rechenbasis prüfen:</strong> {dataConcerns.join(" · ")}
            </p>
          )}
          {refreshing && (
            <p className="forecast-preview-refresh" role="status">
              Vorschau wird aktualisiert …
            </p>
          )}
          <PreviewVerdict
            forecast={forecast}
            view={view}
            formatDate={formatDate}
            onPickDay={pickDay}
            onSimulate={onSimulate}
          />
          <div className="forecast-preview-main">
            <BalanceChart
              forecast={forecast}
              view={view}
              formatDate={formatDate}
              onPickDay={pickDay}
              onPickMonth={pickMonth}
            />
            <section
              className="card forecast-preview-card"
              aria-labelledby="forecast-payments-heading"
            >
              <div className="forecast-preview-section-head">
                <div>
                  <h2 id="forecast-payments-heading">Nächste Zahlungen</h2>
                  <p>
                    {view.paymentDayCount
                      ? `Bis ${formatDate(view.paymentEndOn)} · ${view.payments.length} Zahlungstage`
                      : "Tageswerte nicht verfügbar"}
                  </p>
                </div>
              </div>
              <PaymentList
                groups={view.payments.slice(0, 4)}
                buffer={forecast.safety_buffer_minor}
                onPick={pickDay}
                formatDate={formatDate}
              />
              {view.payments.length > 4 && (
                <button
                  type="button"
                  className="forecast-preview-more"
                  aria-haspopup="dialog"
                  onClick={() => setSelection({ kind: "payments" })}
                >
                  Alle {view.payments.length} Zahlungstage <span aria-hidden="true">→</span>
                </button>
              )}
            </section>
          </div>

          <MonthOverview
            key={scale}
            months={view.months}
            buffer={forecast.safety_buffer_minor}
            onPick={pickMonth}
          />

          <details
            className="card forecast-preview-basis"
            ref={basisRef}
            data-testid="forecast-basis"
          >
            <summary>
              <span>Rechenbasis &amp; Hinweise</span>
              <span className="forecast-preview-muted">Konten, Annahmen und Datenqualität</span>
            </summary>
            <div className="forecast-preview-basis-body">
              <PreviewQuality forecast={forecast} formatDate={formatDate} />
              <PreviewHints forecast={forecast} formatDate={formatDate} />
              <h3>Welche Konten zählen zum Startsaldo?</h3>
              <OpeningBreakdown forecast={forecast} formatDate={formatDate} />
              <h3>Welche Beträge fließen in die Vorschau ein?</h3>
              <BasisList forecast={forecast} formatDate={formatDate} />
            </div>
          </details>

          {selection?.kind === "payments" && (
            <DetailPanel
              title="Nächste Zahlungen"
              subtitle={`Bis ${formatDate(view.paymentEndOn)}`}
              onClose={() => setSelection(null)}
            >
              <div className="forecast-preview-panel">
                <PaymentList
                  groups={view.payments}
                  buffer={forecast.safety_buffer_minor}
                  formatDate={formatDate}
                  onPick={(on) => pickDay(on, true)}
                />
              </div>
            </DetailPanel>
          )}
          {selection?.kind === "day" && (
            <DayDetail
              key={selection.on}
              forecast={forecast}
              day={selection.on}
              formatDate={formatDate}
              onClose={() => setSelection(null)}
              onBack={selection.fromPayments ? () => setSelection({ kind: "payments" }) : undefined}
            />
          )}
          {selectedMonth && (
            <MonthDetail
              key={selectedMonth.key}
              month={selectedMonth}
              view={view}
              forecast={forecast}
              formatDate={formatDate}
              onClose={() => setSelection(null)}
            />
          )}
        </>
      )}
    </div>
  );
}

function PreviewVerdict({
  forecast,
  view,
  formatDate,
  onPickDay,
  onSimulate,
}: {
  forecast: ForecastResponse;
  view: PreviewView;
  formatDate: FormatDate;
  onPickDay: (on: string) => void;
  onSimulate: () => void;
}) {
  const risk = view.risk;
  const blocked = forecast.warnings.some((w) => w.code === "no_income_sources");
  const incomplete = blocked || !risk;
  const negative = !incomplete && risk.firstNegativeOn;
  const belowBuffer = !incomplete && risk.firstBelowBufferOn;
  const todayNegative = forecast.opening_liquidity_minor < 0;
  const tone = incomplete
    ? "neutral"
    : negative || todayNegative
      ? "negative"
      : belowBuffer
        ? "watch"
        : "positive";
  const missingForZero = risk
    ? Math.max(0, -risk.lowestBalanceMinor, -forecast.opening_liquidity_minor)
    : 0;
  const missingForBuffer = risk
    ? Math.max(
        0,
        forecast.safety_buffer_minor - risk.lowestBalanceMinor,
        todayNegative ? forecast.safety_buffer_minor - forecast.opening_liquidity_minor : 0,
      )
    : 0;
  const monthlyNet = forecast.metrics.average_monthly_surplus_minor;
  const cause = !incomplete ? view.cause : null;
  const range = `${formatDate(forecast.as_of)} – ${formatDate(view.endOn)}`;
  const status = incomplete
    ? "Grundlage fehlt"
    : todayNegative
      ? "Bereits im Minus"
      : negative
        ? "Engpass erwartet"
        : belowBuffer
          ? "Puffer gefährdet"
          : "Kein Engpass erwartet";

  let title: string;
  if (blocked) title = "Für eine verlässliche Vorschau fehlen Einnahmen.";
  else if (!risk) title = "Für diesen Zeitraum liegen noch keine Werte vor.";
  else if (todayNegative)
    title = `Du startest bereits mit ${eur(forecast.opening_liquidity_minor)} im Minus.`;
  else if (negative) title = `Voraussichtlich im Minus ab ${formatDate(negative)}.`;
  else if (belowBuffer)
    title = `Der Sicherheitspuffer wird ab ${formatDate(belowBuffer)} unterschritten.`;
  else title = "Dein Konto bleibt voraussichtlich ohne Minus.";

  return (
    <section className="forecast-preview-verdict" data-tone={tone} data-testid="forecast-verdict">
      <div className="forecast-preview-verdict-top">
        <div className="forecast-preview-verdict-copy">
          <div className="forecast-preview-verdict-meta">
            <span className="forecast-preview-status" data-tone={tone}>
              <span aria-hidden="true" />
              {status}
            </span>
            <span className="forecast-preview-muted">{range}</span>
          </div>
          <h2>{title}</h2>
          {blocked ? (
            <p>
              Ohne gepflegte Einnahmen werden nur Ausgaben berücksichtigt. Die Werte unten sind
              unvollständig.
            </p>
          ) : risk ? (
            negative || todayNegative ? (
              <p>
                {risk.daysBelowZero > 0
                  ? `${risk.daysBelowZero} ${risk.daysBelowZero === 1 ? "Tag" : "Tage"} im Minus`
                  : "Aktueller Startsaldo negativ"}
                {risk.recoveryOn
                  ? ` · Nach dem Tiefpunkt wieder ausgeglichen am ${formatDate(risk.recoveryOn)}.`
                  : todayNegative && !negative
                    ? ` · Zum Tagesende am ${formatDate(forecast.as_of)} voraussichtlich ausgeglichen.`
                    : " · Kein Ausgleich nach dem Tiefpunkt im gewählten Zeitraum."}
              </p>
            ) : belowBuffer ? (
              <p>
                Kein negativer Kontostand im Zeitraum; der Puffer wird an {risk.daysBelowBuffer}{" "}
                {risk.daysBelowBuffer === 1 ? "Tag" : "Tagen"} unterschritten.
              </p>
            ) : (
              <p>
                Der erwartete Kontostand fällt nicht unter die gewählte Mindestreserve von{" "}
                {eur(forecast.safety_buffer_minor)}.
              </p>
            )
          ) : null}
        </div>
        {blocked ? (
          <Link className="btn-primary" to="/fixkosten?richtung=einnahmen">
            Einnahmen anlegen
          </Link>
        ) : (
          risk && (
            <button type="button" className="btn-secondary" onClick={onSimulate}>
              {negative || todayNegative ? "Lösung simulieren" : "Änderung durchspielen"}{" "}
              <span aria-hidden="true">→</span>
            </button>
          )
        )}
      </div>

      {!incomplete && (negative || todayNegative || belowBuffer) && (
        <div className="forecast-preview-shortfall">
          {(negative || todayNegative) && (
            <div>
              <span>Nötig gegen das Minus</span>
              <strong>{eur(missingForZero)}</strong>
            </div>
          )}
          {forecast.safety_buffer_minor > 0 && missingForBuffer > 0 && (
            <div>
              <span>Nötig für den Puffer</span>
              <strong>{eur(missingForBuffer)}</strong>
            </div>
          )}
          <p>Einmaliger Zusatzbetrag, um die jeweilige Grenze im gewählten Zeitraum zu halten.</p>
        </div>
      )}

      <div className="forecast-preview-kpis">
        <Kpi
          label="Startsaldo"
          value={eur(forecast.opening_liquidity_minor)}
          hint="Einbezogene Konten vor Zahlungen"
          tone={balanceTone(forecast.opening_liquidity_minor, forecast.safety_buffer_minor)}
        />
        <Kpi
          label="Tiefster Stand"
          value={risk ? eur(risk.lowestBalanceMinor) : "–"}
          hint={risk ? `Am ${formatDate(risk.lowestOn)}` : "Keine Werte"}
          tone={
            risk ? balanceTone(risk.lowestBalanceMinor, forecast.safety_buffer_minor) : "neutral"
          }
        />
        <Kpi
          label="Stand am Ende"
          value={risk ? eur(view.endBalanceMinor) : "–"}
          hint={`Am ${formatDate(view.endOn)}`}
          tone={balanceTone(view.endBalanceMinor, forecast.safety_buffer_minor)}
        />
        <Kpi
          label="Typischer Monatssaldo"
          value={signedEur(monthlyNet)}
          hint="Regelmäßige Einnahmen − Ausgaben"
          tone={amountTone(monthlyNet)}
        />
      </div>

      {cause && (
        <button
          className="forecast-preview-cause"
          type="button"
          aria-haspopup="dialog"
          aria-label={`Auslösenden Tag zeigen · ${formatDate(cause.on)}`}
          onClick={() => onPickDay(cause.on)}
        >
          <span className="forecast-preview-cause-copy">
            <span className="forecast-preview-muted">
              Größter Abfluss vor dem Minus · {formatDate(cause.on)}
            </span>
            <strong>{cause.flows.map((f) => f.label).join(" + ")}</strong>
          </span>
          <span className="forecast-preview-cause-amount" data-tone="negative">
            {eur(cause.total_minor)} <span aria-hidden="true">›</span>
          </span>
        </button>
      )}
      {!incomplete && view.laterNegativeOn && (
        <p className="forecast-preview-later" data-tone="watch">
          Außerhalb dieser Ansicht: Ein späteres Minus wird am {formatDate(view.laterNegativeOn)}{" "}
          erwartet.
        </p>
      )}
      {!incomplete && !view.laterNegativeOn && view.laterBelowBufferOn && (
        <p className="forecast-preview-later" data-tone="watch">
          Außerhalb dieser Ansicht: Der Sicherheitspuffer wird voraussichtlich am{" "}
          {formatDate(view.laterBelowBufferOn)} unterschritten.
        </p>
      )}
    </section>
  );
}

function Kpi({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint: string;
  tone: string;
}) {
  return (
    <div className="forecast-preview-kpi">
      <span className="forecast-preview-field-label">{label}</span>
      <strong data-tone={tone}>{value}</strong>
      <span className="forecast-preview-muted">{hint}</span>
    </div>
  );
}

function BalanceChart({
  forecast,
  view,
  formatDate,
  onPickDay,
  onPickMonth,
}: {
  forecast: ForecastResponse;
  view: PreviewView;
  formatDate: FormatDate;
  onPickDay: (on: string) => void;
  onPickMonth: (month: PreviewMonth) => void;
}) {
  const breach = view.risk?.firstNegativeOn ?? view.risk?.firstBelowBufferOn;
  const points = view.daily
    ? view.days.map((day) => {
        const flows = day.flows ?? [];
        return {
          label: formatDate(day.on),
          balance: day.balance_minor,
          net: flows.reduce((sum, flow) => sum + flow.amount_minor, 0),
          event: day.is_event || day.on === breach,
          heavy: flows.filter((flow) => Math.abs(flow.amount_minor) >= 10000).length >= 2,
        };
      })
    : view.months.map((month) => ({
        label: monthLabel(month),
        balance: month.closing_balance_minor,
      }));
  const axisLabels = view.daily
    ? view.days.map((day) => shortDay(day.on))
    : view.months.map(
        (month) => `${monthNameShort(month.month - 1)} ${String(month.year).slice(2)}`,
      );
  const breachIndex = view.daily ? view.days.findIndex((day) => day.on === breach) : -1;
  const pickIndex = (index: number) => {
    if (view.daily && view.days[index]) onPickDay(view.days[index].on);
    if (!view.daily && view.months[index]) onPickMonth(view.months[index]);
  };

  return (
    <section
      className="card forecast-preview-card forecast-preview-chart"
      aria-labelledby="forecast-balance-heading"
    >
      <div className="forecast-preview-section-head">
        <div>
          <h2 id="forecast-balance-heading">Erwarteter Kontostand</h2>
          <p>
            {view.daily ? "Tagesendstände" : "Monatsendstände"} · {formatDate(forecast.as_of)} –{" "}
            {formatDate(view.endOn)}
          </p>
        </div>
      </div>
      <div className="forecast-preview-legend" aria-label="Diagrammlegende">
        <span>
          <i className="forecast-preview-legend-line" />{" "}
          {forecast.safety_buffer_minor > 0 ? "Puffer erreicht" : "Kein Minus"}
        </span>
        <span>
          <i className="forecast-preview-legend-line forecast-preview-legend-line--negative" /> Im
          Minus
        </span>
        {forecast.safety_buffer_minor > 0 && (
          <>
            <span>
              <i className="forecast-preview-legend-line forecast-preview-legend-line--watch" />{" "}
              Unter Puffer
            </span>
            <span>
              <i className="forecast-preview-legend-line forecast-preview-legend-line--buffer" />{" "}
              Puffer {eur(forecast.safety_buffer_minor)}
            </span>
          </>
        )}
        {view.daily && (
          <span>
            <i className="forecast-preview-legend-point" /> Wichtige Zahlungstage
          </span>
        )}
      </div>
      {points.length ? (
        <Chart
          option={forecastBalanceOption(points, {
            bufferMinor: forecast.safety_buffer_minor,
            axisLabels,
            monthly: !view.daily,
            markers:
              breachIndex >= 0
                ? [
                    {
                      index: breachIndex,
                      label: view.risk?.firstNegativeOn ? "Erstes Minus" : "Unter Puffer",
                      warn: Boolean(view.risk?.firstNegativeOn),
                    },
                  ]
                : [],
          })}
          height={view.daily ? 280 : 248}
          description={
            view.daily
              ? "Punkte anklicken, um die Zahlungen und den Kontostand des Tages zu sehen."
              : "Monat anklicken für Details. Der Engpass-Befund berücksichtigt auch Tage zwischen den Monatsendständen."
          }
          tableFallback={
            <div
              className="forecast-preview-chart-table"
              role="region"
              aria-label="Kontostand als Tabelle"
              tabIndex={0}
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">{view.daily ? "Datum" : "Monat"}</th>
                    <th scope="col">Kontostand</th>
                  </tr>
                </thead>
                <tbody>
                  {points.map((point, index) => (
                    <tr key={point.label}>
                      <th scope="row">
                        <button
                          type="button"
                          className="forecast-preview-text-button"
                          aria-haspopup="dialog"
                          onClick={() => pickIndex(index)}
                        >
                          {point.label} <span aria-hidden="true">›</span>
                        </button>
                      </th>
                      <td data-tone={balanceTone(point.balance, forecast.safety_buffer_minor)}>
                        {eur(point.balance)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          }
          onSegmentClick={pickIndex}
        />
      ) : (
        <p className="forecast-preview-empty">Keine Kontostände für diesen Zeitraum verfügbar.</p>
      )}
    </section>
  );
}

function PaymentList({
  groups,
  buffer,
  formatDate,
  onPick,
}: {
  groups: ForecastDayGroup[];
  buffer: number;
  formatDate: FormatDate;
  onPick: (on: string) => void;
}) {
  if (!groups.length)
    return <p className="forecast-preview-empty">Keine geplanten Zahlungen in diesem Zeitraum.</p>;
  return (
    <ul className="forecast-preview-payments" data-testid="forecast-upcoming">
      {groups.map((group) => {
        const rest = group.flows.length - 1;
        return (
          <li key={group.on}>
            <button
              type="button"
              className="forecast-preview-payment"
              aria-haspopup="dialog"
              onClick={() => onPick(group.on)}
            >
              <span className="forecast-preview-payment-date" title={formatDate(group.on)}>
                <strong>{shortDay(group.on)}</strong>
                <span>
                  {new Intl.DateTimeFormat("de-DE", { weekday: "short" }).format(
                    new Date(`${group.on}T12:00:00`),
                  )}
                </span>
              </span>
              <span className="forecast-preview-payment-info">
                <span
                  className="forecast-preview-payment-label"
                  title={group.flows.map((flow) => flow.label).join(", ")}
                >
                  {group.flows[0]?.label}
                </span>
                <span className="forecast-preview-muted">
                  {rest > 0
                    ? `+${rest} ${rest === 1 ? "weitere Zahlung" : "weitere Zahlungen"}`
                    : group.total_minor > 0
                      ? "Eingang"
                      : "Zahlung"}
                </span>
              </span>
              <span className="forecast-preview-payment-values">
                <strong data-tone={amountTone(group.total_minor)}>
                  {signedEur(group.total_minor)}
                </strong>
                <span className="forecast-preview-payment-after">
                  <span>Danach</span>{" "}
                  <span data-tone={balanceTone(group.balance_after_minor, buffer)}>
                    {eur(group.balance_after_minor)}
                  </span>
                </span>
              </span>
              <span className="forecast-preview-chevron" aria-hidden="true">
                ›
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function MonthOverview({
  months,
  buffer,
  onPick,
}: {
  months: PreviewMonth[];
  buffer: number;
  onPick: (month: PreviewMonth) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? months : months.slice(0, 6);
  const partial = months.some((month) => month.partial);

  return (
    <section
      className="card forecast-preview-card forecast-preview-months"
      aria-labelledby="forecast-months-heading"
    >
      <div className="forecast-preview-section-head">
        <div>
          <h2 id="forecast-months-heading">Monatsübersicht</h2>
          <p>
            Einnahmen, Ausgaben und was am Ende des Monats bleibt.
            {partial ? " Angebrochene Monate sind anteilig." : ""}
          </p>
        </div>
        {months.length > 6 && (
          <span className="forecast-preview-count">
            {visible.length} von {months.length}
          </span>
        )}
      </div>
      {months.length ? (
        <div className="forecast-preview-month-region" data-testid="forecast-months">
          <table className="forecast-preview-month-table" role="table" aria-label="Monatsvorschau">
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">
                  Monat
                </th>
                <th scope="col" role="columnheader">
                  Einnahmen
                </th>
                <th scope="col" role="columnheader">
                  Fixkosten
                </th>
                <th scope="col" role="columnheader">
                  Variabel
                </th>
                <th scope="col" role="columnheader">
                  Monatssaldo
                </th>
                <th scope="col" role="columnheader">
                  Endstand
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {visible.map((month) => (
                <tr key={month.key} role="row" data-critical={month.hasNegative || undefined}>
                  <th scope="row" role="rowheader">
                    <button
                      type="button"
                      className="forecast-preview-month-button"
                      aria-haspopup="dialog"
                      onClick={() => onPick(month)}
                    >
                      <span>
                        {monthLabel(month)}{" "}
                        <span className="forecast-preview-chevron" aria-hidden="true">
                          ›
                        </span>
                      </span>
                      <span className="forecast-preview-month-flags">
                        {month.partial && <span>anteilig</span>}
                        {month.hasNegative && <span data-tone="negative">Minus im Monat</span>}
                      </span>
                    </button>
                  </th>
                  <MonthCell label="Einnahmen" value={eur(month.income_minor)} tone="positive" />
                  <MonthCell label="Fixkosten" value={eur(month.fixed_minor)} />
                  <MonthCell label="Variabel" value={eur(month.variable_minor)} />
                  <MonthCell
                    label="Monatssaldo"
                    value={signedEur(month.net_minor)}
                    tone={amountTone(month.net_minor)}
                  />
                  <MonthCell
                    label="Endstand"
                    value={eur(month.closing_balance_minor)}
                    tone={balanceTone(month.closing_balance_minor, buffer)}
                    end
                  />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="forecast-preview-empty">Keine Monatswerte in diesem Zeitraum.</p>
      )}
      {months.length > 6 && (
        <button
          className="forecast-preview-more"
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Weniger Monatswerte anzeigen" : `Alle ${months.length} Monatswerte anzeigen`}{" "}
          <span aria-hidden="true">{expanded ? "⌃" : "⌄"}</span>
        </button>
      )}
      <p className="forecast-preview-footnote">
        Monatssaldo = Einnahmen minus Ausgaben. Endstand = erwarteter Kontostand zum Ende des
        gezeigten Monatsabschnitts.
      </p>
    </section>
  );
}

function MonthCell({
  label,
  value,
  tone = "neutral",
  end = false,
}: {
  label: string;
  value: string;
  tone?: string;
  end?: boolean;
}) {
  return (
    <td role="cell" className={end ? "forecast-preview-month-end" : undefined}>
      <span className="forecast-preview-month-mobile-label" aria-hidden="true">
        {label}
      </span>
      <span data-tone={tone}>{value}</span>
    </td>
  );
}

function MonthDetail({
  month,
  forecast,
  view,
  formatDate,
  onClose,
}: {
  month: PreviewMonth;
  forecast: ForecastResponse;
  view: PreviewView;
  formatDate: FormatDate;
  onClose: () => void;
}) {
  const detailDays = view.days.filter((day) => day.on >= month.startOn && day.on <= month.endOn);
  const firstNegative =
    detailDays.find((day) => day.balance_minor < 0)?.on ??
    (view.risk?.firstNegativeOn?.slice(0, 7) === month.key ? view.risk.firstNegativeOn : null);
  return (
    <DetailPanel
      title={monthLabel(month)}
      subtitle={`${formatDate(month.startOn)} – ${formatDate(month.endOn)}${month.partial ? " · anteilig" : ""}`}
      onClose={onClose}
    >
      <div className="forecast-preview-panel">
        {firstNegative && (
          <p className="forecast-preview-detail-note" data-tone="negative">
            Erwartetes Minus in diesem Monat ab {formatDate(firstNegative)}.
          </p>
        )}
        {month.hasNegative && !firstNegative && (
          <p className="forecast-preview-detail-note" data-tone="negative">
            Mindestens ein erwarteter Kontostand in diesem Monat liegt im Minus.
          </p>
        )}
        <dl className="forecast-preview-detail-list">
          <DetailRow
            label="Startsaldo"
            value={eur(month.closing_balance_minor - month.net_minor)}
          />
          <DetailRow label="Einnahmen" value={signedEur(month.income_minor)} tone="positive" />
          <DetailRow
            label="Fixkosten"
            value={signedEur(-month.fixed_minor)}
            tone={amountTone(-month.fixed_minor)}
          />
          <DetailRow
            label="Variable Ausgaben (geschätzt)"
            value={signedEur(-month.variable_minor)}
            tone={amountTone(-month.variable_minor)}
          />
          <DetailRow
            label="Monatssaldo"
            value={signedEur(month.net_minor)}
            tone={amountTone(month.net_minor)}
            total
          />
          <DetailRow
            label="Endstand"
            value={eur(month.closing_balance_minor)}
            tone={balanceTone(month.closing_balance_minor, forecast.safety_buffer_minor)}
            total
          />
        </dl>
        {detailDays.length === 0 && (
          <p className="forecast-preview-footnote">
            Für diesen Monat sind nur Monatswerte verfügbar.
          </p>
        )}
      </div>
    </DetailPanel>
  );
}

function DayDetail({
  forecast,
  day,
  formatDate,
  onClose,
  onBack,
}: {
  forecast: ForecastResponse;
  day: string;
  formatDate: FormatDate;
  onClose: () => void;
  onBack?: () => void;
}) {
  const point = forecast.daily.find((value) => value.on === day);
  const cause = forecast.cause?.on === day ? forecast.cause : null;
  const flows = point?.flows ?? cause?.flows ?? [];
  const group = point ? paymentGroups([point])[0] : null;
  return (
    <DetailPanel
      title={`Tagesdetails · ${formatDate(day)}`}
      onClose={onClose}
      onBack={onBack}
      backLabel="Zurück zu den Zahlungen"
    >
      <section className="forecast-preview-panel" data-testid="forecast-day-detail">
        {group?.is_heavy && (
          <p className="forecast-preview-detail-note" data-tone="watch">
            Größere erwartete Bewegung an diesem Tag
          </p>
        )}
        {!point && (
          <p className="forecast-preview-detail-note">
            Für diesen Tag sind keine vollständigen Tageswerte verfügbar.{" "}
            {cause ? "Die bekannten Auszahlungen sind unten aufgeführt." : ""}
          </p>
        )}
        <dl className="forecast-preview-detail-list">
          {point && <DetailRow label="Startstand" value={eur(point.opening_balance_minor)} />}
          {flows.map((flow, index) => (
            <DetailRow
              key={`${flow.source_id ?? flow.label}-${index}`}
              label={flow.label}
              value={signedEur(flow.amount_minor)}
              tone={amountTone(flow.amount_minor)}
            />
          ))}
          {point ? (
            <>
              <DetailRow
                label="Variable Tagesausgaben (geschätzt)"
                value={signedEur(-point.variable_minor)}
                tone={amountTone(-point.variable_minor)}
              />
              <DetailRow
                label="Endstand"
                value={eur(point.balance_minor)}
                tone={balanceTone(point.balance_minor, forecast.safety_buffer_minor)}
                total
              />
            </>
          ) : (
            cause && (
              <DetailRow
                label="Bekannte Auszahlungen"
                value={eur(cause.total_minor)}
                tone="negative"
                total
              />
            )
          )}
        </dl>
      </section>
    </DetailPanel>
  );
}

function DetailRow({
  label,
  value,
  tone = "neutral",
  total = false,
}: {
  label: string;
  value: string;
  tone?: string;
  total?: boolean;
}) {
  return (
    <div
      className={
        total
          ? "forecast-preview-detail-row forecast-preview-detail-row--total"
          : "forecast-preview-detail-row"
      }
    >
      <dt>{label}</dt>
      <dd data-tone={tone}>{value}</dd>
    </div>
  );
}

function PreviewQuality({
  forecast,
  formatDate,
}: {
  forecast: ForecastResponse;
  formatDate: FormatDate;
}) {
  const q = forecast.quality;
  const variable =
    q.variable_basis === "history"
      ? "Variable aus Historie"
      : q.variable_basis === "budget"
        ? "Variable aus Budget"
        : "Variable aus Budget & Historie";
  const facts = [
    q.last_booking_on ? `Kontostände bis ${formatDate(q.last_booking_on)}` : "Keine Buchungen",
    `${q.contract_count} Verträge`,
    `${q.income_count} Einnahmen`,
    variable,
    q.excluded_account_names.length
      ? `${q.excluded_account_names.join(", ")} nicht einbezogen`
      : "Alle Konten einbezogen",
    q.contracts_ending_in_horizon
      ? `${q.contracts_ending_in_horizon} Verträge enden im Rechenhorizont`
      : "Keine Vertragsenden im Rechenhorizont",
    `${coveragePercent(forecast)} % der Zahlungsströme modelliert`,
  ];
  return (
    <div className="forecast-quality" data-testid="forecast-quality">
      <span className="forecast-quality-chip">
        <span className={`forecast-quality-dot forecast-quality-dot--${q.level}`} />
        Datenqualität: {QUALITY_LABELS[q.level]}
      </span>
      <span className="forecast-quality-facts">
        {facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
      </span>
    </div>
  );
}

function PreviewHints({
  forecast,
  formatDate,
}: {
  forecast: ForecastResponse;
  formatDate: FormatDate;
}) {
  const warnings = forecast.warnings;
  const excludedNegative = (forecast.opening_accounts ?? []).filter(
    (account) => !account.included && account.balance_minor < 0,
  );
  const excluded = excludedNegative.reduce((sum, account) => sum + account.balance_minor, 0);
  const excludedNames = excludedNegative.map((account) => account.name);
  const oldest = oldestIncludedBooking(forecast.opening_accounts ?? []);
  return (
    <div className="forecast-hints">
      {excluded < 0 && excludedNames.length > 0 && (
        <div className="forecast-hint forecast-hint--watch">
          <strong>Nicht einbezogen: {eur(excluded)}</strong> auf {excludedNames.join(", ")} — diese
          Salden fehlen im Verlauf.
        </div>
      )}
      {warnings.map((warning) => (
        <div
          key={warning.code}
          className={`forecast-hint ${warning.level !== "info" ? "forecast-hint--watch" : ""}`}
        >
          <strong>{WARNING_LABELS[warning.code] ?? warning.code}</strong>
          {warning.code === "stale_account_data" && oldest
            ? ` — ältester Kontostand vom ${formatDate(oldest)}`
            : ""}
          {warning.code === "below_zero" && forecast.metrics.first_negative_on
            ? ` — ab ${formatDate(forecast.metrics.first_negative_on)} im gesamten Rechenhorizont`
            : ""}
          {warning.code === "below_buffer" && forecast.metrics.first_below_buffer_on
            ? ` — ab ${formatDate(forecast.metrics.first_below_buffer_on)} im gesamten Rechenhorizont`
            : ""}
          {warning.code === "income_below_booked" && (
            <>
              {" "}
              — <Link to="/fixkosten?richtung=einnahmen">Einnahmen prüfen</Link>
            </>
          )}
          {warning.code === "no_variable_basis" && (
            <>
              {" "}
              — <Link to="/budget">Budget anlegen</Link>
            </>
          )}
          {warning.code === "stale_account_data" && (
            <>
              {" "}
              — <Link to="/importe">Umsätze importieren</Link>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

function BasisList({
  forecast,
  formatDate,
}: {
  forecast: ForecastResponse;
  formatDate: FormatDate;
}) {
  const q = forecast.quality;
  const m = forecast.metrics;
  const rows: [string, string][] = [
    [`Startsaldo am ${formatDate(forecast.as_of)}`, eur(forecast.opening_liquidity_minor)],
    [`Einnahmen (${q.income_count} Verträge)`, `${eur(m.income_monthly_minor)} / Monat`],
    [`Fixkosten (${q.contract_count} Verträge)`, `${eur(m.fixed_monthly_minor)} / Monat`],
    [
      `Variable Ausgaben (${q.variable_basis === "history" ? "Historie" : q.variable_basis === "budget" ? "Budget" : "Budget & Historie"})`,
      `${eur(m.variable_monthly_minor)} / Monat`,
    ],
    ["Sicherheitspuffer", eur(forecast.safety_buffer_minor)],
    ["Gebundene Rücklagen (nicht abgezogen)", eur(forecast.bound_reserve_minor)],
    [
      "Reserve ohne Einnahmen (bezogen auf Fixkosten)",
      `${m.reserve_without_income_months.toFixed(1).replace(".", ",")} Monate`,
    ],
    ["Sparquote", `${m.savings_rate_percent.toFixed(1).replace(".", ",")} %`],
    ["Berechnungshorizont", `${forecast.horizon_months} Monate`],
  ];
  return (
    <dl className="forecast-preview-detail-list">
      {rows.map(([label, value]) => (
        <DetailRow key={label} label={label} value={value} />
      ))}
    </dl>
  );
}
