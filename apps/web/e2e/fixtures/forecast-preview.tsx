import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { getInstanceByDom } from "echarts/core";
import { ForecastPreview } from "../../src/components/forecast/ForecastPreview";
import {
  parsePreviewScale,
  type PreviewScale,
} from "../../src/components/forecast/previewPresentation";
import { formatDate } from "../../src/lib/dates";
import { applyLayoutTokens } from "../../src/styles/theme";
import { makeForecastFixture } from "../../src/test/forecastFixture";
import "../../src/styles/global.css";
import "../../src/pages/forecast.css";

// Isolierter Layout-Test mit fiktiven Werten, ohne Supabase, API oder Datenbank.
const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") {
  document.documentElement.dataset.design = "haushaltsbuch";
  document.documentElement.dataset.theme = "light";
}
applyLayoutTokens(document.documentElement);

// Test-only: Klickkoordinaten eines echten Datenpunkts aus dem Diagramm
// ermitteln, unabhängig von Breite, Schrift und Datumsbeschriftungen.
Object.assign(window, {
  forecastFixturePixel: (date: string, balance: number) => {
    const element = document.querySelector<HTMLDivElement>(".forecast-preview-chart .chart-canvas");
    if (!element) return null;
    const position = getInstanceByDom(element)?.convertToPixel({ seriesIndex: 0 }, [date, balance]);
    if (!Array.isArray(position)) return null;
    const bounds = element.getBoundingClientRect();
    return { x: bounds.left + position[0], y: bounds.top + position[1] };
  },
});

export function PreviewFixture() {
  const [scale, setScale] = useState<PreviewScale>(() =>
    parsePreviewScale(params.get("zeitraum") ?? document.documentElement.dataset.period ?? null),
  );
  const [savings, setSavings] = useState(false);
  const buffer = document.documentElement.dataset.buffer === "zero" ? 0 : 50000;
  const forecast = useMemo(
    () => makeForecastFixture(scale === "m12" ? 12 : 24, savings, "day", buffer),
    [scale, savings, buffer],
  );
  return (
    <MemoryRouter>
      <div className="app-shell">
        <aside className="sidebar" aria-hidden="true">
          Finanzplaner · Testdaten
        </aside>
        <main className="app-content">
          <section className="page forecast-preview-page">
            <div className="page-header">
              <div>
                <h1 className="page-heading">Vorschau</h1>
                <p className="placeholder-note">Stand {formatDate(forecast.as_of, "de")}</p>
              </div>
            </div>
            <div
              className="filter-tabs"
              role="tablist"
              aria-label="Vorschau"
              style={{ margin: "var(--space-2) 0 var(--space-3)" }}
            >
              <button role="tab" aria-selected="true" className="filter-tab filter-tab--active">
                Vorschau
              </button>
              <button role="tab" aria-selected="false" className="filter-tab">
                Was wäre wenn
              </button>
            </div>
            <ForecastPreview
              forecast={forecast}
              loading={false}
              refreshing={false}
              scale={scale}
              onScale={setScale}
              includeSavings={savings}
              onIncludeSavings={setSavings}
              onRetry={() => undefined}
              onSimulate={() => undefined}
              formatDate={(value) => formatDate(value, "de")}
            />
          </section>
        </main>
        <div id="workspace-detail-panel" className="app-detail-slot" />
      </div>
    </MemoryRouter>
  );
}

createRoot(document.getElementById("root")!).render(<PreviewFixture />);
