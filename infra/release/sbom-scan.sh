#!/usr/bin/env bash
# M7e (M7 AC 6, doc 13 TH11): an SBOM of every image the platform builds, and a vulnerability scan gated by
# scripts/vuln-gate.mjs: HIGH and CRITICAL findings block unless fixed, triaged (docs/security/vuln-triage.yaml) or
# verified Debian duplicates. Run from the repository root after `docker compose ... --profile build build`.
#   bash infra/release/sbom-scan.sh <out-dir>
# Writes, per image: <name>.spdx.json (the SBOM), <name>.syft.json, <name>.grype.json (the full report) and
# <name>.gate.md. Exits 1 if any image has a blocking finding (all images are still scanned).
set -euo pipefail
out="${1:?usage: sbom-scan.sh <out-dir>}"
mkdir -p "$out"
SYFT_VERSION=1.58.0
GRYPE_VERSION=0.124.0
bin="$(mktemp -d)"
trap 'rm -rf "${bin:?}"' EXIT
(
  cd "$bin"
  curl -fsSLO "https://github.com/anchore/syft/releases/download/v${SYFT_VERSION}/syft_1.58.0_linux_amd64.tar.gz"
  curl -fsSLO "https://github.com/anchore/grype/releases/download/v${GRYPE_VERSION}/grype_0.124.0_linux_amd64.tar.gz"
  printf '%s\n' \
    "8bf6b1b9f1cd0b9eaca595f8f4b45f5d2815850a5b0f78d31fac0023772d24e8  syft_1.58.0_linux_amd64.tar.gz" \
    "eac3d7bfde660dcf286c32da3e470e1dd957fe5fe31bf4b32967587b35fb28fe  grype_0.124.0_linux_amd64.tar.gz" | sha256sum -c -
  tar -xzf syft_1.58.0_linux_amd64.tar.gz syft
  tar -xzf grype_0.124.0_linux_amd64.tar.gz grype
)
"$bin/grype" db update
status=0
for tag in aether/control-plane:dev aether/agent-runtime:dev aether/executor:dev aether/egress-proxy:dev \
           aether/dashboard:dev aether/sandbox-node:0.1.0 aether/sandbox-python:0.1.0 aether/sandbox-polyglot:0.1.0; do
  name="${tag#aether/}" && name="${name%%:*}"
  "$bin/syft" "docker:$tag" -q -o "syft-json=$out/$name.syft.json" -o "spdx-json=$out/$name.spdx.json"
  "$bin/grype" "sbom:$out/$name.syft.json" -q -o json --file "$out/$name.grype.json"
  node scripts/vuln-gate.mjs --image "$name" --grype "$out/$name.grype.json" --sbom "$out/$name.syft.json" \
    > "$out/$name.gate.md" || status=1
  cat "$out/$name.gate.md"
done
exit "$status"
