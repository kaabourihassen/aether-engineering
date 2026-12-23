#!/usr/bin/env bash
# M7b (IN-121): the backup service is healthy while its newest backup is younger than two intervals (plus a minute):
# a stopped or failing backup shows as `unhealthy` in `docker compose ps` instead of silently growing the RPO.
set -euo pipefail
OUT="${BACKUP_DIR:-/backups}"
INTERVAL="${BACKUP_INTERVAL_SECONDS:-900}"
newest="$(find "$OUT" -maxdepth 1 -mindepth 1 -type d -regextype posix-extended -regex '.*/[0-9]{8}T[0-9]{6}Z' -printf '%f\n' 2>/dev/null | sort | tail -n 1)"
[[ -n "$newest" ]] || { echo "no backup yet"; exit 1; }
ts="${newest:0:4}-${newest:4:2}-${newest:6:2}T${newest:9:2}:${newest:11:2}:${newest:13:2}Z"
age=$(( $(date -u +%s) - $(date -u -d "$ts" +%s) ))
if (( age > 2 * INTERVAL + 60 )); then echo "newest backup $newest is ${age}s old"; exit 1; fi
echo "newest backup $newest (${age}s old)"
