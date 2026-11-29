import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import react from "@vitejs/plugin-react";
import { build } from "vite";

// Die Vorschau wird aus dem echten React-Code gebündelt. Anders als bei einem
// reinen CSS/HTML-Nachbau testen wir so auch Chart, Zeitzonendaten und Dialoge.
// Kein Backend und keine Benutzerkonten nötig (auch offline ausführbar).
test.describe.configure({ mode: "default" });
let script: string;
let style: string;

test.beforeAll(async () => {
  const result = await build({
    configFile: false,
    root: process.cwd(),
    logLevel: "error",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      lib: {
        entry: path.resolve(process.cwd(), "e2e/fixtures/forecast-preview.tsx"),
        name: "ForecastPreviewFixture",
        formats: ["iife"],
      },
      cssCodeSplit: false,
    },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!bundle || !("output" in bundle))
    throw new Error("Vorschau-Testbundle konnte nicht erstellt werden");
  const chunk = bundle.output.find((item) => item.type === "chunk");
  if (!chunk || chunk.type !== "chunk") throw new Error("Kein JavaScript im Vorschau-Testbundle");
  script = chunk.code;
  style = bundle.output
    .flatMap((item) =>
      item.type === "asset" && item.fileName.endsWith(".css")
        ? [
            typeof item.source === "string"
              ? item.source
              : Buffer.from(item.source).toString("utf8"),
          ]
        : [],
    )
    .join("\n");
});

async function mountPreview(page: Page, period: string, light = false, starTheme = false) {
  const design = starTheme ? "sternenlicht" : light ? "haushaltsbuch" : "klassisch-dunkel";
  const theme = light ? "light" : "dark";
  const themeAttributes = starTheme
    ? 'data-design-herkunft="kasten" data-design-art="dunkel" data-buffer="zero"'
    : "";
  await page.setContent(
    `<!doctype html><html lang="de" data-design="${design}" data-theme="${theme}" data-period="${period}" ${themeAttributes}><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>`,
  );
  if (starTheme)
    await page.addStyleTag({
      path: path.resolve(process.cwd(), "public/designkasten/designs.css"),
    });
  await page.addStyleTag({ content: style });
  await page.addScriptTag({ content: script });
}

for (const width of [1440, 1280, 390]) {
  test(`Vorschau: Januar und alle Beträge sind bei ${width}px lesbar`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await mountPreview(page, "m12", width === 1280);
    const months = page.getByTestId("forecast-months");
    const january = months.getByRole("button", { name: /Januar 2027/ });
    await expect(january).toBeVisible();
    const monthTable = months.getByRole("table");
    await expect(monthTable).toHaveCSS("display", width === 390 ? "block" : "table");
    await expect(january.locator("span").first()).toHaveCSS("white-space", "nowrap");
    await expect
      .poll(() => months.evaluate((region) => region.scrollWidth - region.clientWidth))
      .toBeLessThanOrEqual(1);
    const geometry = await january.evaluate((button) => {
      const label = button.firstElementChild!;
      const row = button.closest("tr")!;
      const end = row.lastElementChild!;
      const region = row.closest(".forecast-preview-month-region")!;
      const endRect = end.getBoundingClientRect();
      const regionRect = region.getBoundingClientRect();
      const labelRect = label.getBoundingClientRect();
      const style = getComputedStyle(label);
      return {
        labelFits: labelRect.width <= button.getBoundingClientRect().width + 1,
        oneLine: labelRect.height <= parseFloat(style.lineHeight) + 2,
        endFits: endRect.right <= regionRect.right + 1 && endRect.left >= regionRect.left - 1,
      };
    });
    expect(geometry).toEqual({ labelFits: true, oneLine: true, endFits: true });
    expect(
      await page
        .locator(".app-content")
        .evaluate((content) => content.scrollWidth - content.clientWidth),
    ).toBeLessThanOrEqual(1);
    await january.click();
    const detail = page.getByRole("dialog", { name: "Januar 2027" });
    await expect(detail.getByText("Endstand")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(detail).toBeHidden();
    await expect(page.getByRole("button", { name: "12 Monate" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.getByRole("button", { name: "90 Tage" }).click();
    await expect(page.getByTestId("forecast-verdict")).toContainText("22.10.2026");
    await expect(page.locator(".forecast-preview-chart canvas").first()).toBeVisible();
    await page
      .getByTestId("forecast-preview")
      .screenshot({ path: testInfo.outputPath(`vorschau-${width}.png`) });
  });
}

test("Diagrammtabelle zeigt auch in der Monatsansicht alle Werte; Zahlungen behalten den Zeitraum", async ({
  page,
}) => {
  await mountPreview(page, "m24");
  await page.getByRole("button", { name: "Als Tabelle anzeigen" }).click();
  const balances = page.getByRole("region", { name: "Kontostand als Tabelle" });
  await expect(balances.getByRole("row")).toHaveCount(26);
  await balances.getByRole("button", { name: "August 2028" }).click();
  await expect(page.getByRole("dialog", { name: "August 2028" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page
    .getByTestId("forecast-upcoming")
    .getByRole("button", { name: /01\.10\./ })
    .click();
  const day = page.getByRole("dialog", { name: "Tagesdetails · 01.10.2026" });
  await expect(day.getByText("1.333,98 €")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("checkbox", { name: "Sparkonten einbeziehen" }).check();
  await expect(
    page.getByTestId("forecast-upcoming").getByRole("button", { name: /01\.10\./ }),
  ).toContainText("9.733,98 €");
  await expect(page.getByRole("button", { name: "24 Monate" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("Tageskurve zeigt beim Überfahren den datierten Kontostand in Euro", async ({ page }) => {
  await mountPreview(page, "90");
  const chart = page.locator(".forecast-preview-chart .chart-canvas");
  await expect(chart.locator("canvas").first()).toBeVisible();
  await chart.scrollIntoViewIfNeeded();
  const box = await chart.boundingBox();
  expect(box).not.toBeNull();
  await chart.hover({ position: { x: Math.floor(box!.width * 0.5), y: 100 } });
  await expect(chart).toContainText(/\d{2}\.\d{2}\.2026/);
  await expect(chart).toContainText(/Kontostand/);
  await expect(chart).toContainText(/\d+,\d{2}\s*€/);
  await expect(chart).not.toContainText("NaN");
});

test("Kontostandslinie bleibt im Sternenlicht-Design ohne Sicherheitspuffer sichtbar", async ({
  page,
}, testInfo) => {
  await mountPreview(page, "90", false, true);
  const chart = page.locator(".forecast-preview-chart .chart-canvas");
  await expect(chart.locator("canvas").first()).toBeVisible();
  // Ein Canvas mit Achsen/Raster allein reicht nicht: prüfe, dass die
  // eigentliche Linie über einen wesentlichen Teil der X-Achse gezeichnet ist.
  await expect
    .poll(() =>
      chart.evaluate((container) => {
        const canvases = Array.from(container.querySelectorAll("canvas"));
        const probe = document.createElement("canvas");
        probe.width = 1;
        probe.height = 1;
        const context = probe.getContext("2d")!;
        context.fillStyle = getComputedStyle(document.documentElement)
          .getPropertyValue("--color-positive")
          .trim();
        context.fillRect(0, 0, 1, 1);
        const color = context.getImageData(0, 0, 1, 1).data;
        return Math.max(
          0,
          ...canvases.map((canvas) => {
            const data = canvas
              .getContext("2d")!
              .getImageData(0, 0, canvas.width, canvas.height).data;
            const coloredColumns = new Set<number>();
            for (let i = 0; i < data.length; i += 4) {
              if (
                data[i + 3]! > 180 &&
                Math.abs(data[i]! - color[0]!) < 20 &&
                Math.abs(data[i + 1]! - color[1]!) < 20 &&
                Math.abs(data[i + 2]! - color[2]!) < 20
              ) {
                coloredColumns.add((i / 4) % canvas.width);
              }
            }
            return coloredColumns.size / canvas.width;
          }),
        );
      }),
    )
    .toBeGreaterThan(0.3);
  await page
    .locator(".forecast-preview-chart")
    .screenshot({ path: testInfo.outputPath("sternenlicht-ohne-puffer.png") });

  // Der 01.10. liegt absichtlich zwischen zwei beschrifteten Achsenticks.
  // Sein Punkt darf deshalb nicht verschwinden und muss die Tagesdetails öffnen.
  await chart.scrollIntoViewIfNeeded();
  const point = await page.evaluate(
    () =>
      (
        window as Window & {
          forecastFixturePixel?: (date: string, balance: number) => { x: number; y: number } | null;
        }
      ).forecastFixturePixel?.("01.10.2026", 133398) ?? null,
  );
  expect(point).not.toBeNull();
  await page.mouse.move(point!.x, point!.y);
  await expect(chart).toContainText("Zahlungen (netto)");
  await expect(chart).toContainText("-1.500,00 €");
  await page.mouse.click(point!.x, point!.y);
  const detail = page.getByRole("dialog", { name: "Tagesdetails · 01.10.2026" });
  await expect(detail.getByText("KFZ-Versicherung")).toBeVisible();
  await expect(detail.getByText("1.333,98 €")).toBeVisible();
});
