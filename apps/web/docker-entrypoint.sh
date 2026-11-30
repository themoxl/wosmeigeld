#!/bin/sh
# Laufzeit-Einstellungen der Weboberflaeche (siehe src/lib/runtimeConfig.ts).
# Leere Werte lassen die beim Bauen eingesetzten VITE_-Werte gelten.
set -eu

ziel="${WOSMEIGELD_RUNTIME_CONFIG:-/usr/share/caddy/runtime-config.js}"

# Anfuehrungszeichen und Backslashes fuer ein JS-Zeichenkettenliteral
# maskieren. Ein einziger Ausdruck mit Klammerausdruck: darin ist der
# Backslash in jedem sed (BusyBox im Image, GNU beim Entwickeln) ein
# gewoehnliches Zeichen.
esc() {
  printf '%s' "$1" | sed -e 's/["\\]/\\&/g'
}

# Erst pruefen, dann schreiben: Ein kaputtes esc darf nicht still leere Werte
# liefern - die Oberflaeche bliebe sonst ohne Fehlermeldung weiss. Die Werte
# kommen in Variablen statt direkt in das Here-Dokument, weil set -e einen
# Fehler in einer Ersetzung mitten im Here-Dokument nicht bemerkt.
probe=$(esc 'a\b"c/d')
if [ "$probe" != 'a\\b\"c/d' ]; then
  echo "wosmeigeld-web: Maskierung fehlerhaft ($probe) - runtime-config.js nicht geschrieben" >&2
  exit 1
fi
supabase_url=$(esc "${WOSMEIGELD_SUPABASE_URL:-}")
supabase_anon_key=$(esc "${WOSMEIGELD_SUPABASE_ANON_KEY:-}")
api_base_url=$(esc "${WOSMEIGELD_API_BASE_URL:-}")

cat > "$ziel" <<JS
window.__WOSMEIGELD_CONFIG__ = {
  supabaseUrl: "$supabase_url",
  supabaseAnonKey: "$supabase_anon_key",
  apiBaseUrl: "$api_base_url"
};
JS

exec "$@"
