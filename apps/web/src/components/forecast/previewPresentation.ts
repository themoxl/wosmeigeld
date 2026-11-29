import { toIsoDateString } from "../../lib/dates";
import type {
  ForecastDay,
  ForecastDayGroup,
  ForecastMonth,
  ForecastResponse,
} from "../../lib/types";

export type PreviewScale = "30" | "90" | "365" | "m12" | "m24";

export const PREVIEW_DAY_SCALES = [
  { value: "30", label: "30 Tage" },
  { value: "90", label: "90 Tage" },
  { value: "365", label: "365 Tage" },
] as const;

export const PREVIEW_MONTH_SCALES = [
  { value: "m12", label: "12 Monate" },
  { value: "m24", label: "24 Monate" },
] as const;

export function parsePreviewScale(value: string | null): PreviewScale {
  return value === "30" || value === "365" || value === "m12" || value === "m24" ? value : "90";
}

export function previewIsDaily(scale: PreviewScale): boolean {
  return !scale.startsWith("m");
}

/** Monatsgrenzen sind reine Kalenderdaten, keine UTC-Zeitpunkte. */
function monthEnd(year: number, month: number): string {
  return toIsoDateString(new Date(year, month, 0, 12));
}

function horizonEnd(asOf: string, months: number): string {
  const start = new Date(`${asOf}T12:00:00`);
  const target = new Date(start.getFullYear(), start.getMonth() + months, 1, 12);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0, 12).getDate();
  target.setDate(Math.min(start.getDate(), lastDay));
  return toIsoDateString(target);
}

export function previewMonthKey(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, "0")}`;
}

export type PreviewMonth = ForecastMonth & {
  key: string;
  startOn: string;
  endOn: string;
  partial: boolean;
  hasNegative: boolean;
};

type PreviewRisk = {
  lowestBalanceMinor: number;
  lowestOn: string;
  firstNegativeOn: string | null;
  firstBelowBufferOn: string | null;
  recoveryOn: string | null;
  daysBelowZero: number;
  daysBelowBuffer: number;
};

function monthRow(
  month: ForecastMonth,
  startOn: string,
  endOn: string,
  hasNegative: boolean,
): PreviewMonth {
  const key = previewMonthKey(month.year, month.month);
  return {
    ...month,
    key,
    startOn,
    endOn,
    partial: startOn !== `${key}-01` || endOn !== monthEnd(month.year, month.month),
    hasNegative,
  };
}

/**
 * Die Tagesansicht fasst nur die bereits serverseitig berechneten Tage
 * zusammen. So endet z. B. ein 90-Tage-Fenster auch in der Monatstabelle
 * am selben Tag wie die Kurve, statt stillschweigend den ganzen Monat zu zeigen.
 */
function monthsFromDays(days: ForecastDay[]): PreviewMonth[] {
  const rows: PreviewMonth[] = [];
  for (const day of days) {
    const key = day.on.slice(0, 7);
    const previous = rows.at(-1);
    let income = 0;
    let fixed = 0;
    for (const flow of day.flows ?? []) {
      if (flow.amount_minor > 0) income += flow.amount_minor;
      else fixed -= flow.amount_minor;
    }
    const sameMonth = previous?.key === key ? previous : undefined;
    const net = income - fixed - day.variable_minor;
    const row = monthRow(
      {
        year: Number(key.slice(0, 4)),
        month: Number(key.slice(5)),
        income_minor: (sameMonth?.income_minor ?? 0) + income,
        fixed_minor: (sameMonth?.fixed_minor ?? 0) + fixed,
        variable_minor: (sameMonth?.variable_minor ?? 0) + day.variable_minor,
        net_minor: (sameMonth?.net_minor ?? 0) + net,
        closing_balance_minor: day.balance_minor,
      },
      sameMonth?.startOn ?? day.on,
      day.on,
      Boolean(sameMonth?.hasNegative) || day.balance_minor < 0,
    );
    if (sameMonth) rows[rows.length - 1] = row;
    else rows.push(row);
  }
  return rows;
}

function riskFromDays(days: ForecastDay[], bufferMinor: number): PreviewRisk | null {
  if (!days.length) return null;
  const lowest = days.reduce((min, day) => (day.balance_minor < min.balance_minor ? day : min));
  const firstNegative = days.find((day) => day.balance_minor < 0);
  const belowBuffer = days.find((day) => day.balance_minor < bufferMinor);
  return {
    lowestBalanceMinor: lowest.balance_minor,
    lowestOn: lowest.on,
    firstNegativeOn: firstNegative?.on ?? null,
    firstBelowBufferOn: belowBuffer?.on ?? null,
    recoveryOn: firstNegative
      ? (days.find((day) => day.on > lowest.on && day.balance_minor >= 0)?.on ?? null)
      : null,
    daysBelowZero: days.filter((day) => day.balance_minor < 0).length,
    daysBelowBuffer: days.filter((day) => day.balance_minor < bufferMinor).length,
  };
}

export function paymentGroups(days: ForecastDay[]): ForecastDayGroup[] {
  // Die separate Upcoming-API rechnet immer ohne den Sparkonten-Schalter.
  // Fälligkeiten, Salden und Tagesdetails kommen deshalb aus derselben Reihe
  // wie der Verlauf. Es werden keine eigenen Kontostände prognostiziert.
  return days.flatMap((day) => {
    const flows = day.flows ?? [];
    if (!flows.length) return [];
    return [
      {
        on: day.on,
        flows,
        total_minor: flows.reduce((sum, flow) => sum + flow.amount_minor, 0),
        balance_after_minor: day.balance_minor,
        is_heavy: day.is_event,
      },
    ];
  });
}

export function buildPreviewView(forecast: ForecastResponse, scale: PreviewScale) {
  const daily = previewIsDaily(scale);
  const days = daily ? forecast.daily.slice(0, Number(scale)) : forecast.daily;
  const m = forecast.metrics;
  const endOn = daily
    ? (days.at(-1)?.on ?? forecast.as_of)
    : horizonEnd(forecast.as_of, forecast.horizon_months);
  const negativeMonths = new Set(
    days.filter((day) => day.balance_minor < 0).map((day) => day.on.slice(0, 7)),
  );
  // Die API liefert bei 24 Monaten Tageswerte für das erste Jahr und exakte
  // Monatswerte sowie den tagesgenauen Befund für den gesamten Horizont.
  const months = daily
    ? monthsFromDays(days)
    : forecast.monthly.map((month) => {
        const key = previewMonthKey(month.year, month.month);
        const start = `${key}-01`;
        const end = monthEnd(month.year, month.month);
        return monthRow(
          month,
          start < forecast.as_of ? forecast.as_of : start,
          end > endOn ? endOn : end,
          month.closing_balance_minor < 0 ||
            negativeMonths.has(key) ||
            m.first_negative_on?.slice(0, 7) === key ||
            (m.lowest_balance_minor < 0 && m.lowest_balance_on.slice(0, 7) === key),
        );
      });
  const risk: PreviewRisk | null = daily
    ? riskFromDays(days, forecast.safety_buffer_minor)
    : {
        lowestBalanceMinor: m.lowest_balance_minor,
        lowestOn: m.lowest_balance_on,
        firstNegativeOn: m.first_negative_on,
        firstBelowBufferOn: m.first_below_buffer_on,
        recoveryOn: m.recovery_on,
        daysBelowZero: m.days_below_zero,
        daysBelowBuffer: m.days_below_buffer,
      };
  const endBalanceMinor = daily
    ? (days.at(-1)?.balance_minor ?? forecast.opening_liquidity_minor)
    : (months.at(-1)?.closing_balance_minor ?? forecast.opening_liquidity_minor);
  const paymentDays = days.slice(0, 90);
  return {
    daily,
    days,
    months,
    endOn,
    endBalanceMinor,
    risk,
    cause: risk?.firstNegativeOn ? forecast.cause : null,
    laterNegativeOn:
      m.first_negative_on && m.first_negative_on > endOn ? m.first_negative_on : null,
    laterBelowBufferOn:
      forecast.safety_buffer_minor > 0 && m.first_below_buffer_on && m.first_below_buffer_on > endOn
        ? m.first_below_buffer_on
        : null,
    payments: paymentGroups(paymentDays),
    paymentDayCount: paymentDays.length,
    paymentEndOn: paymentDays.at(-1)?.on ?? forecast.as_of,
  };
}

export type PreviewView = ReturnType<typeof buildPreviewView>;
