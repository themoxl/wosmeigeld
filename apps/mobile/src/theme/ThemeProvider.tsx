import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from "react";
import { useColorScheme } from "react-native";
import { findThemeDesign, type ThemeMode, type ThemeScheme } from "./designs";
import { darkTheme, lightTheme, type MobileThemeTokens } from "./palette";
import { applyGlobalFont } from "./globalFont";
import { useAppFonts } from "./useAppFonts";

// Handy-Designsystem.
// Die Farbwerte stehen in palette.ts und designs.ts, Masse in layout.ts,
// Schriften in fonts.ts. Hier wird entschieden, welche Palette gilt.
//
// Die Vorgabe folgt Android/iOS. In den Einstellungen lässt sich das
// Erscheinungsbild unabhängig vom Betriebssystem festlegen.

export type ThemeTokens = MobileThemeTokens;
export type { ThemeMode } from "./designs";

const STORAGE_KEY = "finanzplaner.themeMode.v1";

// Beim LADEN des Moduls, nicht in einem Effekt: ThemeProvider sitzt ganz
// aussen, und ein Effekt liefe erst NACH dem ersten Rendern - der erste Frame
// stuende dann noch in der Systemschrift und der Baum waere kurzzeitig
// gemischt.
applyGlobalFont();

const ThemeContext = createContext<ThemeTokens>(darkTheme);

type ThemeModeApi = {
  mode: ThemeMode;
  /** Helles oder dunkles Schema der aktuell angezeigten Farbpalette. */
  resolved: ThemeScheme;
  setMode: (mode: ThemeMode) => void;
};

const ThemeModeContext = createContext<ThemeModeApi>({
  mode: "system",
  resolved: "dark",
  setMode: () => {},
});

function readThemeMode(value: string | null): ThemeMode {
  if (value === "light" || value === "dark") return value;
  return findThemeDesign(value)?.mode ?? "system";
}

export function ThemeProvider({ children }: PropsWithChildren) {
  const colorScheme = useColorScheme();
  const [mode, setModeState] = useState<ThemeMode>("system");
  const selectedThisSession = useRef(false);
  const pendingWrite = useRef(Promise.resolve());

  // Schriften laden und den App-weiten Schriftaufsatz einhaengen. Beides
  // gehoert hierher, weil der Aufsatz greifen muss, bevor der erste Text
  // gerendert wird - und ThemeProvider sitzt in app/_layout.tsx ganz aussen.
  useAppFonts();

  useEffect(() => {
    let cancelled = false;
    void AsyncStorage.getItem(STORAGE_KEY)
      .then((stored) => {
        if (!cancelled && !selectedThisSession.current) setModeState(readThemeMode(stored));
      })
      .catch(() => {
        // Keine gespeicherte Wahl lesbar: "system" bleibt stehen.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const setMode = useCallback((next: ThemeMode) => {
    selectedThisSession.current = true;
    setModeState(next);
    pendingWrite.current = pendingWrite.current
      .then(() => AsyncStorage.setItem(STORAGE_KEY, next))
      .catch(() => {
        // Nicht speicherbar ist kein Grund, die Anzeige zu verweigern.
      });
  }, []);

  const design = findThemeDesign(mode);
  const systemScheme = colorScheme === "dark" ? "dark" : "light";
  const resolved = design?.scheme ?? (mode === "light" || mode === "dark" ? mode : systemScheme);
  const theme = design?.palette ?? (resolved === "light" ? lightTheme : darkTheme);

  const modeApi = useMemo<ThemeModeApi>(
    () => ({ mode, resolved, setMode }),
    [mode, resolved, setMode],
  );

  return (
    <ThemeModeContext.Provider value={modeApi}>
      <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>
    </ThemeModeContext.Provider>
  );
}

/** Liefert die aktuellen semantischen Farb-Tokens. */
export function useTheme(): ThemeTokens {
  return useContext(ThemeContext);
}

/** Erscheinungsbild lesen und umstellen (Einstellungen, Kopfzeilen-Schalter). */
export function useThemeMode(): ThemeModeApi {
  return useContext(ThemeModeContext);
}
