import { randomUUID } from "node:crypto";
import { test, expect } from "./fixtures/household-fixture";

test.describe("Buchung anlegen", () => {
  // "seeded" wird nicht direkt gelesen, laeuft aber automatisch: die
  // ueberschriebene storageState-Fixture (household-fixture.ts) haengt von
  // ihr ab, und "page" haengt wiederum von storageState ab.
  test("neue Buchung erscheint nach dem Anlegen in der Liste", async ({ page }) => {
    const marker = `e2e-create-${randomUUID()}`;
    const todayIso = new Date().toISOString().slice(0, 10);

    await page.goto("/buchungen");

    await page.getByRole("button", { name: "Neue Buchung" }).click();
    const form = page.getByRole("dialog", { name: "Neue Buchung" });

    await form.getByLabel("Konto").selectOption({ label: "Girokonto" });
    const amount = form.getByRole("textbox", { name: "Betrag", exact: true });
    await expect(amount).toHaveAccessibleDescription("EUR");
    await amount.fill("25,00");
    await form.getByLabel("Notiz (optional)").fill(marker);
    await page.getByRole("button", { name: "Buchung anlegen" }).click();

    await expect(form).toBeHidden();

    const row = page.locator("table.txn-table tbody tr").filter({ hasText: marker });
    await expect(row).toBeVisible();
    // Default-Richtung im Formular ist "Ausgabe" -> negativer Betrag.
    await expect(row).toContainText(/-25,00\s?€/);
    await expect(row).toContainText(todayIso);
  });
});
