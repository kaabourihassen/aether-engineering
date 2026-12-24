# M7e: supply chain, performance baseline and release v1.0.0 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close M7: the remaining TH11 supply-chain controls (M7 AC 1), the performance baseline and the incident runbook (M7 scope), and a v1.0.0 release with notes, SBOM and a vulnerability scan with no unresolved HIGH/CRITICAL (M7 AC 6).

**Architecture:** Every third-party image is pinned by digest and every global tool installs from a lockfile. A new CI job builds each image, writes an SPDX SBOM (syft) and gates its grype scan with `scripts/vuln-gate.mjs`. The gate accepts a HIGH or CRITICAL finding only in two cases: it checks for itself that a binary-classifier match duplicates a patched Debian package, or the finding has an entry in `docs/security/vuln-triage.yaml` with a reason and an expiry date. The release workflow attaches the SBOMs and scan reports to a GitHub release; the PO publishes it.

**Tech Stack:** syft 1.58.0, grype 0.124.0 (release binaries, checked against release checksums), Renovate, Node 24 scripts, vitest.

**Spec:** `docs/blueprint/15-milestones.md` M7 (scope; AC 1 and AC 6), `docs/blueprint/13-security-model.md` TH11.

## Global Constraints

- "Never fabricate execution or testing evidence." Baseline figures and scan counts come from a named CI run.
- Publishing the v1.0.0 release is the PO's step: ask first (authorization memory).
- An accepted risk is signed off by the PO, never by the agent (`signoff: "<name>, <YYYY-MM-DD>"` or `pending`).
- Don't rebuild the `aether/*:dev` tags locally (the dev stack); local scans use `aether-scan/*`.
- LF line endings; commits end with the Co-Authored-By line.

## Review Focus

1. A triage entry past its expiry, or naming no image, must fail the gate. A forgotten exception must not hide a finding forever.
2. A binary-classifier match must count as a duplicate only when the same image holds a Debian package of the same upstream version. A vendored copy outside dpkg must still fail.
3. A grype run that produced no JSON, or an empty one, must fail the gate, not pass it.
4. Renovate must never automerge, and must not touch `infra/tools/*` lockfiles or Dockerfile checksum ARGs in a way the tests would not catch.
5. A release must come from a tag on main whose CI passed, and its SBOMs must come from the images of that commit.

---

### Task 1: Third-party compose images pinned by digest — DONE (a5fd86c)

`image-pins.test.ts` "every third-party image compose pulls is pinned by digest (M7e); images the platform builds are exempt"; threat-controls row tested.

### Task 2: Global tools from lockfiles — DONE (109104c)

`infra/tools/{pnpm,claude-code}/package-lock.json` (npm ci), `infra/tools/semgrep/requirements.txt` (uv pip compile --universal --generate-hashes; `--require-hashes`). `lockfiles.test.ts` "each global tool has a lockfile pinned to the version its image expects (M7e)".

### Task 3: The vulnerability gate

**Files:** Create `scripts/vuln-gate.mjs`, `docs/security/vuln-triage.yaml`, `apps/control-plane/test/unit/vuln-gate.test.ts`.

**Interfaces:**
- Produces `gate({ image, grype, sbom, triage, today }) → { blocking: Finding[], duplicates: Finding[], triaged: Finding[] }`. `grype` is grype's JSON output, `sbom` syft's JSON for the same image, `triage` the parsed YAML. A `Finding` is `{ id, severity, name, version, type, path }`.
- CLI: `node scripts/vuln-gate.mjs --image <name> --grype <file> --sbom <file> [--triage docs/security/vuln-triage.yaml]`. It prints a table, writes markdown to `$GITHUB_STEP_SUMMARY` when that is set, and exits 1 if anything blocks.
- Triage entry: `{ id, images: [..], package, reason, kind: not-affected | accepted-risk, expires: YYYY-MM-DD, signoff? }`. An `accepted-risk` entry needs a `signoff` that isn't `pending`; a `not-affected` entry needs a `reason` of at least 40 characters.

- [ ] Tests:
  - "blocks a HIGH or CRITICAL finding with no triage";
  - "counts a binary-classifier match as a duplicate only when dpkg has the same upstream version";
  - "a vendored binary outside dpkg still blocks";
  - "an expired triage entry blocks";
  - "an accepted risk needs a PO signoff";
  - "an empty or missing scan blocks";
  - "Medium and below never block";
  - "every triage entry names an image the CI job scans".
- [ ] RED, implement, GREEN. Commit.

### Task 4: Fix what can be fixed in the images

**Files:** `apps/dashboard/Dockerfile`, `apps/control-plane/Dockerfile`, `services/Dockerfile`, `infra/sandbox/*/Dockerfile`, `docs/security/vuln-triage.yaml`.

- Dashboard: `apk upgrade --no-cache` in the final stage, as root, then back to the image's user. Fixes the 23 alpine packages (curl, OpenSSL, busybox, musl, libxml2…).
- Control plane: remove npm and npx from the runtime stage. Node runs `dist/`, and npm brings the vulnerable `tar`.
- Executor: build gitleaks 8.30.1 and osv-scanner 2.8.1 from source with a pinned `golang:1.27-bookworm` digest (`go install …@vX`, with module checksums verified by GOSUMDB). This replaces the release binaries built with go1.24.11 and go1.27.3.
- uv: bump the `COPY --from=ghcr.io/astral-sh/uv` pin to 0.14.0 by digest in the Dockerfiles (quinn-proto).
- Triage entries for what has no fix:
  - npm's bundled `tar` in sandbox-node and sandbox-polyglot: accepted-risk, signoff `pending` until the PO signs. The sandboxes need npm; no npm release bundles tar ≥ 8; and installs run in the hardened sandbox, which reaches only the registries.
  - `mcp` 1.29.0 in semgrep's venv: not-affected, because semgrep pins it exactly and the executor never runs `semgrep mcp`.
- [ ] Rebuild with `aether-scan/*` tags, scan, and gate each image locally; record the result in the ledger. Commit.

### Task 5: CI job `supply-chain`, SBOM and scan

**Files:** `.github/workflows/ci.yml`, `apps/control-plane/test/unit/supply-chain.test.ts`.

- [ ] Test "the supply-chain job builds every platform image, writes an SBOM and gates its scan". It parses ci.yml and checks that:
  - the job exists and needs node and python;
  - its image list equals the images compose builds (the `aether/*` image tags in docker-compose.yml);
  - each image gets `syft … -o spdx-json` and `grype … -o json`, then `vuln-gate.mjs`;
  - the syft and grype downloads are checksum-verified at the versions above;
  - the SBOMs are uploaded as an artifact.
- [ ] RED, implement, GREEN; push; the job passes in CI. Commit.

### Task 6: Renovate with human review

**Files:** `renovate.json`, `apps/control-plane/test/unit/supply-chain.test.ts`.

- [ ] Test "Renovate never automerges and pins digests". It checks that:
  - `renovate.json` extends `config:recommended`;
  - `automerge` is never true at any level;
  - `dependencyDashboard` is on;
  - docker `pinDigests` is true;
  - `infra/tools/**` and the checksum-pinned ARGs are grouped under one label, `needs-checksums`, with a note to regenerate the lockfiles and checksums.
- [ ] Mark the TH11 rows tested: Renovate, SBOM and vulnerability scan. Commit.

### Task 7: Performance baseline

**Files:** `scripts/perf-baseline.mjs`, CI step in the `e2e-smoke` job (or its own job), `docs/testing/performance-baseline.md`.

- [ ] Against a live stack, with the echo agent only (no LLM usage), measure:
  - p50 and p95 of `GET /health`, `GET /projects`, `GET /tasks/{id}` and `GET /audit` (200 calls each);
  - run dispatch latency, from creating a run to RUNNING (20 echo runs);
  - run-event ingest: 1 000 events in batches of 50.
- [ ] Output JSON plus a markdown summary. Each figure gets only a loose ceiling (10× the first measured value), so a regression fails CI without flaking.
- [ ] Record the CI run's figures in the doc. Commit.

### Task 8: Incident runbook, release procedure and notes

**Files:**
- Create `docs/runbooks/incident.md`, `docs/runbooks/release.md`, `.github/workflows/release.yml`, `docs/releases/v1.0.0.md`.
- Modify `docs/blueprint/15-milestones.md`, IMPLEMENTATION-NOTES (IN-124), README.

- `incident.md`:
  - severity levels;
  - the first 15 minutes: pause projects, `audit-verify`, check health;
  - which secrets to rotate after suspected exposure (links to secret-rotation.md);
  - restoring (links to backup-restore.md);
  - the postmortem template.
- `release.yml`: triggered on a `v*` tag.
  - Checks that the tag is on main and that CI passed for that commit.
  - Builds the images, then writes SBOMs and runs the gated scan.
  - Creates a draft GitHub release with `docs/releases/<tag>.md` as notes and the SBOMs and scan reports as assets. The PO publishes the draft.
- `release.md`: version bump, notes, tag, and review and publish of the draft.
- [ ] Test (`supply-chain.test.ts`) "the release workflow only drafts, from a tag on main, with SBOMs and the gated scan".
- [ ] Commit.

### Task 9: Cut v1.0.0 — ASK THE PO FIRST

Merge the M7e PR. Then, with the PO's go-ahead, push the `v1.0.0` tag. The workflow drafts the release, and the PO publishes it. Tick AC 6 citing the release; tick AC 1 if no TH11 row is still planned.
