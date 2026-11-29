import { toIsoDateString } from "../lib/dates";
import type {
  ForecastDay,
  ForecastFlow,
  ForecastGranularity,
  ForecastMonth,
  ForecastResponse,
  ForecastWarning,
} from "../lib/types";

/** Fiktiver, aber rechnerisch zusammenhängender Verlauf für UI-Tests.
 * Der größte Abfluss (01.10.) liegt vor dem ersten Minustag (22.10.).
 */
export function makeForecastFixture(
  horizonMonths = 24,
  includeSavings = false,
  granularity: ForecastGranularity = "day",
  safetyBufferMinor = 50000,
): ForecastResponse {
  const start = new Date(2026, 7, 13, 12);
  const end = new Date(2026, 7 + horizonMonths, 13, 12);
  const detailedUntil = new Date(2027, 7, 13, 12);
  const opening = 110000 + (includeSavings ? 840000 : 0);
  const buffer = safetyBufferMinor;
  const variable = 5032;
  const days: ForecastDay[] = [];
  const monthly = new Map<string, ForecastMonth>();
  let balance = opening;
  const flow = (label: string, amount_minor: number, source_id: string): ForecastFlow => ({
    label,
    amount_minor,
    source_kind: "contract",
    source_id,
  });
  for (
    let cursor = start;
    cursor <= end;
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1, 12)
  ) {
    const on = toIsoDateString(cursor);
    const flows: ForecastFlow[] = [];
    if (on === "2026-08-13") flows.push(flow("Gehalt", 250000, "c3"));
    if (on === "2026-09-30") flows.push(flow("Gehalt", 174998, "c3"));
    if (on === "2026-10-01") {
      flows.push(flow("Miete", -100000, "c1"), flow("KFZ-Versicherung", -50000, "c2"));
    }
    if (on === "2026-10-22") flows.push(flow("Nebenkosten", -30809, "c4"));
    if (on === "2026-10-28") flows.push(flow("Gehalt", 300000, "c3"));
    if (on >= "2026-11-01") {
      if (cursor.getDate() === 1) flows.push(flow("Miete", -150000, "c1"));
      if (cursor.getDate() === 5) flows.push(flow("Gehalt", 350000, "c3"));
    }
    const income = flows
      .filter((item) => item.amount_minor > 0)
      .reduce((sum, item) => sum + item.amount_minor, 0);
    const fixed = flows
      .filter((item) => item.amount_minor < 0)
      .reduce((sum, item) => sum - item.amount_minor, 0);
    const net = income - fixed - variable;
    const openingBalance = balance;
    balance += net;
    days.push({
      on,
      opening_balance_minor: openingBalance,
      balance_minor: balance,
      variable_minor: variable,
      is_event: Math.abs(income - fixed) >= 25_000,
      flows,
    });
    const key = on.slice(0, 7);
    const month = monthly.get(key);
    monthly.set(key, {
      year: cursor.getFullYear(),
      month: cursor.getMonth() + 1,
      income_minor: (month?.income_minor ?? 0) + income,
      fixed_minor: (month?.fixed_minor ?? 0) + fixed,
      variable_minor: (month?.variable_minor ?? 0) + variable,
      net_minor: (month?.net_minor ?? 0) + net,
      closing_balance_minor: balance,
    });
  }
  const lowest = days.reduce((a, b) => (a.balance_minor <= b.balance_minor ? a : b));
  const firstNegative = days.find((day) => day.balance_minor < 0);
  const firstBelowBuffer = days.find((day) => day.balance_minor < buffer);
  const cause = firstNegative ? days.find((day) => day.on === "2026-10-01") : undefined;
  const warnings: ForecastWarning[] = [
    { code: "variable_from_history", level: "info", context: {} },
  ];
  if (firstNegative) warnings.push({ code: "below_zero", level: "critical", context: {} });
  if (firstBelowBuffer) warnings.push({ code: "below_buffer", level: "watch", context: {} });
  const balanceAfter = (months: number) =>
    days.find((day) => day.on === toIsoDateString(new Date(2026, 7 + months, 13, 12)))
      ?.balance_minor ?? days.at(-1)!.balance_minor;
  return {
    as_of: "2026-08-13",
    horizon_months: horizonMonths,
    granularity,
    opening_liquidity_minor: opening,
    opening_accounts: [
      {
        account_id: "acc-1",
        name: "Girokonto",
        account_type: "checking",
        included: true,
        balance_minor: 110000,
        last_booking_on: "2026-08-12",
        reason: "heuristic",
      },
      {
        account_id: "acc-2",
        name: "Tagesgeld",
        account_type: "savings",
        included: includeSavings,
        balance_minor: 840000,
        last_booking_on: "2026-08-12",
        reason: "explicit",
      },
    ],
    bound_reserve_minor: 34000,
    safety_buffer_minor: buffer,
    daily:
      granularity === "day" ? days.filter((day) => day.on <= toIsoDateString(detailedUntil)) : [],
    monthly: [...monthly.values()],
    metrics: {
      lowest_balance_minor: lowest.balance_minor,
      lowest_balance_on: lowest.on,
      first_negative_on: firstNegative?.on ?? null,
      first_below_buffer_on: firstBelowBuffer?.on ?? null,
      recovery_on: firstNegative
        ? (days.find((day) => day.on > lowest.on && day.balance_minor >= 0)?.on ?? null)
        : null,
      days_below_zero: days.filter((day) => day.balance_minor < 0).length,
      days_below_buffer: days.filter((day) => day.balance_minor < buffer).length,
      needed_against_negative_minor: Math.max(0, -lowest.balance_minor),
      needed_for_buffer_minor: Math.max(0, buffer - lowest.balance_minor),
      average_monthly_surplus_minor: 45000,
      income_monthly_minor: 351000,
      fixed_monthly_minor: 150000,
      variable_monthly_minor: 156000,
      savings_rate_percent: 12.8,
      fixed_cost_ratio_percent: 42.7,
      reserve_without_income_months: 0.73,
      balance_in_3_months_minor: balanceAfter(3),
      balance_in_6_months_minor: balanceAfter(6),
      balance_in_12_months_minor: balanceAfter(12),
      balance_in_24_months_minor: balanceAfter(24),
    },
    cause: cause ? { on: cause.on, total_minor: -150000, flows: cause.flows ?? [] } : null,
    warnings,
    quality: {
      level: "limited",
      last_booking_on: "2026-08-12",
      contract_count: 11,
      income_count: 2,
      variable_basis: "history",
      excluded_account_names: includeSavings ? [] : ["Tagesgeld"],
      contracts_ending_in_horizon: 0,
    },
  };
}
