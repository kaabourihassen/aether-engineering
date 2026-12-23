#!/usr/bin/env bash
# M7d (M7 AC 5, IN-123): rotates one platform secret. docs/runbooks/secret-rotation.md says when and how.
#
#   rotate.sh <secret> [--from <file>]            one-phase secrets: new value, restart its consumers
#   rotate.sh <secret> begin [--from <file>]      two-phase: the current value becomes <secret>_previous, still accepted
#   rotate.sh <secret> finish                     two-phase: the new value is in use; the previous one is removed
#
# Values are generated unless --from names a file holding the new one (provider-issued secrets need it). No value is
# ever printed. Only running consumers are restarted. Env: AETHER_SECRETS_DIR (default infra/compose/secrets),
# COMPOSE_PROJECT_NAME, ROTATE_TOKEN_GRACE_SECONDS (token_signing_key finish: default 960, the token TTL + margin).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SECRETS="${AETHER_SECRETS_DIR:-$ROOT/infra/compose/secrets}"
COMPOSE=(docker compose -f "$ROOT/infra/compose/docker-compose.yml")
export AETHER_SECRETS_DIR="$SECRETS"

die() { echo "rotate: $*" >&2; exit 1; }
say() { echo "rotate: $*"; }

usage() { die "usage: rotate.sh <secret> [begin|finish] [--from <file>]"; }

NAME="${1:-}"; [[ -n "$NAME" ]] || usage
shift
PHASE=""
FROM=""
while (( $# )); do
  case "$1" in
    begin|finish) PHASE="$1" ;;
    --from) FROM="${2:?--from needs a file}"; shift ;;
    *) usage ;;
  esac
  shift
done

# A new value for a generated secret, as scripts/init-secrets.mjs makes it.
generate() {
  case "$1" in
    db_owner_password|db_app_password|redis_password) openssl rand -hex 24 ;;
    kek) openssl rand -base64 32 ;;
    token_signing_key) openssl genpkey -algorithm ed25519 ;;
    runtime_service_token|executor_service_token|evidence_signing_key|egress_admin_token)
      openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' ;;
    github_webhook_secret) openssl rand -hex 32 ;;
    *) die "$1 is issued by its provider: give the new value with --from <file>" ;;
  esac
}

# The new value into $1 (a private temp file): from --from, or generated.
new_value() {
  if [[ -n "$FROM" ]]; then
    [[ -s "$FROM" ]] || die "--from $FROM is empty or missing"
    cp "$FROM" "$1"
  else
    generate "$NAME" > "$1"
  fi
}

# Writes in place (same inode: a running container's bind mount sees it), from a file, never from an argument.
put() {
  local file="$SECRETS/$1"
  [[ -f "$file" ]] || die "$file does not exist (run scripts/init-secrets.mjs first)"
  cat "$2" > "$file"
}

# The running services; dies when docker compose cannot answer (an unknown state is never "not running").
running() {
  local out
  out="$("${COMPOSE[@]}" ps --services --status running)" || die "docker compose ps failed: cannot tell which services run"
  printf '%s\n' "$out"
}

# Two-phase rotations need the control plane: it must load the new value before the old one may go.
require_control_plane() {
  local up
  up="$(running)"
  grep -qx control-plane <<< "$up" || die "the control plane is not running (COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-aether}): start the stack first; nothing was changed"
}

# Recreates those of the services given that are running, in order, waiting for each to be healthy.
restart() {
  local up
  up="$(running)"
  for svc in "$@"; do
    if grep -qx "$svc" <<< "$up"; then
      say "restarting $svc"
      "${COMPOSE[@]}" up -d --no-deps --force-recreate --wait "$svc" > /dev/null
    fi
  done
}

psql_owner() { "${COMPOSE[@]}" exec -T postgres psql -X -q -t -A -v ON_ERROR_STOP=1 -U aether_owner -d aether "$@"; }

# The control plane records a check value per secret at start: it proves the running process loaded the new value.
loaded() {
  local want got
  want="$(bash "$ROOT/infra/backup/secret-check.sh" "$1" "$SECRETS/$1")"
  got="$(psql_owner -c "SELECT check_sha256 FROM platform_secret_checks WHERE name = '$1'")"
  [[ "$got" == "$want" ]]
}

TMP="$(mktemp -d)"
chmod 700 "$TMP"
trap 'rm -rf "${TMP:?}"' EXIT

one_phase() {
  [[ -z "$PHASE" ]] || die "$NAME rotates in one phase: no begin/finish"
  new_value "$TMP/new"
  case "$NAME" in
    db_owner_password)
      # The role first (the new password is sent on stdin, never on a command line), then the file.
      printf "ALTER ROLE aether_owner PASSWORD '%s';\n" "$(cat "$TMP/new")" | psql_owner > /dev/null
      put db_owner_password "$TMP/new"
      restart backup ;;
    db_app_password)
      put db_app_password "$TMP/new"
      say "setting the app role's password (migrate)"
      "${COMPOSE[@]}" run --rm --no-deps migrate > /dev/null
      restart control-plane ;;
    redis_password)
      put redis_password "$TMP/new"
      restart redis control-plane agent-runtime ;;
    runtime_service_token)
      put runtime_service_token "$TMP/new"
      restart control-plane agent-runtime ;;
    executor_service_token)
      put executor_service_token "$TMP/new"
      restart control-plane executor ;;
    egress_admin_token)
      put egress_admin_token "$TMP/new"
      restart egress-proxy executor ;;
    anthropic_api_key|claude_code_oauth_token)
      put "$NAME" "$TMP/new"
      restart agent-runtime ;;
    github_app_private_key)
      put github_app_private_key "$TMP/new"
      restart control-plane ;;
    *) die "unknown secret $NAME" ;;
  esac
  say "$NAME rotated. Back up the secrets directory again (docs/runbooks/backup-restore.md)."
}

two_phase() {
  local prev="${NAME}_previous"
  case "$PHASE" in
    begin)
      [[ ! -s "$SECRETS/$prev" ]] || die "a rotation of $NAME is under way: run 'rotate.sh $NAME finish' first"
      require_control_plane
      new_value "$TMP/new"
      cp "$SECRETS/$NAME" "$TMP/old"
      put "$prev" "$TMP/old"
      put "$NAME" "$TMP/new"
      case "$NAME" in
        evidence_signing_key) restart control-plane executor ;;
        *) restart control-plane ;;
      esac
      case "$NAME" in
        kek|token_signing_key|evidence_signing_key)
          loaded "$NAME" || die "the control plane did not load the new $NAME (the old value is still accepted)" ;;
      esac
      case "$NAME" in
        github_webhook_secret) say "now paste the new secret (the file $SECRETS/github_webhook_secret) into the GitHub App's webhook settings, then run: rotate.sh $NAME finish" ;;
        token_signing_key) say "tokens signed with the old key still verify; after ${ROTATE_TOKEN_GRACE_SECONDS:-960} s, run: rotate.sh $NAME finish" ;;
        *) say "the old value is still accepted; run: rotate.sh $NAME finish" ;;
      esac ;;
    finish)
      [[ -s "$SECRETS/$prev" ]] || die "no rotation of $NAME is under way"
      require_control_plane
      if [[ "$NAME" == token_signing_key ]]; then
        local age=$(( $(date +%s) - $(stat -c %Y "$SECRETS/$prev") ))
        (( age >= ${ROTATE_TOKEN_GRACE_SECONDS:-960} )) || die "tokens signed with the old key may still be in use: wait $(( ${ROTATE_TOKEN_GRACE_SECONDS:-960} - age )) s more"
      fi
      case "$NAME" in
        kek|token_signing_key|evidence_signing_key)
          loaded "$NAME" || die "the control plane is not running with the new $NAME: restart it before finishing (the old value is kept)" ;;
      esac
      : > "$TMP/empty"
      put "$prev" "$TMP/empty"
      # The executor caches the control plane's public keys: restarting it drops the old one.
      if [[ "$NAME" == token_signing_key ]]; then restart control-plane executor; else restart control-plane; fi
      say "$NAME rotated; the old value is no longer accepted. Back up the secrets directory again (docs/runbooks/backup-restore.md)." ;;
    *) die "$NAME rotates in two phases: rotate.sh $NAME begin, then rotate.sh $NAME finish" ;;
  esac
}

case "$NAME" in
  kek|token_signing_key|evidence_signing_key|github_webhook_secret) two_phase ;;
  db_owner_password|db_app_password|redis_password|runtime_service_token|executor_service_token|egress_admin_token|anthropic_api_key|claude_code_oauth_token|github_app_private_key) one_phase ;;
  *) die "unknown secret $NAME (docs/security/rotation.yaml lists them)" ;;
esac
