#!/usr/bin/env bash
# M7b (IN-121): restores a backup written by backup.sh into a FRESH stack (docs/runbooks/backup-restore.md).
# Run from the repository on the target machine, after restoring the secrets backup into infra/compose/secrets:
#   infra/backup/restore.sh backups/<UTC time>
# Then start the stack (`docker compose -f infra/compose/docker-compose.yml up -d`). Exit codes: 2 a secret is
# missing, 3 the database is not empty, 4 the backup fails its checksums or the restored data its fingerprint.
set -euo pipefail

B="$(cd "${1:?usage: restore.sh <backup-dir>}" && pwd)"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SECRETS="${AETHER_SECRETS_DIR:-$ROOT/infra/compose/secrets}"
COMPOSE=(docker compose -f "$ROOT/infra/compose/docker-compose.yml")

# 1. The secrets the data depends on, before anything is touched: the KEK decrypts stored credentials; the signing
#    keys and service tokens must match the ones the backed-up state was issued with.
for s in db_owner_password db_app_password redis_password kek token_signing_key runtime_service_token executor_service_token evidence_signing_key; do
  if [[ ! -s "$SECRETS/$s" ]]; then
    echo "restore: missing secret $s (restore the secrets backup first: docs/runbooks/backup-restore.md)" >&2
    exit 2
  fi
done

# 2. The backup's own integrity.
if ! (cd "$B" && sha256sum -c --quiet SHA256SUMS); then
  echo "restore: $B fails its checksums" >&2
  exit 4
fi

# 3. Only into an empty database.
"${COMPOSE[@]}" up -d --wait postgres
sql() { "${COMPOSE[@]}" exec -T postgres psql -X -q -A -t -v ON_ERROR_STOP=1 -U aether_owner -d aether "$@"; }
if [[ "$(sql -c "SELECT to_regclass('public.schema_migrations') IS NOT NULL")" == "t" ]]; then
  echo "restore: the database is not empty; restore only into a fresh stack (new volumes)" >&2
  exit 3
fi
sql -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aether_app') THEN CREATE ROLE aether_app NOLOGIN; END IF; END \$\$;"
"${COMPOSE[@]}" exec -T postgres pg_restore --exit-on-error -U aether_owner -d aether < "$B/db.dump"

# 4. The restored data is what was backed up (checked before anything can write to it).
got="$(sql < "$ROOT/infra/backup/fingerprint.sql")"
if [[ "$got" != "$(cat "$B/fingerprint.json")" ]]; then
  echo "restore: the restored database does not match the backup's fingerprint" >&2
  printf 'expected: %s\nrestored: %s\n' "$(cat "$B/fingerprint.json")" "$got" >&2
  exit 4
fi

# 5. The artifact store, into the stack's data volume.
"${COMPOSE[@]}" up --no-start backup
docker run --rm -v "${AETHER_DATA_VOLUME:-aether-data}:/var/lib/aether" -v "$B:/restore:ro" --entrypoint tar pgvector/pgvector:pg16 \
  -C /var/lib/aether -xf /restore/artifacts.tar

# 6. Migrations (none pending for a backup of this version) and the app role's password.
"${COMPOSE[@]}" run --rm migrate
echo "restore: $B restored; start the stack"
