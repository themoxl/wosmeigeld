import { brand, householdBookTheme } from "@finanzplaner/design-tokens";

// Die helle Papierpalette kommt aus dem Haushaltsbuch der Web-App.
// Mobile-Tokens ergänzen Flächen für antippbare Elemente und Statusfarben.
// *Strong dient Flächen/Balken, *Muted dem Hintergrund und der Grundton Text.

export interface MobileThemeTokens {
  // --- Flaechen -----------------------------------------------------------
  /** Seitengrund hinter allen Karten. */
  background: string;
  /** App-Chrom: Kopfzeile, Tableiste, Bottom-Sheet-Rand. */
  chrome: string;
  /** Standardkarte. */
  surface: string;
  /** Kachel INNERHALB einer Karte (Aufteilungsboxen, Ziffernblock). */
  surfaceRaised: string;
  /** Gedrueckter/aktiver Zustand einer Flaeche. */
  surfaceHover: string;
  /** Abdunklung hinter Bottom-Sheets. */
  overlay: string;

  // --- Linien -------------------------------------------------------------
  border: string;
  borderStrong: string;

  // --- Text ---------------------------------------------------------------
  textPrimary: string;
  textSecondary: string;
  /** Dritte Stufe: Fussnoten, "Danach: 2.435 €", Zeitstempel. */
  textMuted: string;
  /** Text auf gefuellten Markenflaechen (Buttons, FAB, aktive Pillen). */
  onAccent: string;

  // --- Marke / Aktion -----------------------------------------------------
  /** Aktionsfarbe (FAB, Primaerbutton, aktiver Tab). */
  primary: string;
  primaryMuted: string;
  primaryStrong: string;
  /** Dunkle Aktionsfläche für weiße Beschriftung. */
  primaryDeep: string;
  /** Zweiter, dunklerer Gradientenstop fuer FAB/Primaerbutton. */
  primaryDeeper: string;

  // --- Semantik -----------------------------------------------------------
  positive: string;
  positiveStrong: string;
  positiveMuted: string;

  warning: string;
  warningStrong: string;
  warningMuted: string;
  /** Dunkle Warnfläche für weiße Beschriftung. */
  warningDeep: string;
  /** Zweiter, dunklerer Gradientenstop des Gefahrenknopfs. */
  warningDeeper: string;

  highlight: string;
  highlightStrong: string;
  highlightMuted: string;
  /** Bernsteinflaeche mit weissem Text (Wischaktion "Kategorie"). */
  highlightDeep: string;

  info: string;
  infoStrong: string;
  infoMuted: string;

  purple: string;
  purpleStrong: string;
  purpleMuted: string;

  cyan: string;
  cyanStrong: string;
  cyanMuted: string;

  // --- Kompatibilitaet mit dem bisherigen Tokensatz ------------------------
  /** Alias auf `surface`; die Web-Tokens kannten beide Namen. */
  surfaceElevated: string;
  /** Alias auf `highlight` - im Bestand als "gelber" Zwischenzustand genutzt. */
  accent: string;
  focusRing: string;
}

export const darkTheme: MobileThemeTokens = {
  background: "#121B19",
  chrome: "#17221F",
  surface: "#1D2925",
  surfaceRaised: "#24332D",
  surfaceHover: "#2D3D35",
  overlay: "rgba(9, 16, 13, 0.74)",

  border: "#34483E",
  borderStrong: "#708779",

  textPrimary: "#F0F3EC",
  textSecondary: "#C0CFC4",
  textMuted: "#9EAEA2",
  onAccent: "#FFFFFF",

  primary: "#A3D3BA",
  primaryMuted: "#263D33",
  primaryStrong: "#2F755A",
  primaryDeep: "#23664D",
  primaryDeeper: "#1A523E",

  positive: "#A3D3BA",
  positiveStrong: "#67B692",
  positiveMuted: "#263D33",

  warning: "#F5AB9C",
  warningStrong: "#CF7968",
  warningMuted: "#432E29",
  warningDeep: "#A83B2C",
  warningDeeper: "#862E23",

  highlight: "#E7C687",
  highlightStrong: "#C69B53",
  highlightMuted: "#423723",
  highlightDeep: "#79501A",

  info: "#A4C8E7",
  infoStrong: "#649FCB",
  infoMuted: "#263946",

  purple: "#DDC8F6",
  purpleStrong: "#B89AD9",
  purpleMuted: "#3A304A",

  cyan: "#9CD7D2",
  cyanStrong: "#64B4AF",
  cyanMuted: "#283F3D",

  surfaceElevated: "#1D2925",
  accent: "#E7C687",
  focusRing: "#A3D3BA",
};

export const lightTheme: MobileThemeTokens = {
  background: householdBookTheme.background,
  chrome: householdBookTheme.surface,
  surface: householdBookTheme.surface,
  surfaceRaised: householdBookTheme.surfaceRaised,
  surfaceHover: "#E7EBE3",
  overlay: householdBookTheme.overlay,

  border: householdBookTheme.border,
  borderStrong: "#75877B",

  textPrimary: householdBookTheme.textPrimary,
  textSecondary: householdBookTheme.textSecondary,
  textMuted: "#59685F",
  onAccent: householdBookTheme.onAccent,

  primary: householdBookTheme.accent,
  primaryMuted: householdBookTheme.accentMuted,
  primaryStrong: brand.forest[500],
  primaryDeep: householdBookTheme.accent,
  primaryDeeper: brand.forest[700],

  positive: householdBookTheme.positive,
  positiveStrong: brand.forest[500],
  positiveMuted: householdBookTheme.positiveMuted,

  warning: householdBookTheme.warningStrong,
  warningStrong: brand.coral[700],
  warningMuted: householdBookTheme.warningMuted,
  warningDeep: brand.coral[700],
  warningDeeper: "#862E23",

  highlight: householdBookTheme.highlight,
  highlightStrong: "#A47535",
  highlightMuted: householdBookTheme.highlightMuted,
  highlightDeep: householdBookTheme.highlight,

  info: "#29577A",
  infoStrong: "#3F7298",
  infoMuted: "#E4EEF7",

  purple: "#5A3796",
  purpleStrong: "#6E48B5",
  purpleMuted: "#F1ECFA",

  cyan: "#195E5C",
  cyanStrong: "#317D78",
  cyanMuted: "#E0EFEC",

  surfaceElevated: householdBookTheme.surface,
  accent: householdBookTheme.highlight,
  focusRing: householdBookTheme.accent,
};

/**
 * Farbtoene fuer Badges, Kategorie-Punkte und Merchant-Avatare. Bewusst von
 * den Statusfarben getrennt benannt, damit eine Kategoriefarbe nie als
 * "gut/schlecht" gelesen wird (gleiche Trennung wie chartCategorical im Web).
 */
export type AccentTone =
  "neutral" | "positive" | "warning" | "highlight" | "info" | "purple" | "cyan";

export const ACCENT_TONES: readonly AccentTone[] = [
  "info",
  "positive",
  "highlight",
  "purple",
  "cyan",
  "warning",
] as const;

export function toneColors(
  theme: MobileThemeTokens,
  tone: AccentTone,
): { text: string; fill: string; muted: string } {
  switch (tone) {
    case "positive":
      return { text: theme.positive, fill: theme.positiveStrong, muted: theme.positiveMuted };
    case "warning":
      return { text: theme.warning, fill: theme.warningStrong, muted: theme.warningMuted };
    case "highlight":
      return { text: theme.highlight, fill: theme.highlightStrong, muted: theme.highlightMuted };
    case "info":
      return { text: theme.info, fill: theme.infoStrong, muted: theme.infoMuted };
    case "purple":
      return { text: theme.purple, fill: theme.purpleStrong, muted: theme.purpleMuted };
    case "cyan":
      return { text: theme.cyan, fill: theme.cyanStrong, muted: theme.cyanMuted };
    case "neutral":
    default:
      return { text: theme.textSecondary, fill: theme.textMuted, muted: theme.surfaceRaised };
  }
}

/**
 * Stabile Farbe aus einem Namen (Haendler, Kategorie, Konto). Gleicher Name
 * ergibt immer denselben Ton - so bekommt "Rewe" in jeder Liste dieselbe
 * Kachelfarbe, ohne dass irgendwo eine Farbe gespeichert werden muss.
 */
export function toneForLabel(label: string): AccentTone {
  let hash = 0;
  for (let index = 0; index < label.length; index += 1) {
    hash = (hash * 31 + label.charCodeAt(index)) % 100_000;
  }
  return ACCENT_TONES[hash % ACCENT_TONES.length] ?? "info";
}

/** Erste ein bis zwei Zeichen eines Namens fuer die Avatar-Kachel. */
export function initialsForLabel(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}
