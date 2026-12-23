#!/usr/bin/env bash
# M7b final review (IN-121): backup.sh against a database it cannot reach, in loop mode as the compose service runs
# it. Nothing may be published (no <UTC time>/ directory, no partial left), backups are private to their owner, and
# the healthcheck reports a stale or missing backup. Needs only Docker (a throwaway container; no compose stack).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'docker run --rm -v "$WORK_M:/w" --entrypoint rm pgvector/pgvector:pg16 -rf /w/out >/dev/null 2>&1 || true; rm -rf "${WORK:?}"' EXIT
mkdir -p "$WORK/out" "$WORK/secrets"
printf 'pw' > "$WORK/secrets/db_owner_password"
# Docker on Windows (Git Bash) wants Windows paths and no MSYS path rewriting.
if command -v cygpath > /dev/null; then export MSYS_NO_PATHCONV=1; HERE_M="$(cygpath -w "$HERE")"; WORK_M="$(cygpath -w "$WORK")"; else HERE_M="$HERE"; WORK_M="$WORK"; fi
run() { docker run --rm -v "$HERE_M:/opt/aether-backup:ro" -v "$WORK_M/out:/backups" -v "$WORK_M/secrets:/run/secrets:ro" "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# 1. A good backup exists (a fake one: only its name and age matter to the loop and the healthcheck).
mkdir -p "$WORK/out/20260101T000000Z"
# 2. The loop against an unreachable database, a few intervals long.
run -e PGHOST=nowhere.invalid -e BACKUP_INTERVAL_SECONDS=2 -e BACKUP_KEEP=1 --entrypoint timeout pgvector/pgvector:pg16 12 bash /opt/aether-backup/backup.sh > "$WORK/log" 2>&1 || true
published="$(find "$WORK/out" -maxdepth 1 -mindepth 1 -name '2*Z' | wc -l)"
[[ "$published" -eq 1 ]] || { cat "$WORK/log"; fail "a failed backup was published ($published backup directories)"; }
[[ -d "$WORK/out/20260101T000000Z" ]] || fail "the good backup was pruned"
[[ -z "$(find "$WORK/out" -maxdepth 1 -name '.*.partial')" ]] || { ls -la "$WORK/out"; cat "$WORK/log"; fail "a partial backup was left behind"; }
grep -q "backup: failed" "$WORK/log" || { cat "$WORK/log"; fail "the failure was not reported"; }
# 2b. The database answers but pg_dump fails mid-dump (disk full, dropped connection): stand-in psql and pg_dump.
mkdir -p "$WORK/fake"
cat > "$WORK/fake/psql" <<'FAKE'
#!/usr/bin/env bash
while IFS= read -r line; do
  case "$line" in
    *pg_export_snapshot*) echo "00000003-00000002-1" ;;
    *fingerprint.sql*) echo '{"schema":"x"}' ;;
    '\q') exit 0 ;;
  esac
done
FAKE
cat > "$WORK/fake/pg_dump" <<'FAKE'
#!/usr/bin/env bash
for a in "$@"; do case "$a" in -f) next=1 ;; *) [[ -n "${next:-}" ]] && { printf 'truncated' > "$a"; next=; } ;; esac; done
echo "pg_dump: error: could not write to output file: No space left on device" >&2
exit 1
FAKE
chmod +x "$WORK/fake/psql" "$WORK/fake/pg_dump"
FAKE_M="$WORK_M/fake"
run -v "$FAKE_M:/fake:ro" -e PATH=/fake:/usr/lib/postgresql/16/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  -e BACKUP_INTERVAL_SECONDS=2 -e BACKUP_KEEP=1 --entrypoint timeout pgvector/pgvector:pg16 12 bash /opt/aether-backup/backup.sh > "$WORK/log2" 2>&1 || true
published="$(find "$WORK/out" -maxdepth 1 -mindepth 1 -name '2*Z' | wc -l)"
[[ "$published" -eq 1 ]] || { cat "$WORK/log2"; fail "a backup whose pg_dump failed was published ($published backup directories)"; }
[[ -d "$WORK/out/20260101T000000Z" ]] || fail "the good backup was pruned after failed dumps"
[[ -z "$(find "$WORK/out" -maxdepth 1 -name '.*.partial')" ]] || fail "a partial backup was left behind after a failed dump"

# 3. The healthcheck: an old newest backup is unhealthy, a fresh one healthy.
run -e BACKUP_INTERVAL_SECONDS=900 --entrypoint bash pgvector/pgvector:pg16 /opt/aether-backup/healthcheck.sh && fail "a stale backup reported healthy"
run -e BACKUP_INTERVAL_SECONDS=900 --entrypoint bash pgvector/pgvector:pg16 -c 'mkdir -p /backups/$(date -u +%Y%m%dT%H%M%SZ) && bash /opt/aether-backup/healthcheck.sh' || fail "a fresh backup reported unhealthy"
echo "ok: a failed backup publishes nothing, keeps the good ones, and the healthcheck sees staleness"
