#!/usr/bin/env bash
# M7b (IN-121): the platform's backup (docs/runbooks/backup-restore.md). Runs in the `backup` compose service:
#   every BACKUP_INTERVAL_SECONDS (default 900 = the 15-minute RPO) it writes /backups/<UTC time>/ with
#     db.dump           pg_dump -Fc of the aether database
#     fingerprint.json  infra/backup/fingerprint.sql, in the same snapshot as the dump
#     artifacts.tar     the artifact store of the aether-data volume (doc 11 §2)
#     SHA256SUMS
#   and keeps the newest BACKUP_KEEP (default 96 = one day). `--once` writes one backup and exits.
# Secrets are never in a backup: they are backed up separately (doc 13 §6).
set -euo pipefail

INTERVAL="${BACKUP_INTERVAL_SECONDS:-900}"
KEEP="${BACKUP_KEEP:-96}"
OUT="${BACKUP_DIR:-/backups}"
DATA="${AETHER_DATA_DIR:-/var/lib/aether}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[[ "$INTERVAL" =~ ^[0-9]+$ && "$INTERVAL" -gt 0 ]] || { echo "backup: BACKUP_INTERVAL_SECONDS must be a positive integer" >&2; exit 2; }
[[ "$KEEP" =~ ^[0-9]+$ && "$KEEP" -gt 0 ]] || { echo "backup: BACKUP_KEEP must be a positive integer" >&2; exit 2; }
if (( INTERVAL > 900 )) && [[ "${BACKUP_ALLOW_RPO_ABOVE_15M:-0}" != 1 ]]; then
  echo "backup: BACKUP_INTERVAL_SECONDS=$INTERVAL exceeds the 15-minute RPO (set BACKUP_ALLOW_RPO_ABOVE_15M=1 to accept that)" >&2
  exit 2
fi
PGPASSWORD="$(cat "${DB_OWNER_PASSWORD_FILE:-/run/secrets/db_owner_password}")"
export PGPASSWORD PGHOST="${PGHOST:-postgres}" PGUSER="${PGUSER:-aether_owner}" PGDATABASE="${PGDATABASE:-aether}"

one() {
  local ts tmp snap fp
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  tmp="$OUT/.$ts.partial"
  rm -rf "${tmp:?}"
  mkdir -p "$tmp"
  # One REPEATABLE READ snapshot, exported to pg_dump, so the fingerprint describes exactly what was dumped.
  coproc PSQL { psql -X -q -A -t -v ON_ERROR_STOP=1; }
  printf '%s\n' "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;" "SELECT pg_export_snapshot();" >&"${PSQL[1]}"
  read -r snap <&"${PSQL[0]}"
  pg_dump -Fc --snapshot="$snap" -f "$tmp/db.dump"
  printf '%s\n' "\\i $HERE/fingerprint.sql" >&"${PSQL[1]}"
  read -r fp <&"${PSQL[0]}"
  printf '%s\n' "COMMIT;" '\q' >&"${PSQL[1]}"
  wait "$PSQL_PID"
  printf '%s\n' "$fp" > "$tmp/fingerprint.json"
  if [[ -d "$DATA/artifacts" ]]; then
    tar -C "$DATA" -cf "$tmp/artifacts.tar" artifacts
  else
    tar -cf "$tmp/artifacts.tar" -T /dev/null
  fi
  (cd "$tmp" && sha256sum db.dump fingerprint.json artifacts.tar > SHA256SUMS)
  chmod -R a+rX "$tmp"
  mv "$tmp" "$OUT/$ts"
  echo "backup: wrote $OUT/$ts"
  prune
}

prune() {
  local old
  find "$OUT" -maxdepth 1 -name '.*.partial' -mmin +60 -exec rm -rf {} +
  while read -r old; do
    [[ -n "$old" ]] && rm -rf "${OUT:?}/${old:?}"
  done < <(find "$OUT" -maxdepth 1 -mindepth 1 -type d -regextype posix-extended -regex '.*/[0-9]{8}T[0-9]{6}Z' -printf '%f\n' | sort | head -n -"$KEEP")
}

mkdir -p "$OUT"
if [[ "${1:-}" == "--once" ]]; then
  one
  exit 0
fi
echo "backup: every ${INTERVAL}s into $OUT, keeping $KEEP"
while true; do
  ( one ) || echo "backup: failed (next attempt in ${INTERVAL}s)" >&2
  sleep "$INTERVAL"
done
