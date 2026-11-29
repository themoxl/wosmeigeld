// Einstellungen, die erst beim Start des Web-Containers feststehen.
//
// Ein fertiges Release-Image soll zu jeder Installation passen. Supabase-
// Adresse und Anon-Key sind aber je Installation verschieden; Vite wuerde sie
// beim Bauen fest einsetzen. Deshalb schreibt der Container beim Start
// /runtime-config.js (apps/web/docker-entrypoint.sh), und index.html laedt sie
// vor der App. Leere Werte - und die Entwicklung mit `vite` - fallen auf die
// VITE_-Variablen zurueck.

interface RuntimeConfig {
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  apiBaseUrl?: string;
}

declare global {
  interface Window {
    __WOSMEIGELD_CONFIG__?: RuntimeConfig;
  }
}

function fromRuntime(key: keyof RuntimeConfig): string | undefined {
  if (typeof window === "undefined") return undefined;
  const value = window.__WOSMEIGELD_CONFIG__?.[key];
  return value && value.trim() !== "" ? value : undefined;
}

export function runtimeSupabaseUrl(): string | undefined {
  return fromRuntime("supabaseUrl") ?? import.meta.env.VITE_SUPABASE_URL;
}

export function runtimeSupabaseAnonKey(): string | undefined {
  return fromRuntime("supabaseAnonKey") ?? import.meta.env.VITE_SUPABASE_ANON_KEY;
}

export function runtimeApiBaseUrl(): string | undefined {
  return fromRuntime("apiBaseUrl") ?? import.meta.env.VITE_API_BASE_URL;
}
