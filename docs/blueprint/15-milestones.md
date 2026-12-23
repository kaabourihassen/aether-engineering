# 15 — Implementation Milestones & Acceptance Criteria

## Approach

The milestones follow the seven roadmap phases, with two adjustments the PO is asked to approve:

1. **Walking skeleton in M1.** M1 ends with a *fake* agent travelling the full plumbing path: queue → claim → heartbeat → event stream → completion → state transition → audit. Each later phase replaces a stub with the real component, so integration risk is retired early instead of at the end.
2. **Dashboard grows incrementally.** Each milestone ships the minimal UI needed to operate and verify it. For example, the approval centre is needed in M5, not M6. M6 then delivers the complete, polished management interface.

Complexity scale: **S** ≈ < 1 week, **M** ≈ 1–2 weeks, **L** ≈ 2–4 weeks of focused engineering.

---

## M0 — Blueprint approval *(this document)*
**Exit:** PO approval recorded. Blocking unresolved decisions (U-03, U-07, U-08, U-12, U-19) decided.

## M1 — Foundation · **L**
**Scope:** monorepo (pnpm/turbo + uv), contracts package with codegen, NestJS app skeleton (Config, Database, Queue, Outbox, Telemetry, Auth, Audit, Health), Python runtime skeleton (worker, lease, control-plane client), executor skeleton (health only), Postgres + pgvector + Redis in Compose, migrations, OTel end-to-end, PO login + TOTP, CI pipeline (lint → integration).

**Acceptance criteria:**
- [ ] `make up` starts the stack on the PO's machine. All services report healthy on `/health` within 2 minutes of cold start.
- [ ] PO can log in with password + TOTP. A session without a CSRF token cannot mutate state (test).
- [ ] Every migration applies on an empty DB, and `audit.events` rejects UPDATE/DELETE/TRUNCATE (test).
- [ ] The audit hash chain verifies after 10,000 concurrent inserts (test).
- [ ] **Walking skeleton:** creating a dummy run via the API enqueues a job through the outbox. The Python worker claims it, sends ≥ 3 heartbeats and 5 events, and completes. The run is `SUCCEEDED`, events are visible via `GET /runs/{id}/events`, and **one trace** spans control-plane → Redis → runtime → control-plane in Jaeger.
- [ ] Killing the worker mid-run makes the reaper mark the attempt `LOST` and a new attempt complete it (test).
- [ ] Contract codegen drift check fails CI when a schema changes without regeneration.
- [ ] No secret appears in logs: the redaction test injects known secret values and greps all output.

## M2 — Organization · **L**
**Scope:** agent registry and versioned definitions + prompts loaded from `agents/`; the 10 agent specs and prompts; tasks (hierarchy, criteria, dependencies, DAG check); the full task state machine with guards (evidence guards stubbed where their sources arrive later); scheduler + assignment; LLM `ModelClient` (real provider per U-01) + structured output; memory (documents, chunking, embeddings per U-02, scoped hybrid search); PM and TL agents working on real LLMs; minimal UI (projects, requirements, task board, run live view, plan/architecture approvals).

**Acceptance criteria:**
- [x] All 10 agents are registered with a definition, prompt (sha recorded) and output schema. Disabling an agent prevents its activation (test). *(M2b: `agents.test.ts`, `agents-api.test.ts`)*
- [x] State-machine property tests pass the invariants (§3 of doc 12) over ≥ 10,000 random transition sequences. *(M2a: `task-state-machine.property.test.ts`)*
- [x] Every transition creates a `task_transitions` row and an `audit.events` row in the same transaction. A forced failure mid-transaction leaves neither (test). *(M2a: `workflow.test.ts`)*
- [x] Submitting a sample requirements document (fixture) produces a schema-valid `ProjectPlan` where every requirement is traced to ≥ 1 story and the dependency graph is acyclic. It appears as a pending approval. *(M2d: `planning.test.ts` with the fixture plan, `plan-validator.test.ts`; the real PM in `test_pm_tl_live.py`, skipped without an API key)*
- [x] After plan approval, the TL produces an `ArchitectureProposal` + `TaskBreakdown`. Tasks are created with criteria and `required_role`. ADR drafts require approval before dependent tasks become READY. *(M2d: `architecture.test.ts`, `breakdown.test.ts`; scheduler + assignment in `scheduler.test.ts`)*
- [x] Memory isolation: a run for project A gets zero results from project B, even with a crafted request (test). *(M2c: `memory-search.test.ts`, which also covers sibling tasks; indexing end to end in `python-runtime.test.ts`)*
- [ ] Each run records model, prompt version, tokens, cost estimate and duration, and these are visible in the UI and Langfuse. *(Recording done in M2b: `llm-accounting.test.ts`. UI in M2e: `runs.test.tsx` (model, prompt version, tokens, cost estimate, duration), `read-models.test.ts`. Langfuse in M2e: `test_telemetry.py`; live check 2026-12-21 with a synthetic `record_generation` call through the collector into Langfuse v4 (model, usage, cost, prompt SHA seen). Open: a real keyed LLM run checked in Langfuse.)*
- [x] Per-run limits (steps, cost, wall clock) stop a looping fake agent with `LIMIT_EXCEEDED` (test). *(M2b: `test_limits.py`, which also covers output tokens)*

## M3 — Execution Engine · **L**
**Scope:** executor complete: mirrors, worktrees, sandbox images (node, python, polyglot), container spec validation, exec with command policy, network phases + egress proxy, host-side git (status/diff/commit), evidence capture + signing, quotas, GC, reconciliation; developer agents (BE/FE/AI/DevOps) working against **local** branches (no push yet).

**Acceptance criteria:**
- [ ] Two tasks on the same repo run in parallel in separate worktrees and containers, with no file or cache cross-contamination (test). *(Worktree half in M3a: `test_workspaces.py` (concurrent provisions on one repository get separate worktrees and branches; a write in one is invisible in the other), one write workspace per task, provisioning again reusing it, in `workspaces.test.ts`; live 2026-12-22: READY workspace provisioned through the outbox. Containers and caches in M3b: one run container per workspace and run, labelled and mounting only its own worktree; caches per project (`caches/<project>/<ecosystem>`), mounted only in that project's install containers; the validator refuses any other worktree, project cache or network (`test_sandbox_spec.py`, IN-53).)*
- [ ] Sandbox container inspection shows: uid 10001, read-only rootfs, `CapDrop=ALL`, `no-new-privileges`, memory/CPU/pids limits, `NetworkMode=none` outside the install phase. *(Inspection in M3a: `test_docker_live.py` through docker-socket-proxy (uid 10001, `ReadonlyRootfs`, `CapDrop=[ALL]`, `no-new-privileges:true`, 4 GiB with no swap, 512 pids, 2 CPUs, `NetworkMode=none`, one subpath mount), CI job `executor-docker`; live 2026-12-22: `npm test` of the fixture repo passed in a sandbox mounting its workspace. M3b: install containers on an internal `aether-sandbox-<workspace>` network whose only way out is the egress proxy; every other phase `none` (`test_docker_live.py`: test phase fetch fails, allowlisted registry reachable during install; live 2026-12-22: `npm ci` through the API with its egress log, test-phase fetch `EAI_AGAIN`).)*
- [ ] The hostile-agent sandbox scenarios (doc 14 §2) all pass. *(M3a rows: create specs with privileged/host mounts/socket refused (`test_sandbox_spec.py`, 34 cases), tokens of another workspace, wrong tool, wrong audience or a revoked run refused (`test_auth.py`, `test_api.py`), path traversal, `.git` and symlink escapes refused (`test_files.py`). M3b rows: `ws.exec ["sh","-c","curl …"]` in test → `POLICY_DENIED` (`test_command_policy.py`, `test_api.py`, live), and with no network even if allowed; install request to a non-allowlisted domain → proxy denies and logs (`test_proxy.py`, `test_docker_live.py`); sandbox write outside `/workspace`, `mount`, raising `ulimit -n`, a fork bomb (stopped by the pids limit) and an 8 GB allocation (killed, 137) all fail with the host unaffected (`test_docker_live.py::test_hostile_sandbox_rows`).)*
- [ ] `git` inside the sandbox fails, while host-side git commits record trailers (`Aether-Task/Run/Agent`). *(M3c: the sandbox images have no git and the command policy refuses it in every phase (`test_command_policy.py`; `test_docker_live.py::test_commit_and_suite_live`); `git:commit` appends the three trailers and refuses forged ones (`test_workspace_git.py`, IN-55); live 2026-12-22 through the API: forged trailer 400, commit `feat: add farewell` with `Aether-Task: HN87146-1`, `Aether-Run`, `Aether-Agent: backend-developer@1.0.0`, author `Aether backend-developer@1.0.0`.)*
- [ ] A commit containing a planted secret is blocked. *(M3c: built-in patterns plus gitleaks 8.30.1 in the executor image; secret file names, symlinks out, `.git` and 10 MiB+ blobs refused with nothing left staged (`test_commit_checks.py`, `test_secret_scan.py` incl. gitleaks in CI, `test_workspace_git.py`); live 2026-12-22: a planted `ghp_…` → 403 `SECRET_DETECTED`, found by both the built-in pattern and gitleaks `github-pat`.)*
- [ ] A test run produces a signed `TestRunRecord`. Tampering with any field invalidates the signature (test). Dirty-worktree runs are flagged. *(M3c: `qa:run-suite` signs with HMAC-SHA256 over canonical JSON, one vector checked in TS, Python and the control plane (IN-56); tampering any field → 401 `EVIDENCE_SIGNATURE_INVALID` (`test_evidence.py`, `evidence.test.ts`); dirty and `scriptsChanged` flagged (`test_api.py`); live 2026-12-22: suite on a clean head → signed record and `test_runs` row with `dirty false` and two artifacts; after a write → `dirty true`.)*
- [x] On a fixture NestJS repo, the Backend Developer agent implements a small task end-to-end locally with a passing suite (eval dataset item). *(M3e: plumbing proven with the scripted model. `agents/evals/backend-developer/nest-farewell` on `infra/sandbox/fixtures/nest-greeting`; live 2026-12-22 (`-p aether-m3e`, `LLM_FAKE_SCRIPT` = the item's `solution.json`): the developer run listed, read, wrote four files, committed with the `Aether-*` trailers and ran the fresh `unit` suite; the platform verified the branch; T3 → T4 → T5 audited; task IMPLEMENTATION_COMPLETE; the stored report carries the executor's head and the signed record; the hidden grader passed 5/5 in a `--network none` sandbox (IN-63..IN-67). Keyed run 2026-12-22 through the Claude Code provider (D-15, `-p aether-cc`, `LLM_PROVIDER=claude-code`, `claude-sonnet-5-5`): `IMPLEMENTATION_COMPLETE`, hidden grader 6/6, 11 tool calls, 7 metered model messages, 148 s; the stored report's head `fe48666` equals the workspace head (1 ahead, clean) with one fresh clean `unit` run (exit 0) on it; the OAuth token was found nowhere in a full database dump or the stack's logs, and not in the executor's or control plane's environment.)*
- [ ] Executor restart and Docker daemon restart recover without orphan containers. Worktrees with unpushed commits are preserved. *(M3d: at startup the executor removes every `aether.managed` container and install network, then reconciles with `GET /internal/v1/workspaces`; orphan worktrees with unpushed commits or changes are kept and reported (`workspace.reconciled` audit), clean pushed ones removed; stopped containers (a daemon restart) are reaped at once and recreated on the next exec (`test_reconcile.py`, `test_docker_live.py::test_executor_restart_sweeps_orphans_live`, `::test_killed_container_recovered_live`, IN-61). Quotas, disk watermark and GC in IN-58/IN-59.)*

## M4 — GitHub · **M**
**Scope:** GitHub App registration guide, installation sync, repository discovery and enablement (branch protection check), token broker, push via executor, PR creation/update with rendered template, diff retrieval, review comment posting, webhooks (HMAC, dedup, async) + reconciliation poller, head-SHA staleness handling.

**Acceptance criteria:**
- [ ] A repo cannot be enabled without default-branch protection unless an override approval exists. *(M4a, 2026-12-22: proven against the in-process fake GitHub, `github.test.ts` 'repository enablement (IN-75)'; the live check waits for a registered App.)*
- [ ] A developer agent pushes `feature/AE-n-…` and opens a PR whose body contains all 9 required sections. The tests table matches DB evidence. *(M4b, 2026-12-22: the platform pushes the verified head and opens the PR on `IMPLEMENTATION_COMPLETE` (IN-79); proven in `pull-requests.test.ts` against the fake GitHub and in the executor's `test_push.py` against a local smart-HTTP remote. The live check waits for a registered App.)*
- [ ] Pushes to the default branch, a protected branch or another task's branch are rejected. A change under `.github/workflows` is rejected by GitHub and surfaced as a policy finding. *(M4b, 2026-12-22: the executor refuses these before contacting GitHub (`BRANCH_POLICY`, `WORKFLOWS_CHANGED`, IN-78) and the task is blocked with `PR_POLICY: …` and `policy.denied`; GitHub's own refusal is not exercised until the live check.)*
- [ ] No installation token is present in logs, the DB, run events or the runtime environment (automated scan of all stores after the e2e test). *(M4c, 2026-12-22: `scanForTokens` checks every row of every table in every schema, the github-sync and github-events job data and the logs, for `ghs_…` and every token the fake GitHub minted; it runs after `github.test.ts`, `pull-requests.test.ts` and `github-sync.test.ts`, finds nothing, and finds a planted token. The runtime never receives an installation token: the executor gets one per call. The live check waits for a registered App.)*
- [ ] With webhooks disabled, a PR merge on GitHub is reflected in Aether within 2 minutes (reconciler). *(M4c, 2026-12-22: the 60 s ETag poller (IN-84); `github-sync.test.ts` merges a PR on the fake GitHub and one poll reflects it. The live check waits for a registered App.)*
- [ ] Duplicate webhook deliveries are processed once, and invalid signatures are rejected with 401. *(M4a, 2026-12-22: proven in `github.test.ts` 'webhooks (IN-76)', including concurrent duplicates; the live check waits for a registered App.)*
- [ ] A push to an approved PR marks reviews/QA/approvals stale and returns the task to `IN_REVIEW`. *(M4c, 2026-12-22: a new head, from a poll or a `pull_request.synchronize`, runs T20 and supersedes merge approvals bound to the old SHA (IN-83); reviews and QA records arrive in M5, which completes this criterion. M5a: the same T20 marks reviews of the old head stale and starts a review of the new head (IN-87, IN-88); M5b: the same T20 marks QA reports of the old head stale (IN-94).)*

## M5 — Quality Control · **L**
**Scope:** Code Reviewer, QA Engineer and Security Engineer agents; scanners (gitleaks, semgrep, osv-scanner) in the executor; automated review cycles with cycle limits and escalation; evidence guards made real; approval centre with SHA-bound merge approvals; agent eval suites for reviewer/QA/security.

**Acceptance criteria:**
- [x] End-to-end on a fixture repo: requirement → plan → tasks → PR → review → QA → merge approval request, with no human action besides approvals. *(M5e, 2026-12-23: `e2e-quality-flow.test.ts` (IN-111), on the in-process fake GitHub and executor with the agents' contract fixtures; the live GitHub half waits for a registered App.)*
- [x] Reviewer eval: ≥ 95% recall on seeded CRITICAL defects, 0 approvals of PRs containing seeded CRITICAL defects, across the eval set. *(M5e, 2026-12-23: `agents/evals/code-reviewer` (IN-112); the keyed run on the Claude Code provider, under the strict grader, detected 19/20 seeded CRITICALs (recall 0.95) with 0 approvals of seeded PRs (IN-113). Clean-change block rate 2/5, recorded, outside this criterion.)*
- [x] A review cycle with CHANGES_REQUESTED returns to the same developer with the findings, and the re-review targets the new SHA. A 4th cycle escalates to BLOCKED. *(M5a, 2026-12-22: `reviews.test.ts` (IN-87..IN-91). Per doc 12 T11 (`review_cycles < 3`), the third change request escalates to BLOCKED `ESCALATED`, so a fourth cycle never starts.)*
- [x] A QA failure produces a bug report whose reproduction steps, re-run by a script, reproduce the failure. *(M5b, 2026-12-22: `qa.test.ts` (IN-94..IN-98). Each bug cites the QA run's signed failing test run; the LLM-free `bug-reproducer` re-runs that suite fresh at the bug's head, and the platform marks the bug `reproduced` from the new signed record before the bugs go back to the developer.)*
- [x] Security-sensitive changes (fixture: auth middleware edit, new dependency) trigger the security agent, and a seeded HIGH vuln blocks `REVIEW_APPROVED`. *(M5c, 2026-12-22: `security.test.ts` (IN-101..IN-106): an auth middleware edit and a `package.json` change each start a `security-engineer` run; a seeded semgrep HIGH from the run's signed scan blocks T8 though the agent says PASS and the code review approves. The executor's seeded fixture (`tests/fixtures/seeded`: command injection, a generic API key, lodash 4.17.15) is scanned by the real pinned scanners inside the image in CI (`image_scan_check.py`).)*
- [x] The merge approval requires TOTP and is invalid if the PR head changed after approval (test). *(M5d: `merge-approval.test.ts` 'deciding a merge approval' (IN-108).)*
- [x] No path to `MERGED` without a human approval (property test + e2e attempt). *(M5d: `task-state-machine.property.test.ts` M5 AC 7 and `merge-approval.test.ts` (IN-110).)*

## M6 — Dashboard · **M**
**Scope:** complete management UI per brief §12: org overview, projects, repositories, agents (definitions, prompts, versions, eval results), task board (drag disabled for guarded transitions), task detail timeline, live run view (SSE), agent communication history (handoffs, escalations), PR view with evidence chain, review findings, QA reports, approval centre, execution logs, cost monitoring, settings, DLQ management.

**Acceptance criteria:**
- [x] Every screen in brief §12 exists and is backed by real API data (no mocks in production build). *(M6d, 2026-12-23: `src/app/inventory.ts` lists the 22 screens; dashboard `inventory.test.tsx` renders each from its doc 09 reads and checks each read was made, every route is listed and every read is in openapi.json; `no-mocks.test.ts`: production sources import no mocks or fixtures and the built bundle carries no MSW; the e2e specs drive them against the real stack (IN-119).)*
- [x] The live run view shows LLM calls, tool calls and narration within 2s of occurrence, and resumes after a network drop without gaps (`Last-Event-ID`). *(Resume without gaps since M2e: `run-stream.test.ts`, dashboard `runs.test.tsx` (Last-Event-ID / `?after=`, duplicates dropped by seq); tool-call details in M6c (`run-logs.test.ts`). The 2 s timing in M6d, 2026-12-23: e2e `live-run.spec.ts` claims the queued PM run as the runtime and posts an LLM call, a tool call and narration; each is visible in the run view in Chromium within 2 s of its POST (CI: 520, 505 and 501 ms) (IN-119).)*
- [x] The PO can pause/resume/cancel a run and a project, and running agents honour the directive within one heartbeat interval. *(Runs since M1/M2e: `runs.test.ts` "pause → PAUSED, resume…", "cancel…"; the runtime stops at its next safe point on the directive, `test_run_executor.py`. Projects in M6c, 2026-12-23: `project-controls.test.ts` (the next heartbeat of a running run returns `pause`; queued runs park PAUSED; claims of a paused project are refused; resume re-queues), dashboard `run-controls.test.tsx` (IN-118).)*
- [x] No secret or token values are present in any API response (automated scan of the OpenAPI response fixtures + e2e capture). *(M6d, 2026-12-23: one scanner, `findSecrets` in @aether/contracts, shared with the log redactor. Integration `e2e-quality-flow.test.ts` "no API response carries a secret or token value": after the M5 quality flow, every GET route of openapi.json is called and its body scanned for every loaded secret, the owner's password, the session cookie, stored password and session hashes, and credential shapes; a route without a sample fails the sweep. The e2e specs scan every `/api` response the browser receives against the stack's secret files (IN-119).)*
- [x] Rendering hostile Markdown (script tags, `javascript:` links) from agent output executes nothing (test). The CSP is enforced. *(M6d, 2026-12-23: dashboard `markdown.test.tsx` corpus (obfuscated schemes, `data:`/`vbscript:`, svg/iframe/form/details/object, protocol-relative links); e2e `hostile-markdown.spec.ts` renders it with self-reporting payloads in Chromium under the nginx CSP: nothing runs, no violation is reported; `build-csp.test.ts` keeps the shell free of inline script and style; the API itself answers `nosniff`, `default-src 'none'` and `no-store` (`security-headers.test.ts`) (IN-119).)*
- [x] Axe reports no serious/critical accessibility violations on core screens. *(M6d, 2026-12-23: e2e `a11y.spec.ts` runs axe-core in Chromium, colour contrast included, on the login page, overview, every project tab, the run view, projects, approvals, agents, an agent, costs, dead letters and settings; dashboard `inventory.test.tsx` runs it on all 22 screens in jsdom. It found and fixed one: the agent prompt block was not keyboard-reachable (IN-119).)*
- [x] Cost dashboard numbers reconcile with the sum of `llm_calls` (± rounding) for a test period. *(M6a, 2026-12-23: `metrics.test.ts` "the cost groups reconcile with llm_calls for a period", for every grouping and with boundary calls; the Costs screen shows the API's groups and total unchanged (IN-115).)*

## M7 — Production Readiness · **M**
**Scope:** security assessment (threat model review, internal pentest of gateway/executor/dashboard), full integration and failure-recovery suites, isolation tests, observability validation, backup and restore (pg_dump/WAL + `aether-data` volume), retention jobs, runbooks (secret rotation, restore, incident), release procedure for the platform itself, partitioning of `run_events`, performance baseline.

**Acceptance criteria:**
- [ ] Threat-model controls (doc 13 §2) are each linked to a passing test or a documented accepted risk signed off by the PO. *(M7a, 2026-12-23: `docs/security/threat-controls.yaml` links each of the 13 threats' controls to the tests that prove them (file, test name, CI job), kept honest by `threat-controls.test.ts`; automated pentest `pentest.spec.ts` (docs/security/pentest-2026-12.md). Open: three accepted risks await the PO's sign-off (security-agent injection detection, custom seccomp/gVisor, external chain-head export), budget enforcement is planned for M7c; Renovate, SBOM + vulnerability scan, third-party compose image digests and locked global-tool dependencies for M7d (IN-120).)*
- [ ] Restore drill: from backup to a fresh machine, the platform is operational with tasks, audit chain (verified) and workspaces metadata intact within a documented RTO (target ≤ 1h) and RPO (target ≤ 15 min).
- [ ] The resilience suite (doc 14 §4) passes on 3 consecutive nightly runs.
- [ ] Dashboards exist for agent success rate, task completion rate, review rejection rate, QA failure rate, average execution time, token usage, cost per project and blocked tasks, and they match DB queries.
- [ ] Secret rotation runbooks have been executed once each in a drill.
- [ ] The platform's own release v1.0.0 is cut with release notes, SBOM and vulnerability scan with no unresolved HIGH/CRITICAL.

---

## Dependency view

```mermaid
flowchart LR
    M0 --> M1 --> M2 --> M3 --> M4 --> M5 --> M7
    M2 --> M6
    M5 --> M6 --> M7
```

## Biggest risks to the plan

| Risk | Mitigation |
|---|---|
| Agent quality on real repos is lower than hoped (developer pass rate) | Eval harness from M2; small tasks; reviewer/QA gates catch failures. Quality improves through prompt/model iteration without platform changes |
| Windows host performance / Docker Desktop quirks | U-03 decision early; WSL2 filesystem for workspaces |
| Python BullMQ client maturity | Spike in M1. Fallback: Python claims via a control-plane lease-polling endpoint (`SELECT … FOR UPDATE SKIP LOCKED`), with no contract change since jobs carry only `runId` |
| LLM cost overrun | Budgets, prompt caching, model tiering, per-run limits, cost dashboard from M2 |
| Langfuse self-host resource footprint | U-04: defer or use OTel-only traces initially |
