// GiroCode (EPC-QR-Code, "Zahlen mit Code"): eine SEPA-Überweisung zum
// Abscannen mit der Banking-App. Aufbau nach EPC069-12, Version 002 (BIC
// innerhalb des EWR optional), Zeichensatz 1 = UTF-8.
//
// Zeile für Zeile:
//   BCD | 002 | 1 | SCT | BIC | Name | IBAN | EUR<Betrag> | Zweck-Code |
//   strukturierte Referenz | Verwendungszweck | Hinweis
// Höchstens 331 Byte; Name höchstens 70, Verwendungszweck höchstens 140 Zeichen.

import qrcode from "qrcode-generator";

const NAME_MAX = 70;
const REMITTANCE_MAX = 140;
const PAYLOAD_MAX_BYTES = 331;
const AMOUNT_MAX_MINOR = 99_999_999_999;

export interface GiroCodeInput {
  creditorName: string | null;
  iban: string | null;
  bic: string | null;
  amountMinor: number | null;
  currency: string;
  remittance: string | null;
}

function clean(value: string | null, max: number): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Inhalt des Codes oder null, wenn etwas Nötiges fehlt. */
export function giroCodePayload(input: GiroCodeInput): string | null {
  const name = clean(input.creditorName, NAME_MAX);
  const iban = (input.iban ?? "").replace(/\s/g, "").toUpperCase();
  const amount = input.amountMinor;
  if (!name || !iban || input.currency !== "EUR") return null;
  if (amount === null || amount <= 0 || amount > AMOUNT_MAX_MINOR) return null;
  const euros = `${Math.floor(amount / 100)}.${String(amount % 100).padStart(2, "0")}`;
  const lines = [
    "BCD",
    "002",
    "1",
    "SCT",
    (input.bic ?? "").replace(/\s/g, "").toUpperCase(),
    name,
    iban,
    `EUR${euros}`,
    "",
    "",
    clean(input.remittance, REMITTANCE_MAX),
  ];
  const payload = lines.join("\n");
  return new TextEncoder().encode(payload).length <= PAYLOAD_MAX_BYTES ? payload : null;
}

/** Quadratmatrix des QR-Codes (true = dunkles Modul), Fehlerkorrektur M. */
export function giroCodeMatrix(payload: string): boolean[][] {
  // Ohne UTF-8 kodierte die Bibliothek Umlaute im Namen falsch.
  const utf8 = qrcode.stringToBytesFuncs["UTF-8"];
  if (utf8) qrcode.stringToBytes = utf8;
  const code = qrcode(0, "M");
  code.addData(payload, "Byte");
  code.make();
  const size = code.getModuleCount();
  return Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (_, col) => code.isDark(row, col)),
  );
}
