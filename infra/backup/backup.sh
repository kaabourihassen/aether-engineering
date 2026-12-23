#!/usr/bin/env bash
# M7b (IN-121): the platform's backup (docs/runbooks/backup-restore.md). Runs in the `backup` compose service:
#   every BACKUP_INTERVAL_SECONDS (default 900 = the 15-minute RPO) it writes /backups/<UTC time>/ with
#     db.dump           pg_dump -Fc of the aether database
#     fingerprint.json  infra/backup/fingerprint.sql, in the same snapshot as the dump
#     artifacts.tar     the artifact store of the aether-data volume (doc 11 §2)
#     SHA256SUMS
#   and keeps the newest BACKUP_KEEP (default 96 = one day). `--once` writes one backup and exits non-zero on any
#   failure; the loop runs each backup as its own `--once` process, so a failed one is never published (and never
#   prunes a good one). Files are private (umask 077), owned by BACKUP_OWNER (uid:gid) when set.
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

TMP=""
# An `if`, not `[[ ]] &&`: under errexit a false test as the trap's last command would fail a good backup.
cleanup() { if [[ -n "$TMP" ]]; then rm -rf "${TMP:?}"; fi; }

one() {
  local ts snap="" fp=""
  umask 077
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  TMP="$OUT/.$ts.partial"
  trap cleanup EXIT
  rm -rf "${TMP:?}"
  mkdir -p "$TMP"
  # One REPEATABLE READ snapshot, exported to pg_dump, so the fingerprint describes exactly what was dumped.
  coproc PSQL { psql -X -q -A -t -v ON_ERROR_STOP=1; }
  local to_psql="${PSQL[1]}" from_psql="${PSQL[0]}"
  printf '%s\n' "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;" "SELECT pg_export_snapshot();" >&"$to_psql"
  read -r snap <&"$from_psql" || true
  [[ -n "$snap" ]] || { echo "backup: could not open a snapshot" >&2; return 1; }
  pg_dump -Fc --lock-wait-timeout=60s --snapshot="$snap" -f "$TMP/db.dump"
  printf '%s\n' "\\i $HERE/fingerprint.sql" >&"$to_psql"
  read -r fp <&"$from_psql" || true
  [[ "$fp" == "{"* ]] || { echo "backup: no fingerprint" >&2; return 1; }
  printf '%s\n' "COMMIT;" '\q' >&"$to_psql"
  wait "$PSQL_PID"
  # The dump must be readable by pg_restore before it is published.
  pg_restore -l "$TMP/db.dump" > /dev/null
  printf '%s\n' "$fp" > "$TMP/fingerprint.json"
  if [[ -d "$DATA/artifacts" ]]; then
    tar -C "$DATA" -cf "$TMP/artifacts.tar" artifacts
  else
    tar -cf "$TMP/artifacts.tar" -T /dev/null
  fi
  (cd "$TMP" && sha256sum db.dump fingerprint.json artifacts.tar > SHA256SUMS)
  if [[ -n "${BACKUP_OWNER:-}" ]]; then chown -R "$BACKUP_OWNER" "$TMP"; fi
  mv "$TMP" "$OUT/$ts"
  TMP=""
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
  # A process of its own: errexit applies inside it (it would not in a `( one ) || ...` subshell).
  bash "$0" --once || echo "backup: failed (next attempt in ${INTERVAL}s)" >&2
  sleep "$INTERVAL"
done
