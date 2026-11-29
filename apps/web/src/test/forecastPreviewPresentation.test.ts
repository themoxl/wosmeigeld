import { describe, expect, it } from "vitest";
import { buildPreviewView, parsePreviewScale } from "../components/forecast/previewPresentation";
import { forecastBalanceOption } from "../components/charts/buildOptions";
import { makeForecastFixture } from "./forecastFixture";

describe("Darstellung der Vorschau", () => {
  it("verwendet für unbekannte Zeiträume die 90-Tage-Ansicht", () => {
    expect(parsePreviewScale("m24")).toBe("m24");
    expect(parsePreviewScale("falsch")).toBe("90");
    expect(parsePreviewScale(null)).toBe("90");
  });

  it("stimmt Teilmonate und Endsaldos exakt mit der angezeigten Tagesreihe ab", () => {
    const forecast = makeForecastFixture();
    const view = buildPreviewView(forecast, "90");
    expect(view.days.length).toBe(90);
    expect(view.endOn).toBe("2026-11-10");
    expect(view.months.map((month) => [month.key, month.partial])).toEqual([
      ["2026-08", true],
      ["2026-09", false],
      ["2026-10", false],
      ["2026-11", true],
    ]);
    let balance = forecast.opening_liquidity_minor;
    for (const month of view.months) {
      expect(month.net_minor).toBe(month.income_minor - month.fixed_minor - month.variable_minor);
      balance += month.net_minor;
      expect(month.closing_balance_minor).toBe(balance);
    }
    expect(balance).toBe(view.endBalanceMinor);
    expect(view.risk?.firstNegativeOn).toBe("2026-10-22");
    expect(view.risk?.lowestBalanceMinor).toBe(-28243);
    expect(view.months.find((month) => month.key === "2026-10")?.hasNegative).toBe(true);
    // Der Monat endet trotzdem wieder positiv: Warnung bleibt erhalten.
    expect(
      view.months.find((month) => month.key === "2026-10")?.closing_balance_minor,
    ).toBeGreaterThan(0);
  });

  it("hält die nächste Zahlung und Warnungen an die gewählte Zeitspanne gebunden", () => {
    const forecast = makeForecastFixture();
    const short = buildPreviewView(forecast, "30");
    expect(short.risk?.firstNegativeOn).toBeNull();
    expect(short.laterNegativeOn).toBe("2026-10-22");
    expect(short.cause).toBeNull();
    expect(short.payments.map((day) => day.on)).toEqual(["2026-08-13"]);

    const longer = buildPreviewView(forecast, "365");
    expect(longer.days).toHaveLength(365);
    expect(longer.paymentDayCount).toBe(90);
    const causeDay = longer.payments.find((day) => day.on === "2026-10-01");
    expect(causeDay?.total_minor).toBe(-150000);
    expect(causeDay?.balance_after_minor).toBe(133398);
  });

  it("benutzt für 12 und 24 Monate die vollständigen serverseitigen Monatswerte", () => {
    for (const horizon of [12, 24] as const) {
      const forecast = makeForecastFixture(horizon);
      const view = buildPreviewView(forecast, horizon === 12 ? "m12" : "m24");
      expect(view.months.length).toBe(horizon + 1); // angebrochener Anfang und Schluss
      expect(view.months.at(-1)?.endOn).toBe(`202${horizon === 12 ? 7 : 8}-08-13`);
      expect(view.endBalanceMinor).toBe(forecast.monthly.at(-1)?.closing_balance_minor);
      expect(view.risk?.lowestBalanceMinor).toBe(forecast.metrics.lowest_balance_minor);
      expect(view.months.map((month) => month.net_minor)).toEqual(
        forecast.monthly.map((month) => month.net_minor),
      );
    }
  });

  it("zeigt den Verlauf unter null und unter Puffer unterschiedlich, ohne doppelte Nulllinie", () => {
    const points = [
      { label: "Heute", balance: 60000 },
      { label: "Morgen", balance: -1000 },
    ];
    const withBuffer = forecastBalanceOption(points, { bufferMinor: 50000 });
    expect(withBuffer.visualMap).toMatchObject({
      dimension: 1,
      pieces: [
        { lt: 0, color: "var(--color-warning)" },
        { gte: 0, lt: 50000, color: "var(--color-highlight)" },
        { gte: 50000, color: "var(--color-positive)" },
      ],
    });
    const withoutBuffer = forecastBalanceOption(points, { bufferMinor: 0 });
    expect(withoutBuffer.visualMap).toMatchObject({
      pieces: [
        { gte: -1001, lt: 0, color: "var(--color-warning)" },
        { gte: 0, lte: 60001, color: "var(--color-positive)" },
      ],
    });
    expect(withoutBuffer.series).toMatchObject([
      { showAllSymbol: true, markLine: { data: [{ yAxis: 0 }] } },
    ]);
  });
});
