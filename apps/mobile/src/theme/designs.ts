import {
  darkTheme as webClassicDark,
  lightTheme as webClassicLight,
} from "@finanzplaner/design-tokens";
import { webDesignColors, type PaletteColors } from "./designColors";
import { darkTheme, lightTheme, type MobileThemeTokens } from "./palette";

export type ThemeScheme = "light" | "dark";
type DesignName = (typeof webDesignColors)[number]["id"];
type DesignMode = `design:${DesignName | "haushaltsbuch" | "klassisch" | "klassisch-dunkel"}`;
export type ThemeMode = "system" | ThemeScheme | DesignMode;

export type ThemeDesign = {
  mode: DesignMode;
  name: string;
  description: string;
  group: "Helle Designs" | "Dunkle Designs" | "Kosmos" | "Grüntöne";
  scheme: ThemeScheme;
  palette: MobileThemeTokens;
  secondary: string;
};

function rgb(color: string) {
  return [1, 3, 5].map((start) => Number.parseInt(color.slice(start, start + 2), 16));
}

function mixColors(color: string, other: string, amount: number) {
  const otherChannels = rgb(other);
  return (
    "#" +
    rgb(color)
      .map((channel, index) => {
        const mixed = channel + (otherChannels[index]! - channel) * amount;
        return Math.round(mixed).toString(16).padStart(2, "0");
      })
      .join("")
  );
}

function luminance(color: string) {
  const [red = 0, green = 0, blue = 0] = rgb(color).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function readableColor(color: string, background: string, towards: string) {
  const backgroundLuminance = luminance(background);
  for (let step = 0; step < 20; step += 1) {
    const candidate = mixColors(color, towards, step / 20);
    const candidateLuminance = luminance(candidate);
    const contrast =
      (Math.max(candidateLuminance, backgroundLuminance) + 0.05) /
      (Math.min(candidateLuminance, backgroundLuminance) + 0.05);
    if (contrast >= 4.5) return candidate;
  }
  return towards;
}

function makePalette(scheme: ThemeScheme, colors: PaletteColors): MobileThemeTokens {
  const isDark = scheme === "dark";
  const base = isDark ? darkTheme : lightTheme;
  // Helle Designs nutzen eine helle Kopfzeile für die dunklen Statusleisten-Symbole.
  const chrome = isDark ? colors.chrome : colors.surface;
  const surfaceRaised = mixColors(colors.surface, colors.text, 0.06);
  const surfaceHover = mixColors(colors.surface, colors.text, 0.1);
  const outerSurface = isDark ? chrome : colors.background;
  const surfaceForText =
    luminance(outerSurface) > luminance(surfaceHover) === isDark ? outerSurface : surfaceHover;
  const towards = isDark ? "#ffffff" : "#000000";
  const readable = (color: string) => readableColor(color, surfaceForText, towards);
  const tint = (color: string) => mixColors(colors.surface, color, 0.14);
  function tone(color: string) {
    const muted = tint(color);
    return { text: readableColor(readable(color), muted, towards), muted };
  }

  const primary = tone(colors.primary);
  const primaryDeep = readableColor(colors.primary, base.onAccent, "#000000");
  const positive = tone(colors.positive ?? base.positive);
  const warning = tone(colors.warning ?? base.warning);
  const highlight = tone(colors.highlight ?? base.highlight);
  const info = tone(colors.info ?? base.info);
  const purple = tone(base.purple);
  const cyan = tone(base.cyan);

  return {
    ...base,
    background: colors.background,
    chrome,
    surface: colors.surface,
    surfaceElevated: colors.surface,
    surfaceRaised,
    surfaceHover,
    border: colors.border,
    borderStrong: mixColors(colors.border, colors.text, 0.4),
    textPrimary: readable(colors.text),
    textSecondary: readable(colors.textSecondary),
    textMuted: readable(colors.textMuted),
    primary: primary.text,
    primaryMuted: primary.muted,
    primaryStrong: primaryDeep,
    primaryDeep,
    primaryDeeper: mixColors(primaryDeep, "#000000", 0.16),
    positive: positive.text,
    positiveMuted: positive.muted,
    warning: warning.text,
    warningMuted: warning.muted,
    highlight: highlight.text,
    highlightMuted: highlight.muted,
    accent: highlight.text,
    info: info.text,
    infoMuted: info.muted,
    purple: purple.text,
    purpleMuted: purple.muted,
    cyan: cyan.text,
    cyanMuted: cyan.muted,
    focusRing: primary.text,
  };
}

function classicPalette(scheme: ThemeScheme, source: typeof webClassicLight) {
  return makePalette(scheme, {
    background: source.background,
    chrome: source.surface,
    surface: source.surface,
    border: scheme === "dark" ? mixColors(source.surface, "#ffffff", 0.08) : source.border,
    text: source.textPrimary,
    textSecondary: source.textSecondary,
    textMuted: source.textSecondary,
    primary: source.accent,
    positive: source.positive,
    warning: source.warningStrong,
    highlight: source.highlight,
  });
}

const designBox: ThemeDesign[] = webDesignColors.map((colors) => ({
  mode: `design:${colors.id}`,
  name: colors.name,
  description: colors.description,
  scheme: colors.scheme,
  group:
    "group" in colors
      ? colors.group
      : colors.scheme === "light"
        ? "Helle Designs"
        : "Dunkle Designs",
  palette: makePalette(colors.scheme, colors),
  secondary: colors.secondary,
}));

export const themeDesigns: readonly ThemeDesign[] = [
  {
    mode: "design:haushaltsbuch",
    name: "Haushaltsbuch",
    description: "Warmes Papier und Waldgrün",
    scheme: "light",
    group: "Helle Designs",
    palette: lightTheme,
    secondary: lightTheme.highlight,
  },
  {
    mode: "design:klassisch",
    name: "Klassisch",
    description: "Hell, Waldgrün und Gold",
    scheme: "light",
    group: "Helle Designs",
    palette: classicPalette("light", webClassicLight),
    secondary: webClassicLight.accentSecondary,
  },
  {
    mode: "design:klassisch-dunkel",
    name: "Klassisch Dunkel",
    description: "Anthrazit, Waldgrün und Gold",
    scheme: "dark",
    group: "Dunkle Designs",
    palette: classicPalette("dark", webClassicDark),
    secondary: webClassicDark.accentSecondary,
  },
  ...designBox,
];

export function findThemeDesign(mode: string | null) {
  return themeDesigns.find((design) => design.mode === mode);
}
