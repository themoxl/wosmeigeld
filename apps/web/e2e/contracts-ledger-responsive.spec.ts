import path from "node:path";
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

// Diese Darstellungsprüfung braucht keine laufende API. Interaktionen und
// korrekte Betragsberechnungen deckt ContractsPage.test.tsx mit echten
// React-Komponenten ab; hier geht es um Breiten, Zeilenhöhe und Umbrüche.
async function mountLedger(page: Page) {
  const rows = Array.from(
    { length: 16 },
    (_, index) => `
    <tr class="txn-tr contracts-ledger-row">
      <td class="txn-td txn-td--select contracts-ledger-select"><input type="checkbox" aria-label="Vertrag ${index + 1} auswählen"></td>
      <td class="txn-td contracts-ledger-name" data-label="Vertrag">
        <button class="cell-button"><span class="txn-payee">Muster Lebensversicherung auf Gegenseitigkeit ${index + 1}</span></button>
        <div class="contracts-ledger-meta"><span class="category-picker-dot" style="background-color:#32a9ad"></span><span class="txn-note">Berufsunfähigkeit, Unfall und Lebensversicherung · Langname des Anbieters</span></div>
      </td>
      <td class="txn-td contracts-ledger-due" data-label="Nächste Zahlung"><span class="contracts-ledger-date">01.12.2026</span><span class="txn-note contracts-ledger-secondary">Jährlich · 1.452,60 €</span></td>
      <td class="txn-td contracts-ledger-hints" data-label="Hinweise">${index === 1 ? '<span class="status-badge status-badge--warning">Zahlung ausgeblieben</span>' : ""}</td>
      <td class="txn-td txn-td--amount contracts-ledger-amount transaction-amount--negative" data-label="Pro Monat">-121,05 €</td>
      <td class="txn-td contracts-ledger-actions" data-label="Aktionen"><button class="icon-btn" aria-label="Weitere Aktionen">…</button></td>
    </tr>`,
  ).join("");

  await page.setContent(`
    <html data-design="klassisch-dunkel"><head><style>
      :root {
        --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px; --space-5: 20px;
        --radius-sm: 3px; --radius-md: 5px;
        --font-ui: Arial, sans-serif; --font-mono: monospace; --font-heading: Georgia, serif;
      }
      .test-shell { margin-left: 230px; padding: 24px; }
      @media (max-width: 1000px) { .test-shell { margin-left: 0; padding: 12px; } }
    </style></head><body><main class="test-shell"><section class="page contracts-page">
      <div class="contracts-cockpit"><div class="contracts-overview-metrics">
        <div class="contracts-kpi"><span class="metric-label">Einnahmen / Monat</span><strong class="contracts-kpi-value">7.000,00 €</strong><span class="txn-note">84.000,00 € / Jahr</span></div>
        <div class="contracts-kpi"><span class="metric-label">Fixkosten / Monat</span><strong class="contracts-kpi-value">3.150,00 €</strong><span class="txn-note">37.800,00 € / Jahr</span></div>
        <div class="contracts-kpi"><span class="metric-label">Vertragssaldo / Monat</span><strong class="contracts-kpi-value">3.850,00 €</strong><span class="txn-note">Vor variablen Ausgaben</span></div>
        <div class="contracts-kpi"><span class="metric-label">Fixkostenquote</span><strong class="contracts-kpi-value">45 %</strong><div class="contracts-ratio-track"><span style="width:45%"></span></div><span class="txn-note">Anteil an Vertragseinnahmen</span></div>
      </div><div class="contracts-insights"><button class="contracts-insight">1 mit ausgebliebener Zahlung →</button><button class="contracts-insight contracts-insight--link">Top 3: 42 % der aktiven Fixkosten ↓</button></div></div>
      <div class="contracts-toolbar"><div class="filter-tabs"><button class="filter-tab filter-tab--active">Aktiv</button><button class="filter-tab">Auslaufend</button><button class="filter-tab">Beendet</button><button class="filter-tab">Alle</button></div><input class="form-input" type="search" placeholder="Verträge suchen"><label class="contracts-filter"><select class="form-input"><option>Alle Kategorien</option></select></label><label class="contracts-filter"><select class="form-input"><option>Nächste Fälligkeit</option></select></label></div>
      <div class="txn-table-wrapper contracts-ledger-wrap"><table class="txn-table contracts-ledger-table"><thead><tr>
        <th class="txn-th txn-th--select"></th><th class="txn-th">Vertrag / Kategorie</th><th class="txn-th contracts-ledger-due">Nächste Zahlung</th><th class="txn-th contracts-ledger-hints">Hinweise</th><th class="txn-th txn-th--amount contracts-ledger-amount">Pro Monat</th><th class="txn-th contracts-ledger-actions"></th>
      </tr></thead><tbody><tr class="contracts-ledger-group"><td class="txn-td" colspan="6"><button class="contracts-group-toggle"><span>▾</span><span class="contracts-group-name">Gesundheit, Versicherung &amp; Vorsorge</span><small>16 Verträge</small><strong>-1.936,80 €</strong></button></td></tr>${rows}</tbody></table></div>
    </section></main></body></html>`);

  for (const file of ["src/styles/global.css", "src/pages/contractsSidePanel.css"]) {
    await page.addStyleTag({ content: readFileSync(path.resolve(process.cwd(), file), "utf8") });
  }
}

for (const width of [1440, 1280, 768, 390]) {
  test(`Vertragsledger bleibt bei ${width}px kompakt und ohne horizontalen Überlauf`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await mountLedger(page);

    const row = page.locator(".contracts-ledger-row").first();
    const name = row.locator(".txn-payee");
    const amount = row.locator(".contracts-ledger-amount");
    const actions = row.locator(".contracts-ledger-actions");
    await expect(name).toHaveCSS("text-overflow", "ellipsis");
    await expect(amount).toBeVisible();
    await expect(actions).toBeVisible();
    const box = await row.boundingBox();
    expect(box?.height).toBeLessThanOrEqual(width > 1100 ? 64 : 85);

    const widths = await page.evaluate(() => {
      const wrapper = document.querySelector(".contracts-ledger-wrap")!;
      return {
        document: document.documentElement.scrollWidth,
        wrapper: wrapper.clientWidth,
        scroll: wrapper.scrollWidth,
      };
    });
    expect(widths.document).toBeLessThanOrEqual(width + 2);
    expect(widths.scroll).toBeLessThanOrEqual(widths.wrapper + 2);
  });
}
