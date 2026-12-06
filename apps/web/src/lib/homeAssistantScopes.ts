import type {
  HomeAssistantScope,
  HomeAssistantTokenStatus,
  HouseholdRole,
} from "./homeAssistantApi";

// Freigaben eines Home-Assistant-Zugangs in Alltagssprache. Die Kennungen
// (ha.*) bleiben im title-Attribut sichtbar, damit Rueckfragen eindeutig sind.

export interface ScopeDefinition {
  scope: HomeAssistantScope;
  group: "base" | "read" | "ai" | "write" | "login";
  label: string;
  hint: string;
  /** Freigabe, ohne die diese nicht gewaehlt werden kann. */
  requires?: HomeAssistantScope;
}

export const SCOPE_DEFINITIONS: ScopeDefinition[] = [
  {
    scope: "ha.read",
    group: "base",
    label: "Verbindung",
    hint: "Status und Verbindungstest. Immer enthalten.",
  },
  {
    scope: "ha.accounts",
    group: "read",
    label: "Kontostände",
    hint: "Saldo je Konto und verfügbare Liquidität.",
  },
  {
    scope: "ha.cashflow",
    group: "read",
    label: "Einnahmen & Ausgaben",
    hint: "Monatssummen, Sparquote und Verlauf der letzten Monate.",
  },
  {
    scope: "ha.budgets",
    group: "read",
    label: "Budgets",
    hint: "Verbrauch, Restbeträge und Überschreitungen je Kategorie.",
  },
  {
    scope: "ha.contracts",
    group: "read",
    label: "Verträge & Abos",
    hint: "Fixkosten, laufende Verträge und Abonnements.",
  },
  {
    scope: "ha.payments",
    group: "read",
    label: "Anstehende Zahlungen",
    hint: "Fällige Zahlungen und erwartete Eingänge der nächsten Wochen.",
  },
  {
    scope: "ha.savings",
    group: "read",
    label: "Sparziele & Rücklagen",
    hint: "Fortschritt der Sparziele und Stand der Rücklagen.",
  },
  {
    scope: "ha.wealth",
    group: "read",
    label: "Vermögen & Schulden",
    hint: "Nettovermögen, Vermögenswerte und Restschulden.",
  },
  {
    scope: "ha.forecast",
    group: "read",
    label: "Prognose",
    hint: "Liquiditätsvorschau, Tiefststand und Warnungen.",
  },
  {
    scope: "ha.notifications",
    group: "read",
    label: "Hinweise",
    hint: "Zu prüfende Buchungen, Fristen und Warnungen für Automationen.",
  },
  {
    scope: "ha.notes",
    group: "read",
    label: "Notizen lesen",
    hint: "Offene Notizen des Haushalts.",
  },
  {
    scope: "ha.thea",
    group: "ai",
    label: "Thea fragen",
    hint: "Fragen und Finanzberichte mit dem Modell aus Einstellungen → KI. Thea sieht dabei alles, was du selbst siehst – unabhängig von den übrigen Freigaben.",
  },
  {
    scope: "ha.thea.cloud",
    group: "ai",
    label: "Cloud-Anbieter erlauben",
    hint: "Nur nötig, wenn der Haushalt einen Cloud-Anbieter nutzt. Finanzdaten verlassen dann auch bei Anfragen aus Automationen das Heimnetz – ohne Rückfrage.",
    requires: "ha.thea",
  },
  {
    scope: "ha.write.expense",
    group: "write",
    label: "Ausgaben erfassen",
    hint: "Legt Buchungen an, z. B. per Knopf oder Sprachbefehl. Ohne Kategorie landen sie in der Review-Inbox. Es wird nie Geld überwiesen.",
  },
  {
    scope: "ha.write.note",
    group: "write",
    label: "Notizen erfassen",
    hint: "Legt neue Notizen an.",
  },
  {
    // Nie Teil einer Voreinstellung: oeffnet die ganze App, nicht nur die Bruecke.
    scope: "ha.login",
    group: "login",
    label: "Ganzer Finanzplaner in der Seitenleiste",
    hint: "Home Assistant meldet dich automatisch an, mit allen Rechten deines Kontos. Nur für ein Home Assistant, das nur du verwaltest.",
  },
];

export const READ_SCOPES: HomeAssistantScope[] = SCOPE_DEFINITIONS.filter(
  (item) => item.group === "read",
).map((item) => item.scope);

export const WRITE_SCOPES = new Set<string>(
  SCOPE_DEFINITIONS.filter((item) => item.group === "write").map((item) => item.scope),
);

/** Freigaben, die die ganze App öffnen (Seitenleisten-Panel in Home Assistant). */
export const LOGIN_SCOPES = new Set<string>(
  SCOPE_DEFINITIONS.filter((item) => item.group === "login").map((item) => item.scope),
);

export type ScopePreset = "overview" | "all" | "custom";

export const PRESET_SCOPES: Record<Exclude<ScopePreset, "custom">, HomeAssistantScope[]> = {
  overview: ["ha.accounts", "ha.cashflow", "ha.budgets", "ha.payments", "ha.notifications"],
  all: READ_SCOPES,
};

export const PRESET_LABELS: Record<ScopePreset, string> = {
  overview: "Überblick",
  all: "Alles lesen",
  custom: "Individuell",
};

export const DEFAULT_SCOPES: HomeAssistantScope[] = ["ha.read", ...PRESET_SCOPES.overview];

export function scopeLabel(scope: string): string {
  return SCOPE_DEFINITIONS.find((item) => item.scope === scope)?.label ?? scope;
}

/** Welche Voreinstellung die Lesefreigaben gerade treffen. */
export function presetOf(scopes: readonly string[]): ScopePreset {
  const read = READ_SCOPES.filter((scope) => scopes.includes(scope));
  const matches = (preset: HomeAssistantScope[]) =>
    read.length === preset.length && preset.every((scope) => read.includes(scope));
  if (matches(PRESET_SCOPES.overview)) return "overview";
  if (matches(PRESET_SCOPES.all)) return "all";
  return "custom";
}

/** Lesefreigaben durch eine Voreinstellung ersetzen; KI, Schreiben und Anmeldung bleiben. */
export function applyPreset(
  scopes: readonly string[],
  preset: Exclude<ScopePreset, "custom">,
): string[] {
  const kept = scopes.filter((scope) => !READ_SCOPES.includes(scope as HomeAssistantScope));
  return normalizeScopes([...kept, ...PRESET_SCOPES[preset]]);
}

/** ha.read immer, Abhaengigkeiten einhalten, Reihenfolge wie in der Liste. */
export function normalizeScopes(scopes: readonly string[], canWrite = true): string[] {
  const set = new Set(scopes);
  set.add("ha.read");
  for (const item of SCOPE_DEFINITIONS) {
    if (item.requires && !set.has(item.requires)) set.delete(item.scope);
    if (!canWrite && item.group === "write") set.delete(item.scope);
  }
  return SCOPE_DEFINITIONS.map((item) => item.scope).filter((scope) => set.has(scope));
}

export const ROLE_LABELS: Record<HouseholdRole, string> = {
  owner: "Besitzer",
  editor: "Editor",
  viewer: "Betrachter",
  child: "Kind",
};

export const STATUS_LABELS: Record<HomeAssistantTokenStatus, string> = {
  active: "aktiv",
  revoked: "widerrufen",
  expired: "abgelaufen",
  inactive: "inaktiv",
};

export const PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,30}$/;

const LOOPBACK_HOSTS = new Set(["localhost", "[::1]", "::1"]);

export interface AddressCheck {
  valid: boolean;
  origin: string | null;
  loopback: boolean;
  insecure: boolean;
  hasPath: boolean;
}

/** Prueft die Adresse, die in Home Assistant eingetragen wird (nur Schema, Host, Port). */
export function checkBaseAddress(value: string): AddressCheck {
  const invalid: AddressCheck = {
    valid: false,
    origin: null,
    loopback: false,
    insecure: false,
    hasPath: false,
  };
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return invalid;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    return invalid;
  }
  const host = url.hostname.toLowerCase();
  const loopback =
    LOOPBACK_HOSTS.has(host) || host.startsWith("127.") || host.endsWith(".localhost");
  return {
    valid: true,
    origin: url.origin,
    loopback,
    insecure: url.protocol === "http:" && !loopback,
    hasPath: url.pathname !== "/" || url.search !== "" || url.hash !== "",
  };
}
