import type {
  BankConnection,
  BankConnectionStatus,
  BankFetchRun,
  BankFetchRunStatus,
  BankProvider,
} from "../../lib/types";

export const CONNECTION_STATUS_BADGE: Record<
  BankConnectionStatus,
  { label: string; modifier: string }
> = {
  active: { label: "Aktiv", modifier: "positive" },
  needs_setup: { label: "Einrichtung läuft", modifier: "highlight" },
  pin_invalid: { label: "PIN abgelehnt", modifier: "error" },
  locked: { label: "Gesperrt", modifier: "error" },
};

/**
 * Bei finanzblick ist das Geheimnis das Passwort des buhl:Kontos, keine
 * Bank-PIN - "PIN" wuerde dort zur falschen Eingabe verleiten.
 */
export function usesPassword(provider: BankProvider): boolean {
  return provider === "finanzblick";
}

/** Zweite Zeile der Karte: woher die Umsaetze kommen. */
export function connectionDetails(connection: BankConnection): string {
  if (connection.provider === "finanzblick") return "über finanzblick";
  return [
    "FinTS",
    connection.bank_code ? `BLZ ${connection.bank_code}` : null,
    connection.tan_mechanism_name,
    connection.tan_medium,
  ]
    .filter(Boolean)
    .join(" · ");
}

// Schritte, in denen der Owner am Zug ist und nicht der Verarbeitungsdienst -
// "Einrichtung läuft" hiesse dort, man muesse nur warten.
const OWNER_STEPS = new Set(["choose_tan", "choose_medium", "map_accounts"]);

export function connectionBadge(connection: BankConnection): { label: string; modifier: string } {
  if (connection.status !== "pin_invalid" && connection.status !== "locked") {
    if (OWNER_STEPS.has(connection.setup_step) && !connection.latest_run?.is_active) {
      return { label: "Einrichtung offen", modifier: "warning" };
    }
  }
  if (connection.status === "pin_invalid" && usesPassword(connection.provider)) {
    return { label: "Passwort abgelehnt", modifier: "error" };
  }
  return (
    CONNECTION_STATUS_BADGE[connection.status] ?? { label: connection.status, modifier: "neutral" }
  );
}

// Nur Rueckfall: der Worker schreibt zu jedem Durchlauf eine eigene Meldung
// (status_message), die immer Vorrang hat.
const RUN_STATUS_FALLBACK: Record<BankFetchRunStatus, string> = {
  queued: "Wartet auf den Start …",
  running: "Läuft …",
  awaiting_tan: "Wartet auf die Freigabe in der Banking-App …",
  completed: "Abgeschlossen.",
  failed: "Fehlgeschlagen.",
  tan_timeout: "Die Freigabe kam nicht rechtzeitig.",
};

/** Servermeldung im Wortlaut (deutscher `detail`-Text), sonst der Rueckfall. */
export function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function runStatusText(run: BankFetchRun): string {
  return run.status_message?.trim() || RUN_STATUS_FALLBACK[run.status];
}

export function runFailed(run: BankFetchRun | null | undefined): boolean {
  return run?.status === "failed" || run?.status === "tan_timeout";
}

/** Importlaeufe dieses Durchlaufs, in denen noch etwas zu pruefen ist. */
export function runImportsToReview(run: BankFetchRun | null | undefined) {
  if (!run || run.status !== "completed" || (run.to_review ?? 0) <= 0) return [];
  return (run.accounts ?? []).filter(
    (account) =>
      account.import_run_id &&
      (account.new ?? 0) + (account.transfers ?? 0) + (account.possible_duplicates ?? 0) > 0,
  );
}
