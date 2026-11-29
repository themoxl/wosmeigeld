#!/bin/sh
# Laufzeit-Einstellungen der Weboberflaeche (siehe src/lib/runtimeConfig.ts).
# Leere Werte lassen die beim Bauen eingesetzten VITE_-Werte gelten.
set -eu

esc() {
  printf '%s' "$1" | sed -e 's/\/\\/g' -e 's/"/\\"/g'
}

cat > /usr/share/caddy/runtime-config.js <<JS
window.__WOSMEIGELD_CONFIG__ = {
  supabaseUrl: "$(esc "${WOSMEIGELD_SUPABASE_URL:-}")",
  supabaseAnonKey: "$(esc "${WOSMEIGELD_SUPABASE_ANON_KEY:-}")",
  apiBaseUrl: "$(esc "${WOSMEIGELD_API_BASE_URL:-}")"
};
JS

exec "$@"
