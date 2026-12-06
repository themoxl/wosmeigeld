/// <reference types="jest" />
import AsyncStorage from "@react-native-async-storage/async-storage";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { View } from "react-native";
import { AppearancePicker } from "../components/AppearancePicker";
import { ThemeProvider, useTheme, useThemeMode } from "./ThemeProvider";
import { findThemeDesign, themeDesigns } from "./designs";
import { lightTheme } from "./palette";

const storageKey = "finanzplaner.themeMode.v1";

function luminance(color: string) {
  return [1, 3, 5].reduce((sum, start, index) => {
    const channel = Number.parseInt(color.slice(start, start + 2), 16) / 255;
    const linear = channel > 0.04045 ? ((channel + 0.055) / 1.055) ** 2.4 : channel / 12.92;
    return sum + [0.2126, 0.7152, 0.0722][index]! * linear;
  }, 0);
}

function contrast(text: string, surface: string) {
  const a = luminance(text) + 0.05;
  const b = luminance(surface) + 0.05;
  return Math.max(a, b) / Math.min(a, b);
}

test("bietet jedes Farbschema aus der Web-App genau einmal an", () => {
  // Die Auswahl aus apps/web/index.html, verglichen ohne die native Gruppierung.
  const names = [
    "haushaltsbuch",
    "klassisch",
    "light",
    "morgenlicht",
    "gletscher",
    "klassisch-dunkel",
    "daemmerung",
    "nachglut",
    "graphit",
    "oled",
    "warm",
    "ember",
    "dark",
    "sternenlicht",
    "polarlicht",
    "milchstrasse",
    "singularitaet",
    "urknall",
    "astralnebel",
    "herbarium",
    "kronendach",
    "nachtdschungel",
  ];
  expect(themeDesigns.map(({ mode }) => mode).sort()).toEqual(
    names.map((name) => `design:${name}`).sort(),
  );
});

test.each(themeDesigns)("$name hat lesbare Texte und Statusfarben", ({ palette }) => {
  for (const surface of [palette.background, palette.chrome, palette.surfaceRaised]) {
    for (const text of [palette.textPrimary, palette.textSecondary, palette.textMuted]) {
      expect(contrast(text, surface)).toBeGreaterThanOrEqual(4.5);
    }
  }
  for (const role of [
    "primary",
    "positive",
    "warning",
    "highlight",
    "info",
    "purple",
    "cyan",
  ] as const) {
    expect(contrast(palette[role], palette[`${role}Muted`])).toBeGreaterThanOrEqual(4.5);
  }
  expect(contrast(palette.onAccent, palette.primaryDeep)).toBeGreaterThanOrEqual(4.5);
});

function ThemeProbe() {
  const { mode, resolved } = useThemeMode();
  const { background } = useTheme();
  return <View testID="theme-probe" accessibilityLabel={`${mode} ${resolved} ${background}`} />;
}

async function renderPicker() {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <ThemeProvider>
        <AppearancePicker />
        <ThemeProbe />
      </ThemeProvider>,
    );
  });
  return tree;
}

function action(tree: ReactTestRenderer, label: string) {
  const result = tree.root.findAll(
    (node) => typeof node.props.onPress === "function" && node.props.accessibilityLabel === label,
  )[0];
  if (!result) throw new Error(`Option fehlt: ${label}`);
  return result;
}

function activeTheme(tree: ReactTestRenderer) {
  return tree.root.findAllByProps({ testID: "theme-probe" })[0]?.props.accessibilityLabel;
}

test("lädt die bisherige Wahl und verwendet das neue Farbschema auch nach einem Neustart", async () => {
  await AsyncStorage.setItem(storageKey, "light");
  const tree = await renderPicker();
  expect(activeTheme(tree)).toBe(`light light ${lightTheme.background}`);

  await act(async () => action(tree, "Farbschema, aktuell Hell").props.onPress());
  expect(action(tree, "Hell").props.accessibilityState.checked).toBe(true);
  await act(async () => action(tree, "Sternenlicht").props.onPress());

  const { palette } = findThemeDesign("design:sternenlicht")!;
  const label = `design:sternenlicht dark ${palette.background}`;
  expect(activeTheme(tree)).toBe(label);
  expect(await AsyncStorage.getItem(storageKey)).toBe("design:sternenlicht");
  await act(async () => tree.unmount());

  const restarted = await renderPicker();
  expect(activeTheme(restarted)).toBe(label);
  await act(async () => action(restarted, "Farbschema, aktuell Sternenlicht").props.onPress());
  expect(action(restarted, "Sternenlicht").props.accessibilityState.checked).toBe(true);
  await act(async () => action(restarted, "System").props.onPress());
  expect(await AsyncStorage.getItem(storageKey)).toBe("system");
  await act(async () => restarted.unmount());
});
