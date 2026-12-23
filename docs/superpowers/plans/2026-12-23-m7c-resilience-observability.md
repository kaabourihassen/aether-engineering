# M7c Resilience, Observability and Budgets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close M7 AC 3 (resilience suite on nightly runs), AC 4 (quality dashboards that match the DB) and TH10's per-task and per-project budgets.

**Architecture:**
- **Budgets:** enforced by the control plane, the cost authority (IN-19).
  - When a run is claimed, it is refused once its task or project budget is spent, and the task is blocked `BUDGET_EXCEEDED`.
  - Otherwise the run's cost limit is lowered to what the budgets have left, so the runtime's existing MAX_COST check stops it mid-run.
  - The scheduler doesn't assign a READY task whose budget is spent.
- **Resilience:**
  - A new reaper sweep re-dispatches QUEUED runs whose BullMQ job is gone, for example because Redis lost it.
  - Two chaos integration tests restart Redis and Postgres behind an in-process TCP proxy.
  - Every doc 14 §4 row is linked to its tests in `docs/testing/resilience.yaml`, which the same kind of checker as the threat matrix keeps honest.
  - CI also runs on a nightly schedule. A script reports the streak of consecutive nightly successes.
- **Dashboards:** a `/metrics/quality` endpoint supplies the three rates nothing computes yet (task completion, review rejection, QA failure), plus overall execution time and tokens. A new "Quality metrics" screen shows all eight AC 4 metrics.

**Tech Stack:** NestJS + Drizzle + zod, BullMQ, testcontainers, Vitest, React + TanStack Query, GitHub Actions.

**Spec:**
- docs/blueprint/15-milestones.md M7 (AC 3, AC 4);
- 14-testing-strategy.md §4;
- 13-security-model.md TH10, §3 layer 3 ("budget remains");
- 12-task-state-machine.md T3 ("budget available");
- 16-decisions.md U-15 (task $25, project $300/month; hitting a limit means needs_human);
- IMPLEMENTATION-NOTES IN-120 (M7c scope).

## Global Constraints

- Migrations: SQL files in `apps/control-plane/migrations` are authoritative. No migration is expected here (the budget columns exist since 0001).
- Every state change of a task goes through `WorkflowService.transition`. Every write by a human or the system is audited.
- Errors are RFC 7807 problems (`problems.*`). New routes use `@ApiContract`, so `pnpm codegen:check` stays green.
- Defaults (U-15): `BUDGET_TASK_USD_DEFAULT=25`, `BUDGET_PROJECT_MONTHLY_USD_DEFAULT=300`. A null project column means "the default". There is no unlimited budget.
- Months are UTC calendar months, the same as `overview.spendMonthToDateUsd`.
- Rates are `null` when their denominator is 0, never 0/0 → NaN.
- LF line endings. TSX files containing `$` are written with the Write tool.
- Never fabricate evidence. AC 3 is ticked only after three real consecutive scheduled runs, reported by the streak script.

## Review Focus

1. **A budget that runs out mid-run:** the runtime must stop at the remaining budget, not at the agent's own limit. Test: `claim lowers maxCostUsd to what the task budget has left`.
2. **A PM lifting a budget block:** only the PO may lift `BUDGET_EXCEEDED`, because the PO owns budgets. Test: `a BUDGET_EXCEEDED block is lifted by the PO only`.
3. **A run redispatched while its old job still exists:** it must not run twice. The sweep re-dispatches only when `queue.getJob` finds nothing. Test: `a queued run whose job still exists is not redispatched`.
4. **A Postgres outage during requests:** no half-written run (a run row without its dispatch). Test: the invariant assertions in `postgres restart`.
5. **Rates over an empty range:** `null`, and the screen shows "—". Test: `quality metrics are null over an empty range`.

---

### Task 1: Budget enforcement (TH10, U-15)

**Files:**
- Create: `apps/control-plane/src/budgets/budget.service.ts`, `apps/control-plane/src/budgets/budgets.module.ts`
- Modify:
  - `src/config/config.ts`;
  - `src/runs/runs.service.ts` (claim);
  - `src/runs/runs.module.ts`;
  - `src/scheduler/scheduler.service.ts`;
  - `src/workflow/task-state-machine.ts` (T22 guard);
  - `src/projects/projects.controller.ts`, `projects.service.ts`;
  - `src/openapi/*` (request schema);
  - `src/common/problem.ts` (`BUDGET_EXCEEDED` code).
- Test:
  - `test/integration/budgets.test.ts`;
  - `test/unit/task-state-machine.test.ts` (one case);
  - `test/unit/budget-config.test.ts`.

**Interfaces:**
- Produces:
  - `BudgetService.state(tx: DbOrTx, projectId: string, taskId: string | null, now?: Date): Promise<BudgetState>`;
  - `interface BudgetLine { limitUsd: number; spentUsd: number; remainingUsd: number }`;
  - `interface BudgetState { project: BudgetLine; task: BudgetLine | null; exhausted: 'project' | 'task' | null }`;
  - `BUDGET_EXCEEDED = 'BUDGET_EXCEEDED'`, exported from the state machine.
- What the spend covers:
  - Task spend is every `llm_calls.cost_usd` of runs with that `task_id`, for all time.
  - Project spend is the project's runs' calls in the current UTC month.
- `PATCH /api/v1/projects/{id}`:
  - Body: `{ budgetUsdMonthly?: number | null; budgetUsdPerTask?: number | null }`. Each is a positive number up to 1 000 000 with at most 2 decimals; null resets it to the default.
  - PO only. Audited `project.budget_updated` with old and new values.
  - Returns the project.

- [ ] **Step 1: Write the failing tests.** `budgets.test.ts`, against a full app with seeded `llm_calls`:
  - `claim of a run whose task budget is spent → 409 RUN_NOT_CLAIMABLE BUDGET_EXCEEDED, run NEEDS_HUMAN, task BLOCKED BUDGET_EXCEEDED, audited budget.exceeded`;
  - `claim of a run whose project's month budget is spent is refused the same way; last month's spend does not count`;
  - `claim lowers maxCostUsd to what the task budget has left` (agent limit 8, task budget 25 with 24 spent by other runs, so `limits.maxCostUsd` is 1 + the spend of this run's earlier attempts);
  - `the scheduler leaves a READY task of a project over budget READY`;
  - `PATCH budgets: PO only (developer role 403), validated (0, -1, 1.234 → 422), null resets to the default, audited`.
  
  `task-state-machine.test.ts`: `a BUDGET_EXCEEDED block is lifted by the PO only`. `budget-config.test.ts`: the defaults are 25 and 300; 0 is refused.
- [ ] **Step 2: Run them.** Expected: they fail (no route, no refusal, no config).
- [ ] **Step 3: Implement.**
  - Config: `BUDGET_TASK_USD_DEFAULT` and `BUDGET_PROJECT_MONTHLY_USD_DEFAULT` (positive numbers).
  - `BudgetService`: the two sums in one statement.
  - Claim:
    - The check runs after the paused-project check and before the sandbox gate, and not on a reclaim. It applies only when `run.projectId` is set.
    - When a budget is exhausted: set the run NEEDS_HUMAN with `error {class:'POLICY_DENIED', code:'BUDGET_EXCEEDED', message}` and `finishedAt`. If `taskId` is set and the task can be blocked, apply T21 through `WorkflowService.transition` with reason `BUDGET_EXCEEDED` and actor `{type:'system', component:'budgets'}`. Audit `budget.exceeded` with `{scope, limitUsd, spentUsd}`, then throw 409 after the transaction commits (the paused-project pattern).
    - Otherwise the response's `limits.maxCostUsd` becomes the minimum of the agent limit (when > 0), `spent.costUsd + task.remainingUsd` and `spent.costUsd + project.remainingUsd`, floored to 4 decimals. The row's `limits` stay as they are.
  - Scheduler: skip a READY task whose `BudgetService.state(...).exhausted` is set.
  - T22: refuse a non-PO actor when `blockedReason === BUDGET_EXCEEDED`, next to the ESCALATED rule.
  - Run `pnpm codegen` for the new route.
- [ ] **Step 4: Run.** `pnpm exec vitest run --project integration test/integration/budgets.test.ts` and the unit files. Expected: all pass.
- [ ] **Step 5: Commit** `feat(m7c): per-task and per-project budgets (TH10, U-15)`.

### Task 2: Lost-job redispatch and the chaos tests (doc 14 §4 Redis and Postgres restart)

**Files:**
- Create: `apps/control-plane/test/integration/chaos-proxy.ts`, `test/integration/resilience.test.ts`
- Modify: `src/runs/reaper.service.ts`, `src/runs/runs.service.ts` (`redispatchLost`), `src/config/config.ts`
- Test: `test/integration/runs.test.ts` (one case), `resilience.test.ts`

**Interfaces:**
- Produces:
  - `ChaosProxy` with `start(target: () => Promise<{host, port}>): Promise<number>`, `cut(): void` (destroys every open socket) and `stop()`;
  - `RunsService.redispatchLost(now?: Date): Promise<string[]>`: the run ids it re-dispatched;
  - config `RUN_REDISPATCH_AFTER_MS` (min 10 000, default 300 000).

- [ ] **Step 1: Write the failing tests.** `runs.test.ts`:
  - `a queued run whose job was lost is redispatched once and audited run.redispatched`. Remove the job from the queue, then call `redispatchLost` twice: the first call returns the run, the second returns nothing because the new job exists.
  - `a queued run whose job still exists is not redispatched`.

  `resilience.test.ts` runs its own infra, with Redis and Postgres reached through `ChaosProxy`:
  - **`redis restart`:**
    1. A run is dispatched. Redis is restarted with no persistence (the job is lost) and the proxy cuts the sockets.
    2. The app reconnects: a second run created afterwards is dispatched.
    3. The sweep re-dispatches the first run.
    4. A test BullMQ worker gets exactly one job per run, and both claims succeed.
  - **`postgres restart`:**
    1. Postgres is restarted while 20 run creations are in flight. Each either succeeds or fails with a 5xx.
    2. `/health/ready` comes back within 60 s.
    3. Invariants: every `agent_runs` row has its `run.dispatch` outbox row, and every task's status equals its last transition's `to_status`.
    4. A run created afterwards completes the claim.
- [ ] **Step 2: Run them.** Expected: `redispatchLost` doesn't exist, and the redis scenario times out with the run QUEUED.
- [ ] **Step 3: Implement.**
  - The sweep, in the reaper tick:
    - Take QUEUED runs whose `updated_at` is older than the threshold, together with their newest dispatched `run.dispatch` outbox row (its id is the BullMQ jobId).
    - If `agentRunsQueue.getJob(id)` finds nothing, or a failed job, call `enqueueRun(tx, runId, \`${runId}:redispatch:${Date.now()}\`)`, audit `run.redispatched`, and touch `updated_at`.
    - Runs with an undispatched outbox row are skipped, because the relay still owns them.
  - `ChaosProxy`: `net.createServer` piping each connection to `await target()`.
  - Restarts: `container.restart()`, after which the proxy targets the new mapped port. Redis uses `--save ''` and `--appendonly no`, so the job is really lost.
- [ ] **Step 4: Run.** `pnpm exec vitest run --project integration test/integration/runs.test.ts test/integration/resilience.test.ts`. Expected: they pass.
- [ ] **Step 5: Commit** `feat(m7c): redispatch runs whose job was lost; Redis and Postgres restart tests`.

### Task 3: The resilience suite and the nightly runs (AC 3)

**Files:**
- Create:
  - `docs/testing/resilience.yaml`;
  - `apps/control-plane/test/unit/resilience-suite.test.ts`;
  - `scripts/nightly-streak.mjs`.
- Modify:
  - `.github/workflows/ci.yml` (add `schedule: - cron: '23 2 * * *'` and `workflow_dispatch`);
  - `test/unit/threat-controls.test.ts` (export `jobOf` and the test-name lookup for reuse).

**Interfaces:**
- `resilience.yaml`: `failures: [{ id: R1..R8, failure, expected, tests: [{file, name, job}] }]`. The rows are doc 14 §4's table, in order. Every row has at least one test.
- `nightly-streak.mjs`:
  - Calls `gh api repos/{owner}/{repo}/actions/workflows/ci.yml/runs?event=schedule&branch=main`.
  - Prints the number of consecutive successful scheduled runs, newest first, each with its run id and date.
  - Exits 0 at 3 or more, otherwise 1.

- [ ] **Step 1: Write the failing test.** `resilience-suite.test.ts`:
  - `every doc 14 §4 failure is in the suite, in order` (rows parsed from the doc's table);
  - `every linked test exists under its name and runs in the CI job named`;
  - `CI runs nightly` (ci.yml has a `schedule` cron).
- [ ] **Step 2: Run it.** Expected: it fails, because the yaml is missing.
- [ ] **Step 3: Write the yaml.**
  - R1, killing a worker: `python-runtime.test.ts` kill worker, the `runs.test.ts` reaper case, and `pull-requests.test.ts` "ensure run twice".
  - R2, Redis: Task 2.
  - R3, Postgres: Task 2.
  - R4, the executor: `test_executor_restart_sweeps_orphans_live` (executor-docker), the reconcile tests, and the runtime's retryable tool error test.
  - R5, GitHub: the `github-client.test.ts` circuit and rate-limit cases, and the `pull-requests.test.ts` 502 case.
  - R6, a dropped webhook: the `github-sync.test.ts` poll case.
  - R7, a duplicate delivery: the `github.test.ts` same-delivery-id case.
  - R8, invalid JSON: `test_structured_complete_gives_up_after_two_repairs`, plus `development.test.ts` OUTPUT_SCHEMA_VIOLATION blocking the task.
  
  Also add the cron and `workflow_dispatch`, and write the streak script.
- [ ] **Step 4: Run** `pnpm exec vitest run --project unit test/unit/resilience-suite.test.ts test/unit/threat-controls.test.ts`. Expected: they pass.
- [ ] **Step 5: Commit** `feat(m7c): resilience suite manifest, nightly CI and the streak check (M7 AC 3)`.

### Task 4: Quality metrics and the dashboard screen (AC 4)

**Files:**
- Modify:
  - `apps/control-plane/src/metrics/metrics.service.ts`, `metrics.controller.ts`;
  - `src/openapi/responses.ts`;
  - `apps/dashboard/src/app/routes.tsx`, `inventory.ts`;
  - the nav.
- Create: `apps/dashboard/src/features/metrics/QualityMetricsPage.tsx`
- Test:
  - `test/integration/metrics.test.ts` (new cases);
  - `apps/dashboard/src/features/metrics/QualityMetricsPage.test.tsx`;
  - the existing inventory and a11y sweeps pick up the new route.

**Interfaces:**
- `GET /api/v1/metrics/quality?from&to` uses `RangeQuery`. Response:
  ```
  { from, to,
    tasks: { finished, done, completionRate },
    codeReviews: { total, rejected, rejectionRate },
    securityReviews: { total, blocked, blockRate },
    qa: { total, failed, failureRate },
    runs: { finished, avgDurationMs },
    tokens: { input, output },
    blockedTasks }
  ```
- Definitions:
  - **Tasks:** tasks of kind `task` whose transition into DONE, REJECTED or CANCELLED happened in the range, counting each task's last such transition. `done` counts those that went to DONE.
  - **Code reviews:** `kind='code'` created in the range; `rejected` = CHANGES_REQUESTED or REJECTED.
  - **Security reviews:** `kind='security'`; `blocked` = BLOCK.
  - **QA:** reports created in the range; `failed` = FAILED.
  - **Runs:** finished in the range (SUCCEEDED, FAILED, LOST or NEEDS_HUMAN), with their average `duration_ms`.
  - **Tokens:** `llm_calls` in the range.
  - **blockedTasks:** the current count of BLOCKED tasks.

- [ ] **Step 1: Write the failing tests.**
  - `metrics.test.ts`:
    - `quality metrics match independent queries over seeded data (M7 AC 4)`: seed tasks and transitions, reviews, QA reports, runs and calls inside and outside the range; compare each field with a hand-written SQL count.
    - `quality metrics are null over an empty range`.
  - `QualityMetricsPage.test.tsx`: with the three endpoints mocked, the page shows:
    - task completion rate, review rejection rate and QA failure rate;
    - average execution time and token usage;
    - blocked tasks;
    - the agent success rate per agent and the cost per project;
    - "—" for a null rate.
- [ ] **Step 2: Run them.** Expected: they fail with a 404, and the page module is missing.
- [ ] **Step 3: Implement** the service (one statement per family, all reading the same range) and the controller. Build the page from the CostsPage patterns: stat tiles, an agents table from `/metrics/agents`, and a per-project table from `/metrics/costs?groupBy=project` with a range picker. Add the route `/metrics` ("Quality metrics") to the inventory and the nav, and run `pnpm codegen`.
- [ ] **Step 4: Run** the integration metrics file, `pnpm --filter @aether/dashboard test`, and `pnpm codegen:check`. Expected: they pass.
- [ ] **Step 5: Commit** `feat(m7c): quality metrics and dashboard (M7 AC 4)`.

### Task 5: Documentation and matrices

**Files:**
- `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-122);
- `15-milestones.md` (AC 3 annotated, but not ticked until the streak; AC 4 ticked with its evidence);
- `docs/security/threat-controls.yaml` (TH10 budgets: `planned` → `tested`);
- `README.md`;
- `docs/runbooks/` (`budgets.md`: raising a budget and lifting a `BUDGET_EXCEEDED` block).

- [ ] **Step 1:** Write the docs and update the matrix.
- [ ] **Step 2: Run** `pnpm exec vitest run --project unit test/unit/threat-controls.test.ts` and the root checks `pnpm lint && pnpm typecheck && pnpm codegen:check && pnpm test`. Expected: all green.
- [ ] **Step 3: Commit** `docs(m7c): resilience, budgets and metrics (IN-122)`.
