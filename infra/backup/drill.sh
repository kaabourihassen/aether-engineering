#!/usr/bin/env bash
# M7b restore drill (M7 AC 2, IN-121), run by CI on two runners (docs/runbooks/backup-restore.md):
#   drill.sh backup  <out-dir>   on machine A: a stack with data, one backup → <out-dir>/backup, <out-dir>/expect.env
#   drill.sh restore <out-dir>   on machine B (fresh): restore.sh, start, verify, time it against the 1 h RTO
# Needs AETHER_OWNER_EMAIL and AETHER_OWNER_PASSWORD, and the secrets in infra/compose/secrets.
set -euo pipefail

MODE="${1:?usage: drill.sh backup|restore <dir>}"
DIR="$(mkdir -p "${2:?usage: drill.sh backup|restore <dir>}" && cd "$2" && pwd)"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE=(docker compose -f "$ROOT/infra/compose/docker-compose.yml")
API="${CONTROL_PLANE_URL:-http://127.0.0.1:3000}"
: "${AETHER_OWNER_EMAIL:?}" "${AETHER_OWNER_PASSWORD:?}"
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT

login() {
  local body
  body="$(jq -n --arg e "$AETHER_OWNER_EMAIL" --arg p "$AETHER_OWNER_PASSWORD" '{email: $e, password: $p}')"
  CSRF="$(curl -fsS -c "$JAR" -H 'content-type: application/json' -d "$body" "$API/api/v1/auth/login" | jq -r .csrfToken)"
}
get() { curl -fsS -b "$JAR" "$API$1"; }

case "$MODE" in
  backup)
    "${COMPOSE[@]}" up -d --build --wait postgres redis migrate control-plane
    printf '%s' "$AETHER_OWNER_PASSWORD" | "${COMPOSE[@]}" exec -T control-plane node dist/cli.js create-owner --email "$AETHER_OWNER_EMAIL" --name "Drill Owner"
    login
    KEY="DRILL$(date +%s | tail -c 5)"
    curl -fsS -b "$JAR" -H 'content-type: application/json' -H "x-csrf-token: $CSRF" \
      -d "$(jq -n --arg k "$KEY" '{key: $k, name: "Restore drill"}')" "$API/api/v1/projects" > /dev/null
    # An artifact: bytes in the data volume, its row in the database.
    BYTES="restore drill artifact $(date -u +%FT%TZ)"
    SHA="$(printf '%s' "$BYTES" | sha256sum | cut -d' ' -f1)"
    ART="$(cat /proc/sys/kernel/random/uuid)"
    "${COMPOSE[@]}" up --no-start backup
    printf '%s' "$BYTES" | docker run --rm -i -v "${AETHER_DATA_VOLUME:-aether-data}:/var/lib/aether" --entrypoint sh pgvector/pgvector:pg16 \
      -c "mkdir -p /var/lib/aether/artifacts/2026/12 && cat > /var/lib/aether/artifacts/2026/12/$SHA"
    "${COMPOSE[@]}" exec -T postgres psql -X -q -U aether_owner -d aether \
      -v project_key="$KEY" -v artifact_id="$ART" -v artifact_sha="$SHA" -v artifact_size="${#BYTES}" < "$ROOT/infra/backup/drill-seed.sql"
    VERIFY="$("${COMPOSE[@]}" exec -T control-plane node dist/cli.js audit-verify)"
    BACKUP_DIR_HOST="$ROOT/backups"
    "${COMPOSE[@]}" run --rm -e BACKUP_OWNER="$(id -u):$(id -g)" backup --once
    LATEST="$(find "$BACKUP_DIR_HOST" -maxdepth 1 -mindepth 1 -type d -name '2*Z' | sort | tail -n 1)"
    rm -rf "${DIR:?}/backup"
    cp -r "$LATEST" "$DIR/backup"
    printf 'KEY=%s\nART=%s\nSHA=%s\nCHECKED=%s\n' "$KEY" "$ART" "$SHA" "$(jq -r .checked <<< "$VERIFY")" > "$DIR/expect.env"
    echo "drill: backup of project $KEY in $DIR/backup ($(jq -r .checked <<< "$VERIFY") audit rows)"
    ;;
  restore)
    # shellcheck disable=SC1091
    source "$DIR/expect.env"
    START="$(date +%s)"
    # First, the wrong secrets: a KEK that is not the backup's must be refused before any database is touched.
    WRONG="$(mktemp -d)"
    cp -r "$ROOT/infra/compose/secrets/." "$WRONG/"
    head -c 32 /dev/urandom | base64 > "$WRONG/kek"
    set +e
    AETHER_SECRETS_DIR="$WRONG" "$ROOT/infra/backup/restore.sh" "$DIR/backup"
    code=$?
    set -e
    rm -rf "${WRONG:?}"
    [[ "$code" -eq 2 ]] || { echo "drill: a restore with a foreign KEK exited $code, not 2" >&2; exit 1; }
    [[ -z "$("${COMPOSE[@]}" ps -q postgres)" ]] || { echo "drill: the refused restore started the database" >&2; exit 1; }
    "${COMPOSE[@]}" build control-plane
    "$ROOT/infra/backup/restore.sh" "$DIR/backup"
    "${COMPOSE[@]}" up -d --wait control-plane
    VERIFY="$("${COMPOSE[@]}" exec -T control-plane node dist/cli.js audit-verify)"
    [[ "$(jq -r .ok <<< "$VERIFY")" == "true" ]] || { echo "drill: the restored audit chain does not verify: $VERIFY" >&2; exit 1; }
    (( $(jq -r .checked <<< "$VERIFY") >= CHECKED )) || { echo "drill: audit rows lost ($VERIFY, expected >= $CHECKED)" >&2; exit 1; }
    login
    get /api/v1/projects | jq -e --arg k "$KEY" '[.items[]? // .[]? | select(.key == $k)] | length == 1' > /dev/null \
      || { echo "drill: project $KEY missing after restore" >&2; exit 1; }
    # The artifact: its row through the API, its bytes in the restored data volume (the executor serves them; the
    # drill's stack runs no executor).
    get "/api/v1/artifacts/$ART" | jq -e --arg s "$SHA" '.sha256 == $s' > /dev/null || { echo "drill: artifact $ART missing after restore" >&2; exit 1; }
    GOT="$(docker run --rm -v "${AETHER_DATA_VOLUME:-aether-data}:/var/lib/aether:ro" --entrypoint sh pgvector/pgvector:pg16 \
      -c "sha256sum /var/lib/aether/artifacts/2026/12/$SHA" | cut -d' ' -f1)"
    [[ "$GOT" == "$SHA" ]] || { echo "drill: artifact content differs after restore ($GOT != $SHA)" >&2; exit 1; }
    ELAPSED=$(( $(date +%s) - START ))
    echo "drill: restored and verified in ${ELAPSED}s (RTO target 3600s): audit $(jq -c . <<< "$VERIFY"), project $KEY, artifact $ART"
    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
      printf '### Restore drill (M7 AC 2)\n\nRestored on a fresh runner and verified in **%ss** (RTO target 3600 s). Audit chain: `%s`. Backup interval (RPO): %ss.\n' \
        "$ELAPSED" "$(jq -c . <<< "$VERIFY")" "${BACKUP_INTERVAL_SECONDS:-900}" >> "$GITHUB_STEP_SUMMARY"
    fi
    (( ELAPSED <= 3600 )) || { echo "drill: RTO exceeded" >&2; exit 1; }
    ;;
  *) echo "usage: drill.sh backup|restore <dir>" >&2; exit 2 ;;
esac
