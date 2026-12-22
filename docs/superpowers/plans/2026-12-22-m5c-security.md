# M5c Security Engineer and Scanners Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Security-sensitive pull requests get a Security Engineer run, in parallel with the code review. Its verdict rests on signed scanner runs (gitleaks, semgrep, osv-scanner) made by the executor. Any open CRITICAL or HIGH finding at the PR head blocks `REVIEW_APPROVED` (M5 AC 5).

**Architecture:**
- **Executor:** gains `security:scan`. It exports the committed HEAD tree (no symlinks, no ignored files), runs each configured scanner on it, and normalises the findings. Each scanner run is signed as a `ScannerRunRecord` and registered as evidence, the same way test runs are.
- **Control plane, classification:** the `review` job classifies the PR diff. A sensitive head also gets a `security-engineer` run.
- **Control plane, completion:** a completed security run is checked against this run's own signed scans. Findings come from the scans (and the agent's manual ones), and the verdict is computed by the platform.
- **Control plane, decision:** one gate moves the task once both reviews are in: T8 or T9.
- **Runtime:** `SecurityAgent` is the developer tool loop with `security_scan`.

**Tech Stack:**
- NestJS, Drizzle and Postgres.
- FastAPI executor.
- Scanners: gitleaks 8.30.1, semgrep 1.190.0, osv-scanner 2.8.1.
- Python runtime.

**Spec:** `docs/blueprint/` — in particular:
- 15-milestones M5 (AC 5);
- 05 §4 (`pr.opened` security activation), §5.6 (DevOps PRs), §5.9 (Security Engineer);
- 07 `SecurityReport`;
- 08 `security_findings`;
- 11 §5, §8 and the "dependency manifests trigger a security review" line;
- 12 T8, T9, T20, T22;
- 13 TH7.

## Global Constraints

- Scanner output is evidence; the LLM adds triage and context (doc 05 §5.9). A `BLOCK`, or any unresolved CRITICAL/HIGH finding, blocks `REVIEW_APPROVED`.
- Security review triggers (doc 05 §4): the diff touches auth, crypto, permissions, dependency manifests, Dockerfiles or CI. Every DevOps PR also needs a security review.
- T8 (doc 12): "if security review required: SEC verdict ∈ {PASS, PASS_WITH_FINDINGS} at same SHA". T9: CHANGES_REQUESTED or SEC verdict BLOCK.
- The executor is trusted and runs no untrusted code in-process (doc 11). Scanners read files; they execute nothing from the repository.
- Findings never contain a secret (TH7): gitleaks runs with `--redact`, and semgrep's matched source lines are dropped.
- Never fabricate evidence: verdicts and blocking come from signed `scanner_runs` rows. Jobs decided inside a transaction leave through the outbox (IN-93). A refused move throws, so the savepoint rolls the record back.
- Quality runs act only for the PR's current head, and their run keys carry an attempt number (IN-100).
- An agent prompt or definition change bumps the agent version.

## Review Focus

1. A truncated diff, or a diff whose file list cannot be read, must be treated as security-sensitive, never as safe.
2. The agent saying PASS, or marking a scanner HIGH as a false positive, must not unblock T8. Only a human status change on the finding may do that (M5d's approval centre).
3. A scan of a head other than the PR's, by another run, in another workspace, or with a scanner that failed, must never count as evidence.
4. The code review and the security review must be able to finish in either order. The task moves exactly once, when both are in, and neither is ever left stuck.
5. A scanner binary that is missing, or exits with an error, must fail closed: no PASS without every required scanner's successful, signed run.

---

### Task 1: Scanner evidence contracts and the executor's `security:scan`

**Files:**
- Modify: `packages/contracts/schemas/execution.schema.json` (`SecurityScanRequest`, `ScannerFinding`, `ScannerRunRecord`, `SecurityScanResult`); run `pnpm codegen`.
- Modify: `packages/contracts/src/index.ts` (`ContractTypes`: `ScannerRunRecord`).
- Create: `services/executor/src/aether_executor/scanners.py` (adapters, parsers, HEAD export).
- Create: `services/executor/security/semgrep/aether.yml` (the bundled offline rule set).
- Modify: `services/executor/src/aether_executor/api.py` (route), `evidence.py` (`post_scanner_run`, `scanner_run_record`), `settings.py`, `main.py`.
- Modify: `services/Dockerfile` (`WITH_SCANNERS=1`: osv-scanner pinned by checksum, semgrep in `/opt/semgrep`), `infra/compose/docker-compose.yml`, `.github/workflows/ci.yml` (the executor image's scanners on the seeded fixture).
- Test: `services/executor/tests/test_scanners.py`, `services/executor/tests/fixtures/scanners/*.json` (real outputs, recorded by running the pinned scanners in Docker on `tests/fixtures/seeded/`), `services/executor/tests/test_security_scan_api.py`.

**Interfaces:**
- Produces `POST /v1/workspaces/{id}/security:scan`:
  - capability `security.scan`;
  - body `SecurityScanRequest {scanners?: string[]}`;
  - returns `SecurityScanResult {headSha, records: ScannerRunRecord[]}`.
- Produces `ScannerRunRecord`:
  - `{id, workspaceId, runId, headSha, scanner: 'gitleaks'|'semgrep'|'osv-scanner', version, startedAt, durationMs, exitCode, status: 'ok'|'failed'|'unavailable', findings: ScannerFinding[], artifacts: {report: ArtifactRef}, executorSignature}`;
  - signed like `TestRunRecord`;
  - posted to `POST /internal/v1/evidence/scanner-runs`.
- Produces `ScannerFinding {ruleId, severity: 'CRITICAL'|'HIGH'|'MEDIUM'|'LOW', title, file?, line?, cwe?}`.

- [ ] **Step 1: Record the real scanner outputs.** Run the pinned gitleaks, semgrep and osv-scanner in Docker on `tests/fixtures/seeded/`. The seeded tree has:
  - `src/middleware/auth.ts` with `exec(req.query.cmd)` and a fake AWS key;
  - `package.json` and `package-lock.json` pinning `lodash@4.17.15`.

  Save their JSON reports as the parser fixtures. They are test data, recorded from real runs.
- [ ] **Step 2: Write the failing tests:**
  - `test_semgrep_error_is_high_with_cwe`: our rule `aether.js-command-injection` gives HIGH and CWE-78, on `src/middleware/auth.ts` with a line number.
  - `test_gitleaks_finding_is_high_and_redacted`: CWE-798, and no secret anywhere in the findings or the stored report.
  - `test_osv_severity_from_cvss`: a score ≥ 9 is CRITICAL, ≥ 7 HIGH, ≥ 4 MEDIUM, otherwise LOW; a missing score is HIGH.
  - `test_missing_binary_is_unavailable`.
  - `test_scanner_error_exit_is_failed`.
  - `test_export_drops_symlinks_and_untracked` (with a real git repo).
  - API tests:
    - the route refuses a token without `security.scan`;
    - it returns one signed record per configured scanner, each posted to the evidence client;
    - `headSha` is the workspace HEAD.
- [ ] **Step 3: Run them.** Run `uv run pytest -q services/executor/tests/test_scanners.py services/executor/tests/test_security_scan_api.py`. Expected: FAIL (no module).
- [ ] **Step 4: Implement it.**
  - Contracts: the four schemas, then codegen.
  - `scanners.py`:
    - `export_head(git, workspace_id, dest) -> str` uses `git archive HEAD`, extracted with symlinks removed.
    - `run_scanners(tree, names, settings) -> list[ScanOutcome]` runs each scanner with a timeout and in a thread. It uses each scanner's documented exit codes: semgrep 0 or 1 means ok; osv-scanner 0, 1 or 128 means ok; gitleaks runs with `--exit-code 0`.
    - It strips `extra.lines` from semgrep results.
    - Severity maps: semgrep ERROR→HIGH, WARNING→MEDIUM, INFO→LOW; every gitleaks finding is HIGH.
  - Settings: `SCANNERS` (default `gitleaks,semgrep,osv-scanner`), `SEMGREP_PATH`, `SEMGREP_RULES` (default `/app/security/semgrep`), `OSV_SCANNER_PATH`, `OSV_SCANNER_ARGS` (default `--offline-vulnerabilities --download-offline-databases`, so no project data leaves the host), and `SCAN_TIMEOUT_S` (300).
  - The route holds `ctx.mutation(wid)` while it exports.
  - The Dockerfile copies `services/executor/security` to `/app/security`.
- [ ] **Step 5: Run the tests.** Same command; expected PASS. Then run the whole executor suite and ruff/mypy.
- [ ] **Step 6: Commit.** Message: `feat(executor): signed security scans with gitleaks, semgrep and osv-scanner`.

### Task 2: Scanner evidence, security findings and the security fact in the control plane

**Files:**
- Create: `apps/control-plane/migrations/0017_security.sql`:
  - `scanner_runs`: id, workspace_id, run_id, head_sha, scanner, version, exit_code, status, findings jsonb, report_artifact_id, executor_signature, record jsonb, started_at, created_at;
  - `security_findings` as in doc 08, plus `scanner_run_id`;
  - `pull_requests.security_sha text` and `pull_requests.security_reasons jsonb`.
- Modify: `src/database/schema.ts`, `src/evidence/evidence.controller.ts` and `evidence.service.ts` (`recordScannerRun`), `src/workflow/task-state-machine.ts`, `src/workflow/facts-loader.ts`.
- Create: `src/quality/security.repo.ts` (`latestSecurityReview(tx, taskId, headSha)`, `openBlockingSecurityFindings(tx, reviewId)`).
- Test: `test/integration/security.test.ts` (evidence), `test/unit/task-state-machine.test.ts` (guards), `test/integration/database.test.ts` (columns).

**Interfaces:**
- `EvidenceFacts.secVerdict` is replaced by `security: { required: boolean; verdict: 'PASS'|'PASS_WITH_FINDINGS'|'BLOCK'|null; headSha: string|null; blockingFindings: number }`.
  - `required` is `pr.securitySha === headSha`.
  - The verdict comes from the latest non-stale `kind='security'` review at the head.
  - `blockingFindings` counts that review's open CRITICAL/HIGH findings.
- Guards:
  - `reviewApproved`, when `security.required`, needs a verdict ∈ {PASS, PASS_WITH_FINDINGS}, `security.headSha === headSha`, and `blockingFindings === 0`. Otherwise it returns `'security review pending'` or `'security review blocks'`.
  - `changesRequested` also accepts a security verdict BLOCK (or `blockingFindings > 0`) at the head.

- [ ] **Step 1: Write the failing tests.**
  - Unit: T8 is refused when security is required and pending; refused on BLOCK; refused with PASS but a blocking finding open; allowed with PASS_WITH_FINDINGS at the head. T9 is allowed on a security BLOCK with an approved code review.
  - Integration:
    - a signed scanner run is stored with its findings;
    - a bad signature gets 401;
    - a run from another task gets 403;
    - an identical replay gets 200.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement it:** the migration, `recordScannerRun` (mirroring `recordTestRun`, with one report artifact and the audit `evidence.scanner_run_recorded`), then the facts and guards.
- [ ] **Step 4: Run the tests.** Run the unit tests, `security.test.ts`, `database.test.ts`, `reviews.test.ts` and `qa.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(quality): scanner evidence, security findings and the security fact behind T8/T9`.

### Task 3: Classification, security runs and the review gate

**Files:**
- Create: `src/quality/security-sensitivity.ts`:
  - `securitySensitive(diff: string, truncated: boolean, requiredRole: string | null): { sensitive: boolean; reasons: string[] }`;
  - `changedFiles(diff): string[] | null`.
- Create: `src/quality/security.policy.ts` (SecurityPolicy), `src/quality/review-gate.ts` (`ReviewGate.settle(tx, taskId, actor)`).
- Modify: `src/quality/review.policy.ts`:
  - `startReview` creates the code run and/or the security run, each when it is not running and not done on the head, with attempt-numbered keys;
  - `onCompleting` calls the gate for APPROVED and CHANGES_REQUESTED;
  - a task no longer in review makes the review stale;
  - a T22 restore into PR_OPEN or IN_REVIEW re-requests the review job.
- Modify: `src/quality/quality.module.ts`, `src/common/problem.ts` (`SECURITY_REFUSED`), `src/config/config.ts` (`SECURITY_SCANNERS`, default `gitleaks,semgrep,osv-scanner`).
- Test: `test/unit/security-sensitivity.test.ts`, `test/integration/security.test.ts`.

**Interfaces:**
- Sensitive paths:
  - any path segment or file name matching `auth|login|session|oauth|jwt|passport|password|permission|rbac|acl|crypto|cipher|secret`;
  - dependency manifests and lockfiles: `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `requirements*.txt`, `pyproject.toml`, `uv.lock`, `poetry.lock`, `Pipfile*`, `go.mod`, `go.sum`, `Cargo.toml`, `Cargo.lock`, `Gemfile*`, `pom.xml`, `build.gradle*`, `composer.*`;
  - `Dockerfile*`, `*.dockerfile`, `docker-compose*.y*ml`, `compose*.y*ml`;
  - CI: `.github/**`, `.gitlab-ci.yml`, `.circleci/**`, `Jenkinsfile`, `azure-pipelines.yml`;
  - `*.tf`.
- Also sensitive: `requiredRole === 'devops'`, a truncated diff, or a diff with no readable file list.
- The security run:
  - agent `security-engineer`, purpose `security`, key `security:<task>:<head>:<n>`;
  - input `{context, taskId, title, description, pullRequest{id,number,headSha,url}, diff, diffTruncated, sensitiveReasons, workspace{id,branch,baseRef}, requiredScanners}`;
  - created in the same transaction that sets `pull_requests.security_sha/security_reasons`.
- `SecurityPolicy.onCompleting(purpose security)`:
  1. the contract (`REPORT_INVALID`);
  2. the head (`SECURITY_HEAD_MISMATCH`);
  3. evidence: `scanner_runs` with this run, the workspace and the head;
  4. every required scanner has a run with status `ok` (`SECURITY_EVIDENCE_MISSING`);
  5. each cited `scannerRuns[].artifactId` is a report of one of those runs (`SECURITY_EVIDENCE_INVALID`);
  6. the findings:
     - every finding of the latest ok run per scanner is stored with source `scanner`;
     - the agent's `manual` findings are stored as reported;
     - an agent `scanner` finding is matched by file and line: it adds triage to `details.triage`, can raise the severity but never lower it, and its `falsePositive` is kept as a note while the status stays `open`;
     - an unmatched one is stored as `manual`;
  7. the verdict is BLOCK when the agent said BLOCK or any finding is CRITICAL/HIGH; PASS_WITH_FINDINGS when there is any finding or the agent said so; PASS otherwise;
  8. stale when the PR moved, the PR is not open, or the task is not in IN_REVIEW;
  9. insert a `reviews` row with `kind='security'`;
  10. `ReviewGate.settle`;
  11. a refusal throws `SECURITY_REFUSED` (AGENT_BLOCKED).
- `onClaimed` does nothing (the code run does T7). `onCompleted`: a non-SUCCEEDED run on the current head blocks a task in PR_OPEN or IN_REVIEW. On an older head it re-requests the review job.
- `ReviewGate.settle` acts only when the task is IN_REVIEW and there is a non-stale code review at the head:
  - it waits while security is required and no security review exists at the head;
  - otherwise CHANGES_REQUESTED or a security BLOCK leads to T9, and APPROVED* to T8.
  - REJECTED stays in ReviewPolicy (T21).

- [ ] **Step 1: Write the failing tests.**
  - Unit: `src/middleware/auth.ts` is sensitive (reason `auth`); a changed `package.json` is sensitive (`dependencies`); `src/export.ts` alone is not; a truncated diff is sensitive; a DevOps task is sensitive; an unreadable diff is sensitive.
  - Integration (each test drives a PR through the review job):
    - **AC 5a:** an auth middleware edit creates a code review run and a security run with the diff and reasons; an export-only diff creates no security run.
    - **AC 5b:** a new dependency creates a security run.
    - **AC 5c:** a seeded HIGH, from a signed semgrep run of the security run, plus an agent PASS and a code APPROVED, gives a task that is CHANGES_REQUESTED and never REVIEW_APPROVED. The finding is stored `open` with source `scanner`.
    - Code approved first, then security PASS → T8, once. Security PASS first, then code approved → T8.
    - The agent marks the HIGH as a false positive: still BLOCK, finding still open.
    - A missing osv-scanner record → the run fails `SECURITY_EVIDENCE_MISSING` and the task is BLOCKED.
    - A scan by another run, or of another head, gives the same failure.
    - A replayed review job creates one security run.
    - A failed security run on an older head does not block the task.
    - A T22 restore after a failed security run creates a new security run.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement it**, following the Interfaces above.
- [ ] **Step 4: Run the tests.** Run `security.test.ts`, `reviews.test.ts`, `qa.test.ts`, `development.test.ts` and the unit tests. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(quality): security-sensitive PRs get a Security Engineer run, and its findings gate REVIEW_APPROVED`.

### Task 4: The security findings go to the developer and to the PR

**Files:**
- Modify: `src/development/development.policy.ts`:
  - the input gains `securityFindings` from the latest non-stale security review at BLOCK;
  - `NO_CHANGES_SINCE_REVIEW` also applies when that review's head equals the developer's head.
- Modify: `src/quality/review.policy.ts` (`postReview` branches on kind), `src/quality/review-comment.ts` (`renderSecurity(review, findings)`).
- Test: `test/integration/security.test.ts`, `test/unit/review-comment.test.ts`.

**Interfaces:**
- `securityFindings: [{severity, cwe, file, line, title, remediation, source}]` are that review's open findings, CRITICAL/HIGH first.
- `renderSecurity` gives a body with the verdict and each finding's severity, CWE and location. It never includes the raw scanner report or any secret. It produces inline comments where a file and line exist. The review is posted as blocking when the verdict is BLOCK.

- [ ] **Step 1: Write the failing tests:**
  - after a security BLOCK, the same developer's run carries `securityFindings` with the HIGH;
  - a developer cycle ending on the blocked head fails `NO_CHANGES_SINCE_REVIEW`;
  - the security review is posted once as a blocking GitHub review whose body names CWE-78 and the file;
  - unit: `renderSecurity` output contains no `AKIA` text, even when a gitleaks finding is present.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run the tests.** Run `security.test.ts`, `development.test.ts`, `reviews.test.ts` and the unit tests. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(quality): security findings go back to the developer and onto the pull request`.

### Task 5: The runtime Security Engineer

**Files:**
- Create: `services/agent-runtime/src/aether_runtime/agents/security.py` (`SecurityAgent(DeveloperAgent)`).
- Modify: `tools/workspace.py` (a `security_scan` tool: `security.scan`, `security:scan`, `SecurityScanRequest`), `agents/developer.py` (a `record_tool` class attribute, replacing the hard-coded `SUITE_TOOL` in record collection, on both paths), `agents/registry.py` (role_class `security`).
- Modify: `agents/definitions/security-engineer.yaml` (1.1.0), `agents/prompts/security-engineer.md`. The prompt says: the diff is in the input; call `security_scan`; the platform records scanner findings, and a false-positive note does not clear them.
- Test: `services/agent-runtime/tests/test_security_agent.py`, plus the version pins in the control-plane agent tests.

**Interfaces:**
- `SecurityAgent`:
  - `record_tool = "security_scan"`; `branch_state` returns `{}`; `missing` returns `[]`;
  - `finish` sets `pullRequestId` and `headSha` from `input.pullRequest`, and sets `scannerRuns` from the scan records it collected (`{scanner, version, artifactId: <the report artifact's id from the record>, exitCode}`).
- The executor's record carries the report artifact's sha256. The control plane's artifact id is unknown to the runtime, so `artifactId` is the `ScannerRunRecord.id`. Task 3's step 5 check matches on the scanner-run id.

- [ ] **Step 1: Write the failing tests:**
  - the agent calls `security_scan`, and the report's `scannerRuns` equal the records' ids, scanners and versions;
  - the PR and head come from the input;
  - only the `ws_read*` and `security_scan` tools are offered;
  - the Claude Code session path behaves the same.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run the tests:** the whole runtime suite, ruff and mypy, then the control-plane unit and integration agent tests. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(runtime): the Security Engineer runs signed scans and reports on the input head`.

### Task 6: Docs and verification

- [ ] Add rows IN-101 to IN-106 to `docs/blueprint/IMPLEMENTATION-NOTES.md`:
  - IN-101: executor scans;
  - IN-102: scanner evidence and findings;
  - IN-103: classification;
  - IN-104: security runs and completion;
  - IN-105: the review gate;
  - IN-106: the developer input and PR comments, plus the runtime.
- [ ] Tick 15-milestones M5 AC 5, with a note naming `security.test.ts` and the executor seeded-fixture test. Add a README line.
- [ ] Run every check: `pnpm lint`, `pnpm typecheck`, `pnpm codegen:check`, `pnpm test`, Python ruff/format/mypy/pytest, and the full integration suite. Expected: all pass.
- [ ] Commit. Message: `docs: M5c Security Engineer and scanners`.
