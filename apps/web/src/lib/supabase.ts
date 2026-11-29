import { createClient } from "@supabase/supabase-js";

import { runtimeSupabaseAnonKey, runtimeSupabaseUrl } from "./runtimeConfig";

// Auth laeuft client-seitig direkt gegen
// Supabase Auth (JWT wird nur durch die BFF-API validiert, nicht dort
// ausgestellt). Die Werte kommen aus runtime-config.js des Web-Containers oder,
// in der Entwicklung, aus den VITE_-Variablen (siehe lib/runtimeConfig.ts).
const supabaseUrl = runtimeSupabaseUrl();
const supabaseAnonKey = runtimeSupabaseAnonKey();

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn(
    "VITE_SUPABASE_URL/VITE_SUPABASE_ANON_KEY sind nicht gesetzt - Anmeldung wird nicht funktionieren.",
  );
}

export const supabase = createClient(supabaseUrl ?? "", supabaseAnonKey ?? "");
