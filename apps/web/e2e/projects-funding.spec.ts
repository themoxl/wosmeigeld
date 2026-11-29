import { test, expect } from "./fixtures/household-fixture";

// Ergaenzt projects.spec.ts um die Foerderung: Foerderprofil
// pflegen, Foerdercheck laufen lassen, mindestens ein Treffer mit
// Status-Badge. Der Hausbau-Vorlage-Standardtyp "home_build" plus
// Standardland "DE" (major_projects.country_code default, 0001_schema.sql)
// matcht deterministisch das KfW-Wohneigentumsprogramm (124) - dessen
// einzige Bedingung ist Selbstnutzung (0001_schema.sql, ~Zeile 2118), ohne
// Einkommens- oder Regionsabhaengigkeit.
test.describe("Vorhaben Foerderung", () => {
  test("Foerderprofil speichern, Foerdercheck liefert Treffer mit Status", async ({ page }) => {
    await page.goto("/vorhaben");
    await page.getByRole("button", { name: "+ Vorhaben" }).click();
    const wizard = page.getByRole("dialog", { name: "Neues Vorhaben" });
    await wizard.getByLabel("Name *").fill("E2E Foerderung Musterstrasse");
    await wizard.getByRole("button", { name: "Anlegen" }).click();
    await expect(page.getByRole("heading", { name: "E2E Foerderung Musterstrasse" })).toBeVisible();

    await page.getByRole("link", { name: "Fördercheck ↗", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Förderprofil" })).toBeVisible();

    // --- 1. Foerderprofil pflegen -------------------------------------------
    await page.getByRole("button", { name: "Profil ergänzen" }).click();
    const profile = page.getByRole("dialog", { name: "Förderprofil" });
    await profile.getByLabel("Jahreshaushaltseinkommen (€)").fill("80000");
    await profile.getByLabel("Anzahl Kinder im Haushalt").fill("2");
    await profile.getByLabel("Immobilie wird nach Erwerb/Bau selbst genutzt").selectOption("yes");
    await profile.getByLabel("Geplantes Antragsdatum").fill("2026-08-10");

    await Promise.all([
      page.waitForResponse(
        (response) => response.url().includes("/eligibility-profile") && response.ok(),
      ),
      page.getByRole("button", { name: "Profil speichern" }).click(),
    ]);

    // --- 2. Foerdercheck ausfuehren ------------------------------------------
    await Promise.all([
      page.waitForResponse(
        (response) => response.url().includes("/funding-check") && response.ok(),
      ),
      page.getByRole("button", { name: "Förderung prüfen" }).click(),
    ]);

    // --- 3. Mindestens ein Treffer mit Status-Badge -------------------------
    const kfwRow = page
      .getByRole("list", { name: "Fördercheck Ergebnisse" })
      .getByRole("listitem")
      .filter({ hasText: "KfW-Wohneigentumsprogramm (124)" });
    await expect(kfwRow).toBeVisible();
    await expect(kfwRow.locator("span.status-badge")).toHaveText("Förderfähig");
    await expect(kfwRow.getByText("100.000,00 €")).toBeVisible();

    // Das Ergebnis bleibt ein Prüfstand und erzeugt nicht automatisch eine Quelle.
    await kfwRow.getByRole("button", { name: /KfW-Wohneigentumsprogramm/ }).click();
    const detail = page.getByRole("dialog", { name: "KfW-Wohneigentumsprogramm (124)" });
    await expect(detail.getByText("Geschätzter Rahmen")).toBeVisible();
    await expect(detail.getByRole("link", { name: "Zur Finanzierung" })).toBeVisible();
  });
});
