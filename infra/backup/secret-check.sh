#!/usr/bin/env bash
# M7b (IN-121): prints the check value of a secret file, as the control plane records it (secret-checks.service.ts):
#   sha256("aether-secret-check:v1:<name>:<file content without surrounding whitespace>")
set -euo pipefail
name="${1:?usage: secret-check.sh <name> <file>}"
value="$(cat "${2:?usage: secret-check.sh <name> <file>}")"
value="${value#"${value%%[![:space:]]*}"}"
value="${value%"${value##*[![:space:]]}"}"
printf 'aether-secret-check:v1:%s:%s' "$name" "$value" | sha256sum | cut -d' ' -f1
