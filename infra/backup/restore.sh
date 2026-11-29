#!/usr/bin/env bash
# Manueller Disaster-Recovery-Restore: entschluesselt ein Backup und spielt
# es in eine echte Zieldatenbank ein. Das Backup enthaelt nur Daten (siehe
# backup.sh) - --target-url muss daher bereits das aktuelle Schema haben
# (z.B. per `supabase db reset` bzw. das Anwenden von
# supabase/migrations/0001_schema.sql gegen eine leere Datenbank), BEVOR
# dieses Skript laeuft. Destruktiv (loescht/ueberschreibt vorhandene Daten in
# den betroffenen Tabellen) - erfordert deshalb --yes. Fuer den
# automatisierten Beweis, dass ein Backup ueberhaupt wiederherstellbar ist,
# siehe restore_test.sh (isolierte Wegwerfdatenbank inkl. Schema-Aufbau,
# kein --target-url noetig).
#
# Usage:
#   ./restore.sh <backup.tar.age> --identity <age-identity-datei> \
#     --target-url postgresql+psycopg://... --yes
set -euo pipefail

SCRIPT_TAG="restore"
# shellcheck source=./lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

BACKUP_FILE=""
IDENTITY_FILE=""
TARGET_URL=""
CONFIRMED=0
DOCUMENT_STAGING=""

while [ $# -gt 0 ]; do
  case "$1" in
    --identity) IDENTITY_FILE="$2"; shift 2 ;;
    --target-url) TARGET_URL="$2"; shift 2 ;;
    --dms-staging-dir) DOCUMENT_STAGING="$2"; shift 2 ;;
    --yes) CONFIRMED=1; shift ;;
    -*) die "unbekanntes Argument: $1" ;;
    *) BACKUP_FILE="$1"; shift ;;
  esac
done

require_cmd docker
require_cmd tar
[ -n "$BACKUP_FILE" ] || die "Usage: restore.sh <backup.tar.age> --identity <datei> --target-url <url> --yes"
[ -f "$BACKUP_FILE" ] || die "Backup-Datei nicht gefunden: $BACKUP_FILE"
[ -n "$IDENTITY_FILE" ] && [ -f "$IDENTITY_FILE" ] || die "--identity <age-identity-datei> ist erforderlich"
[ -n "$TARGET_URL" ] || die "--target-url <postgresql(+psycopg)://...> ist erforderlich"
[ "$CONFIRMED" -eq 1 ] || die "destruktiv (--clean --if-exists auf --target-url) - erfordert --yes zur Bestaetigung"

WORKDIR="$(mktemp -d)"
register_cleanup "rm -rf '$WORKDIR'"
trap run_cleanups EXIT INT TERM

LIBPQ_URL="$(to_libpq_url "$TARGET_URL")"

log "Entschluessele $BACKUP_FILE..."
age_decrypt "$IDENTITY_FILE" "$BACKUP_FILE" "$WORKDIR/backup.tar"

log "Entpacke..."
tar -C "$WORKDIR" -xf "$WORKDIR/backup.tar" dump.bin manifest.json
HOUSEHOLD_FUNDING=0
if extract_optional_entry "$WORKDIR/backup.tar" household_funding.csv "$WORKDIR/household_funding.csv"; then
  HOUSEHOLD_FUNDING=1
fi
DOCUMENT_STORAGE=0
if extract_optional_entry "$WORKDIR/backup.tar" household_documents.zip "$WORKDIR/household_documents.zip"; then
  DOCUMENT_STORAGE=1
  [ -n "$DOCUMENT_STAGING" ] || die "Dieses Backup enthaelt DMS-Originale; --dms-staging-dir mit einem leeren, separaten Verzeichnis angeben"
  require_cmd python3
  log "Pruefe und entpacke DMS-Originale in das separate leere Staging-Verzeichnis..."
  python3 "$BACKUP_LIB_DIR/dms_storage.py" stage --archive "$WORKDIR/household_documents.zip" \
    --destination "$DOCUMENT_STAGING"
else
  warn "Dieses Backup enthaelt keine DMS-Originale. Separaten Datei-/Bucket-Backup benoetigt."
fi

log "Spiele in $(redact_url "$TARGET_URL") ein (nur Daten, Schema muss bereits vorhanden sein)..."
pg_tool pg_restore --no-owner --no-privileges --data-only --disable-triggers \
  --dbname="$LIBPQ_URL" < "$WORKDIR/dump.bin"

_target_psql() { pg_tool psql "$LIBPQ_URL" "$@"; }
if [ "$HOUSEHOLD_FUNDING" -eq 1 ]; then
  restore_household_funding _target_psql "$WORKDIR/household_funding.csv"
fi

log "Verifiziere gegen mitgeliefertes Manifest..."
generate_manifest _target_psql "$WORKDIR/actual_manifest.json" "$(redact_url "$TARGET_URL")" "$HOUSEHOLD_FUNDING"

if diff_manifests "$WORKDIR/manifest.json" "$WORKDIR/actual_manifest.json"; then
  if [ "$DOCUMENT_STORAGE" -eq 1 ]; then
    document_storage_rows _target_psql "$WORKDIR/restored_document_rows.json"
    python3 "$BACKUP_LIB_DIR/dms_storage.py" verify --archive "$WORKDIR/household_documents.zip" \
      --expected-rows "$WORKDIR/restored_document_rows.json"
    log "DMS-Originale im Staging-Ordner bereit. Erst nach Kontrolle den Dienst auf diesen Speicher umstellen (kein automatisches Ueberschreiben)."
  fi
  log "RESTORE OK: Zieldatenbank stimmt mit dem Manifest im Backup ueberein."
else
  die "RESTORE VERIFIKATION FEHLGESCHLAGEN: siehe Tabellenbericht oben."
fi
