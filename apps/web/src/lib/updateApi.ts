import { apiFetch } from "./api";

// GET /v1/system/update - Versionsnummer und Stand des Update-Dienstes
// (infra/update/). Ohne Update-Dienst ist `dienst` false, und es gibt nur
// die Versionsnummer.

export type UpdateZustand =
  | "aktuell"
  | "verfuegbar"
  | "laeuft"
  | "wartet_auf_entscheidung"
  | "fehlgeschlagen"
  | "nicht_eingerichtet"
  | "aus"
  | "unbekannt";

export interface UpdateRelease {
  version: string | null;
  url: string | null;
  veroeffentlicht_am: string | null;
  notizen: string | null;
}

export interface UpdateLauf {
  von: string | null;
  nach: string | null;
  schritt: string | null;
  seit: string | null;
}

export interface UpdateVerlaufEintrag {
  von: string | null;
  nach: string | null;
  beginn: string | null;
  ende: string | null;
  ergebnis: string | null;
  meldung: string | null;
}

// Die Android-App zur laufenden Server-Version - nur wenn sie am Release
// haengt und der Server genau diese Version schon eingespielt hat.
export interface AndroidApp {
  version: string;
  url: string;
  groesse: number | null;
  sha256: string | null;
}

export interface UpdateStatus {
  version: string;
  dienst: boolean;
  android_app?: AndroidApp | null;
  zustand?: UpdateZustand | null;
  meldung?: string | null;
  modus?: "aus" | "melden" | "automatisch" | null;
  fenster?: string | null;
  geprueft_am?: string | null;
  aktualisiert_am?: string | null;
  neueste?: UpdateRelease | null;
  lauf?: UpdateLauf | null;
  verlauf?: UpdateVerlaufEintrag[];
}

export function getUpdateStatus(token: string): Promise<UpdateStatus> {
  return apiFetch<UpdateStatus>("/v1/system/update", { token });
}
