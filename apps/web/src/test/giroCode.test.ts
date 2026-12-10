import { describe, expect, it } from "vitest";
import { giroCodeMatrix, giroCodePayload } from "../lib/giroCode";

const base = {
  creditorName: "Gemeinde Musterstadt",
  iban: "DE89 3704 0044 0532 0130 00",
  bic: "COBADEFFXXX",
  amountMinor: 3000,
  currency: "EUR",
  remittance: "Kassenzeichen 1024",
};

describe("GiroCode", () => {
  it("baut den EPC-Inhalt Zeile für Zeile", () => {
    expect(giroCodePayload(base)).toBe(
      [
        "BCD",
        "002",
        "1",
        "SCT",
        "COBADEFFXXX",
        "Gemeinde Musterstadt",
        "DE89370400440532013000",
        "EUR30.00",
        "",
        "",
        "Kassenzeichen 1024",
      ].join("\n"),
    );
  });

  it("schreibt Cent korrekt und lässt die BIC weg, wenn sie fehlt", () => {
    const payload = giroCodePayload({ ...base, bic: null, amountMinor: 8905 });
    expect(payload?.split("\n")[4]).toBe("");
    expect(payload?.split("\n")[7]).toBe("EUR89.05");
  });

  it("gibt ohne Name, IBAN, Betrag oder bei Fremdwährung keinen Code", () => {
    expect(giroCodePayload({ ...base, creditorName: null })).toBeNull();
    expect(giroCodePayload({ ...base, iban: null })).toBeNull();
    expect(giroCodePayload({ ...base, amountMinor: null })).toBeNull();
    expect(giroCodePayload({ ...base, currency: "CHF" })).toBeNull();
  });

  it("erzeugt eine quadratische Matrix, auch mit Umlauten", () => {
    const payload = giroCodePayload({ ...base, creditorName: "Stadtwerke Fürth" });
    const matrix = giroCodeMatrix(payload as string);
    expect(matrix.length).toBeGreaterThanOrEqual(21);
    expect(matrix.every((row) => row.length === matrix.length)).toBe(true);
  });
});
