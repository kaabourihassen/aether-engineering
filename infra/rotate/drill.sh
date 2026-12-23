#!/usr/bin/env bash
# M7d rotation drill (M7 AC 5, IN-123), run by CI (job rotation-drill): on a live stack with the real agent runtime
# and executor, rotates every platform secret with infra/rotate/rotate.sh, as docs/runbooks/secret-rotation.md says,
# and checks after each that the new value is in use and the old one refused.
#
#   AETHER_SECRETS_DIR=<throwaway secrets> drill.sh
#
# Needs AETHER_OWNER_EMAIL, AETHER_OWNER_PASSWORD, built packages/contracts, and jq, curl, openssl, node.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
: "${AETHER_SECRETS_DIR:?the drill rotates throwaway secrets: set AETHER_SECRETS_DIR}" "${AETHER_OWNER_EMAIL:?}" "${AETHER_OWNER_PASSWORD:?}"
S="$(cd "$AETHER_SECRETS_DIR" && pwd)"
[[ "$S" != "$(cd "$ROOT/infra/compose/secrets" && pwd)" ]] || { echo "drill: refusing to rotate infra/compose/secrets" >&2; exit 2; }
export AETHER_SECRETS_DIR="$S" ROTATE_TOKEN_GRACE_SECONDS=0
# The GitHub App is configured (its key and webhook secret are rotated); no call reaches GitHub.
export GITHUB_APP_ID=1 GITHUB_APP_SLUG=aether-drill
COMPOSE=(docker compose -f "$ROOT/infra/compose/docker-compose.yml")
API="${CONTROL_PLANE_URL:-http://127.0.0.1:${AETHER_HTTP_PORT:-3000}}"
ROTATE=(bash "$ROOT/infra/rotate/rotate.sh")
TOOLS=(node "$ROOT/infra/rotate/drill-tools.mjs")
W="$(mktemp -d)"
chmod 700 "$W"
trap 'rm -rf "${W:?}"' EXIT
export AETHER_BACKUP_DIR="$W/backups"
mkdir -p "$AETHER_BACKUP_DIR"
SUMMARY=()
NOTE=""

fail() { echo "drill: $*" >&2; exit 1; }
expect() { # expect <what> <want> <got>
  if [[ "$3" != "$2" ]]; then fail "$1: expected $2, got $3"; fi
}
expect_in() { # expect_in <what> "<codes>" <got>: a validly signed token reaches the service, which refuses the unknown run
  if [[ " $2 " != *" $3 "* ]]; then fail "$1: expected one of $2, got $3"; fi
}
expect_not() {
  if [[ "$3" == "$2" ]]; then fail "$1: expected anything but $2"; fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
psql_owner() { "${COMPOSE[@]}" exec -T postgres psql -X -q -t -A -v ON_ERROR_STOP=1 -U aether_owner -d aether -c "$1"; }
keep() { cp "$S/$1" "$W/old_$1"; }

login() {
  local body
  body="$(jq -n --arg e "$AETHER_OWNER_EMAIL" --arg p "$AETHER_OWNER_PASSWORD" --arg t "$("${TOOLS[@]}" totp "$W/totp")" '{email: $e, password: $p, totpCode: $t}')"
  CSRF="$(curl -fsS -c "$W/jar" -H 'content-type: application/json' -d "$body" "$API/api/v1/auth/login" | jq -r .csrfToken)"
  [[ -n "$CSRF" && "$CSRF" != null ]] || fail "login failed"
}

# The real workers (not the drill's own probes) heartbeat after this point: they authenticate with what is current.
workers_fresh() {
  local since kind n
  since="$(psql_owner "SELECT now()")"
  for kind in "$@"; do
    for _ in $(seq 1 60); do
      n="$(psql_owner "SELECT count(*) FROM worker_heartbeats WHERE kind = '$kind' AND worker_id NOT LIKE 'drill-%' AND last_seen_at > '$since'")"
      [[ "$n" -gt 0 ]] && break
      sleep 2
    done
    [[ "$n" -gt 0 ]] || fail "no $kind heartbeat since the rotation"
  done
}

# A request from inside the executor's container (the core network); the bearer token is read from stdin.
in_executor() { # in_executor <method> <url> [body] < token-file
  "${COMPOSE[@]}" exec -T executor python -c '
import sys, urllib.request, urllib.error
token = sys.stdin.read().strip()
data = sys.argv[3].encode() if len(sys.argv) > 3 else None
req = urllib.request.Request(sys.argv[2], data=data, method=sys.argv[1], headers={"Authorization": "Bearer " + token, "content-type": "application/json"})
try:
    print(urllib.request.urlopen(req, timeout=10).status)
except urllib.error.HTTPError as e:
    print(e.code)
except (urllib.error.URLError, OSError):
    print("000")
' "$@"
}

heartbeat() { # heartbeat <kind> <token-file>: the drill's own worker probe
  local body
  body="$(jq -n --arg k "$1" '{workerId: ("drill-" + $k), kind: $k, version: "0.1.0", capacity: 1, inFlight: 0, meta: {}}')"
  code -X POST -H "authorization: Bearer $(cat "$2")" -H 'content-type: application/json' -d "$body" "$API/internal/v1/workers/heartbeat"
}

step() {
  local t0=$SECONDS
  NOTE=""
  echo "drill: rotating $1"
  "drill_$1"
  SUMMARY+=("| \`$1\` | ok | $(( SECONDS - t0 )) s | $NOTE |")
  echo "drill: $1 ok ($NOTE)"
}

drill_db_owner_password() {
  keep db_owner_password
  "${ROTATE[@]}" db_owner_password
  # Through the container's own address on the core network: the image trusts the socket and 127.0.0.1, and
  # asks for a password from anywhere else. The password goes on stdin.
  local try='PGPASSWORD="$(cat)" psql -X -h postgres -U aether_owner -d aether -tAc "SELECT 1" 2>/dev/null || echo refused'
  expect "old owner password" refused "$("${COMPOSE[@]}" exec -T postgres sh -c "$try" < "$W/old_db_owner_password")"
  expect "new owner password" 1 "$("${COMPOSE[@]}" exec -T postgres sh -c "$try" < "$S/db_owner_password")"
  "${COMPOSE[@]}" run --rm -e BACKUP_OWNER="$(id -u):$(id -g)" backup --once > /dev/null
  NOTE="old password refused, new accepted, a backup with the new one"
}

drill_db_app_password() {
  keep db_app_password
  "${ROTATE[@]}" db_app_password
  local try='PGPASSWORD="$(cat)" psql -X -h postgres -U aether_app -d aether -tAc "SELECT 1" 2>/dev/null || echo refused'
  expect "old app password" refused "$("${COMPOSE[@]}" exec -T postgres sh -c "$try" < "$W/old_db_app_password")"
  expect "new app password" 1 "$("${COMPOSE[@]}" exec -T postgres sh -c "$try" < "$S/db_app_password")"
  expect "control plane database" up "$(curl -fsS "$API/api/v1/health" | jq -r .checks.database)"
  expect "a session after the restart" 200 "$(code -b "$W/jar" "$API/api/v1/projects")"
  NOTE="old password refused, new accepted, the control plane serves with it"
}

drill_redis_password() {
  local cli='REDISCLI_AUTH="$(cat)" redis-cli --no-auth-warning "$@" 2>&1'
  "${COMPOSE[@]}" exec -T redis sh -c "$cli" sh SET aether:drill:marker kept < "$S/redis_password" > /dev/null
  keep redis_password
  "${ROTATE[@]}" redis_password
  expect_not "old redis password" PONG "$("${COMPOSE[@]}" exec -T redis sh -c "$cli" sh PING < "$W/old_redis_password")"
  expect "data kept (AOF)" kept "$("${COMPOSE[@]}" exec -T redis sh -c "$cli" sh GET aether:drill:marker < "$S/redis_password")"
  expect "control plane redis" up "$(curl -fsS "$API/api/v1/health" | jq -r .checks.redis)"
  workers_fresh agent_runtime
  NOTE="old password refused, queued data kept, control plane and runtime reconnected"
}

drill_kek() {
  "${ROTATE[@]}" kek begin
  login
  expect "TOTP seeds re-sealed" 1 "$(psql_owner "SELECT count(*) FROM audit.events WHERE action = 'kek.rotated' AND (data->>'resealed')::int >= 1 AND (data->>'unreadable')::int = 0")"
  "${ROTATE[@]}" kek finish
  [[ ! -s "$S/kek_previous" ]] || fail "kek_previous not emptied"
  login
  NOTE="TOTP seeds re-sealed (kek.rotated), TOTP login with the new KEK alone"
}

drill_token_signing_key() {
  keep token_signing_key
  local old_kid new_kid run
  old_kid="$("${TOOLS[@]}" kid "$W/old_token_signing_key")"
  "${TOOLS[@]}" jwt "$W/old_token_signing_key" > "$W/old_token"
  run="$(cat /proc/sys/kernel/random/uuid)"
  events() { code -X POST -H "authorization: Bearer $(cat "$1")" -H 'content-type: application/json' -d '{"events":[]}' "$API/internal/v1/runs/$run/events"; }
  files_read() { in_executor POST "http://127.0.0.1:8000/v1/workspaces/$run/files:read" '{"path":"README.md"}' < "$1"; }
  "${ROTATE[@]}" token_signing_key begin
  new_kid="$("${TOOLS[@]}" kid "$S/token_signing_key")"
  expect "JWKS during the rotation" "$(printf '%s\n' "$new_kid" "$old_kid" | sort | paste -sd,)" "$(curl -fsS "$API/internal/v1/.well-known/jwks.json" | jq -r '[.keys[].kid] | sort | join(",")')"
  "${TOOLS[@]}" jwt "$S/token_signing_key" > "$W/new_token"
  # Valid signature: the control plane refuses the request after authenticating it (not 401), the executor the missing tool (403).
  local valid="400 403 404 409 422"
  expect_in "old-key token at the control plane during" "$valid" "$(events "$W/old_token")"
  expect "old-key token at the executor during" 403 "$(files_read "$W/old_token")"
  expect_in "new-key token at the control plane during" "$valid" "$(events "$W/new_token")"
  expect "new-key token at the executor during (JWKS refetched for the new kid)" 403 "$(files_read "$W/new_token")"
  "${ROTATE[@]}" token_signing_key finish
  expect "JWKS after" "$new_kid" "$(curl -fsS "$API/internal/v1/.well-known/jwks.json" | jq -r '[.keys[].kid] | join(",")')"
  expect "old-key token at the control plane after" 401 "$(events "$W/old_token")"
  expect "old-key token at the executor after" 401 "$(files_read "$W/old_token")"
  expect_in "new-key token at the control plane after" "$valid" "$(events "$W/new_token")"
  expect "new-key token at the executor after" 403 "$(files_read "$W/new_token")"
  NOTE="old- and new-key tokens verified during the rotation, old-key ones refused after it (control plane and executor)"
}

drill_runtime_service_token() {
  keep runtime_service_token
  "${ROTATE[@]}" runtime_service_token
  expect "old runtime token" 401 "$(heartbeat agent_runtime "$W/old_runtime_service_token")"
  expect "new runtime token" 204 "$(heartbeat agent_runtime "$S/runtime_service_token")"
  workers_fresh agent_runtime
  NOTE="old token refused, new accepted, the runtime heartbeats with it"
}

drill_executor_service_token() {
  keep executor_service_token
  "${ROTATE[@]}" executor_service_token
  expect "old executor token at the control plane" 401 "$(heartbeat executor "$W/old_executor_service_token")"
  expect "new executor token at the control plane" 204 "$(heartbeat executor "$S/executor_service_token")"
  expect "old executor token at the executor" 401 "$(in_executor GET http://127.0.0.1:8000/v1/admin/workspaces < "$W/old_executor_service_token")"
  expect "new executor token at the executor" 200 "$(in_executor GET http://127.0.0.1:8000/v1/admin/workspaces < "$S/executor_service_token")"
  workers_fresh executor
  NOTE="old token refused both ways, new accepted, the executor heartbeats with it"
}

drill_egress_admin_token() {
  keep egress_admin_token
  "${ROTATE[@]}" egress_admin_token
  expect "old egress token" 401 "$(in_executor GET http://egress-proxy:3129/v1/sessions/drill < "$W/old_egress_admin_token")"
  expect "new egress token (no such session)" 404 "$(in_executor GET http://egress-proxy:3129/v1/sessions/drill < "$S/egress_admin_token")"
  workers_fresh executor
  NOTE="old token refused by the egress admin API, new accepted"
}

drill_evidence_signing_key() {
  keep evidence_signing_key
  post() { code -X POST -H "authorization: Bearer $(cat "$S/executor_service_token")" -H 'content-type: application/json' -d "$("${TOOLS[@]}" evidence "$1")" "$API/internal/v1/evidence/test-runs"; }
  "${ROTATE[@]}" evidence_signing_key begin
  # Past the signature, the drill's record names no workspace: 403. A bad signature: 401.
  expect "old-key evidence during" 403 "$(post "$W/old_evidence_signing_key")"
  expect "new-key evidence during" 403 "$(post "$S/evidence_signing_key")"
  workers_fresh executor
  "${ROTATE[@]}" evidence_signing_key finish
  expect "old-key evidence after" 401 "$(post "$W/old_evidence_signing_key")"
  expect "new-key evidence after" 403 "$(post "$S/evidence_signing_key")"
  NOTE="old-key evidence accepted during the rotation, refused after"
}

drill_github_webhook_secret() {
  keep github_webhook_secret
  printf '{"zen":"rotation drill"}' > "$W/hook.json"
  deliver() {
    code -X POST -H 'content-type: application/json' -H 'x-github-event: ping' -H "x-github-delivery: drill-$RANDOM$RANDOM" \
      -H "x-hub-signature-256: $("${TOOLS[@]}" hub-signature "$1" "$W/hook.json")" --data-binary @"$W/hook.json" "$API/webhooks/github"
  }
  "${ROTATE[@]}" github_webhook_secret begin
  expect "old-secret delivery during" 202 "$(deliver "$W/old_github_webhook_secret")"
  expect "new-secret delivery during" 202 "$(deliver "$S/github_webhook_secret")"
  "${ROTATE[@]}" github_webhook_secret finish
  expect "old-secret delivery after" 401 "$(deliver "$W/old_github_webhook_secret")"
  expect "new-secret delivery after" 202 "$(deliver "$S/github_webhook_secret")"
  NOTE="deliveries signed with the old secret accepted during the rotation, refused after"
}

drill_github_app_private_key() {
  openssl genrsa 2048 2> /dev/null > "$W/new_app_key"
  "${ROTATE[@]}" github_app_private_key --from "$W/new_app_key"
  cmp -s "$W/new_app_key" "$S/github_app_private_key" || fail "the App key file was not replaced"
  expect "control plane with the new App key" 200 "$(code "$API/api/v1/health")"
  NOTE="the control plane restarted with the new key (GitHub's side: runbook)"
}

provider_llm() {
  printf 'drill-placeholder-%s-not-a-real-credential' "$1" > "$W/new_$1"
  "${ROTATE[@]}" "$1" --from "$W/new_$1"
  cmp -s "$W/new_$1" "$S/$1" || fail "$1 was not replaced"
  workers_fresh agent_runtime
  NOTE="the runtime restarted with the new value and heartbeats (the provider's side: runbook)"
}
drill_anthropic_api_key() { provider_llm anthropic_api_key; }
drill_claude_code_oauth_token() { provider_llm claude_code_oauth_token; }

# --- The stack: control plane, real executor (with its proxies) and agent runtime (without the embedding server).
openssl genrsa 2048 2> /dev/null > "$W/app_key"
cat "$W/app_key" > "$S/github_app_private_key"
"${COMPOSE[@]}" up -d --build --wait postgres redis migrate control-plane docker-socket-proxy egress-proxy executor
"${COMPOSE[@]}" up -d --build --no-deps --wait agent-runtime
printf '%s' "$AETHER_OWNER_PASSWORD" | "${COMPOSE[@]}" exec -T control-plane node dist/cli.js create-owner --email "$AETHER_OWNER_EMAIL" --name "Drill Owner"
body="$(jq -n --arg e "$AETHER_OWNER_EMAIL" --arg p "$AETHER_OWNER_PASSWORD" '{email: $e, password: $p}')"
CSRF="$(curl -fsS -c "$W/jar" -H 'content-type: application/json' -d "$body" "$API/api/v1/auth/login" | jq -r .csrfToken)"
curl -fsS -b "$W/jar" -c "$W/jar" -X POST -H "x-csrf-token: $CSRF" "$API/api/v1/auth/totp/enroll" | jq -r .secret > "$W/totp"
curl -fsS -b "$W/jar" -X POST -H "x-csrf-token: $CSRF" -H 'content-type: application/json' \
  -d "$(jq -n --arg c "$("${TOOLS[@]}" totp "$W/totp")" '{code: $c}')" "$API/api/v1/auth/totp/verify" > /dev/null
login
workers_fresh agent_runtime executor

# --- One step per secret (docs/security/rotation.yaml).
step db_owner_password
step db_app_password
step redis_password
step kek
step token_signing_key
step runtime_service_token
step executor_service_token
step egress_admin_token
step evidence_signing_key
step github_webhook_secret
step github_app_private_key
step anthropic_api_key
step claude_code_oauth_token

expect "audit chain after the drill" true "$("${COMPOSE[@]}" exec -T control-plane node dist/cli.js audit-verify | jq -r .ok)"
echo "drill: every secret rotated (${#SUMMARY[@]} rotations)"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    printf '### Secret rotation drill (M7 AC 5)\n\nEach secret rotated with `infra/rotate/rotate.sh` on a live stack (control plane, agent runtime, executor).\n\n'
    printf '| Secret | Result | Time | Checked |\n|---|---|---|---|\n'
    printf '%s\n' "${SUMMARY[@]}"
  } >> "$GITHUB_STEP_SUMMARY"
fi
