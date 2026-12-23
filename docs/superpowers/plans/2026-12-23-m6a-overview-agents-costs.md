# M6a — Org Overview, Agents and Cost Monitoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The PO sees the organisation at a glance, every agent (definition, prompt, versions, eval results, runs), and what the agents cost, all backed by real API data. The cost numbers reconcile with `llm_calls`.

**Architecture:** There are three new read endpoints: `/overview`, `/metrics/costs` and `/metrics/agents`. A new `agent_eval_results` table is filled by an operator CLI that imports an eval runner's `--out` file. Agent detail lists the imported eval results. The dashboard gains Overview, Agents and Costs screens.

**Tech Stack:** NestJS + Drizzle + zod (control plane), SQL migrations, React + TanStack Query + react-router (dashboard), Vitest + MSW + axe, testcontainers integration.

**Spec:** `docs/blueprint/15-milestones.md` M6 (scope; AC 1 in part, AC 7); `docs/blueprint/09-api-specification.md` §2 ("Organization & agents", "Releases, artifacts, audit, metrics, settings").

M6 is split (ruling): **M6a** overview, agents and costs (this plan); **M6b** task timeline, communication history, PR evidence chain, review findings, QA and security reports; **M6c** run and project controls, live-run resume, execution logs, DLQ, settings, repositories; **M6d** hardening across every screen (secret scan of responses, hostile Markdown + CSP, axe, the AC 1 inventory).

## Global Constraints

- "Never expose secrets or unrestricted internal credentials in the frontend." No new response carries a token, key, password hash or secret value.
- "Never fabricate execution or testing evidence." Eval results come only from an imported runner output, and are never typed in by hand.
- Money is USD from `llm_calls.cost_usd` (numeric(12,6)). Responses carry numbers rounded to 6 decimals. Sums are computed in SQL over `numeric`, then cast.
- Time ranges are half-open `[from, to)` on `llm_calls.occurred_at`, as ISO dates in UTC. The default is the last 30 days ending tomorrow (UTC). The maximum span is 366 days; a longer span gives 400 VALIDATION.
- Every new endpoint requires a session (`@Auth('session')`). Importing an eval is an operator CLI action, audited as `agent_eval.imported` with actor `{type:'system',component:'cli'}`.
- SQL migrations in `apps/control-plane/migrations` are authoritative; `aether_app` gets no UPDATE/DELETE on `agent_eval_results`.
- `pnpm codegen` regenerates `openapi.json` and the dashboard `schema.d.ts`; `pnpm codegen:check` must pass.
- Files are written with LF line endings.

## Review Focus

1. **A range with no LLM calls** (a new install): the totals are 0, the groups are empty, and the Costs page shows "No spend in this period", not an error. This is pinned in Task 2 and Task 4.
2. **Calls of runs with no project** (`agent_runs.project_id` null, e.g. org-level runs): they count in the totals and appear under the project group `null` ("Unassigned"). The groups always sum to the total. This is pinned in Task 2's reconciliation test.
3. **An eval file for an unknown agent, or a malformed file:** the import is refused with a clear message and nothing is written. An eval for a version that is no longer active is still recorded, and is shown against that version. This is pinned in Task 1.
4. **Hostile text in agent prompts or eval item ids** rendered on the Agents screen executes nothing. The prompt is shown as preformatted text, not as Markdown. This is pinned in Task 3.
5. **A member (non-owner) on the agent screen** sees no activate or disable controls. The API also refuses those actions (already 403). This is pinned in Task 3.

---

### Task 1: Agent eval results: table, import CLI, agent detail

**Files:**
- Create: `apps/control-plane/migrations/0018_agent_evals.sql`
- Create: `apps/control-plane/src/agents/agent-evals.service.ts`
- Modify: `apps/control-plane/src/cli.ts` (command `import-eval --file F`)
- Modify: `apps/control-plane/src/agents/agent-registry.service.ts` (`detail` adds `evals`), `src/openapi/responses.ts` (`AgentDetailResponse.evals`), `src/agents/agents.module.ts`
- Test: `apps/control-plane/test/integration/agent-evals.test.ts`

**Interfaces:**
- Produces: table `agent_eval_results(id uuid pk, agent_key text not null, agent_version text not null, prompt_sha256 text not null, provider text not null, suite text not null, passed boolean not null, summary jsonb not null, results jsonb not null, ran_at timestamptz not null, imported_at timestamptz not null default now())`, with index `(agent_key, ran_at desc)`.
- Produces: `AgentEvalsService.import(file: unknown, ranAt: Date): Promise<{ id: string }>`. It validates with zod: `{ provenance: {agent, version, promptSha256, provider}, summary: {passed: boolean, …}, results: array }`. It requires `provenance.agent` to be a registered agent (else `AgentEvalImportError('unknown agent <key>')`). `suite` = `<agent>/<basename of the items dir>`, defaulting to `<agent>`. It writes the row and the audit event in one transaction.
- Produces: `AgentDetailResponse.evals: Array<{ id, suite, version, promptSha256, provider, passed, summary: json, ranAt }>`, the newest 20.
- CLI: `node dist/cli.js import-eval --file <path> [--ran-at ISO]`. `--ran-at` defaults to the file's mtime.

- [ ] **Step 1: Write the failing tests** in `agent-evals.test.ts`:
  - `imports a reviewer eval output and shows it on the agent`: import `{provenance:{agent:'code-reviewer',version:'1.1.0',promptSha256:'4568…',provider:'claude-code'},summary:{passed:true,recall:0.95,…},results:[…]}`. Then `GET /api/v1/agents/code-reviewer` → `evals[0]` has `passed: true`, `version: '1.1.0'`, `summary.recall: 0.95`. One `agent_eval.imported` audit event exists.
  - `refuses an unknown agent and writes nothing`: rejects with `unknown agent nope`, and the row count is unchanged.
  - `refuses a malformed file`: missing `provenance` rejects, and nothing is written.
  - `keeps an eval of a version that is not active`: version `'0.9.0'` is stored and returned with that version.
- [ ] **Step 2: Run them and watch them fail.** Run (apps/control-plane): `pnpm exec vitest run --project integration --no-file-parallelism test/integration/agent-evals.test.ts`. Expected: FAIL, because the table, the service and the field do not exist.
- [ ] **Step 3: Implement the migration, the service, the CLI command and the `evals` field.**
- [ ] **Step 4: Run them.** Expected: PASS. `pnpm codegen` then `pnpm codegen:check` pass.
- [ ] **Step 5: Commit** `feat(agents): imported eval results per agent version`.

### Task 2: Overview and cost/agent metrics endpoints

**Files:**
- Create: `apps/control-plane/src/metrics/metrics.module.ts`, `metrics.controller.ts`, `metrics.service.ts`
- Modify: `apps/control-plane/src/app.module.ts`, `src/openapi/responses.ts`
- Test: `apps/control-plane/test/integration/metrics.test.ts`

**Interfaces:**
- `GET /api/v1/overview` → `OverviewResponse { activeTasksByStatus: Record<string, number>, blockedTasks: {count, items: Array<{id, key, title, projectId, blockedReason}>}, runningAgents: Array<{agentKey, runs}>, pendingApprovals: number, spendMonthToDateUsd: number, projects: number }`.
  - Active tasks are `kind='task'` rows whose status is not terminal per doc 12 (`DONE`, `CANCELLED`).
  - Blocked items are the 20 most recently updated.
  - Running counts `agent_runs.status IN ('CLAIMED','RUNNING','PAUSED')`.
  - The month to date is the UTC month.
- `GET /api/v1/metrics/costs?from&to&groupBy=day|project|agent|model` → `CostMetricsResponse { from, to, groupBy, totalUsd, llmCalls, inputTokens, outputTokens, groups: Array<{ key: string|null, label: string, costUsd, llmCalls, inputTokens, outputTokens }> }`.
  - `day` keys are `YYYY-MM-DD` (UTC).
  - `project` keys are the project id or null, with label = project name or "Unassigned".
  - `agent` keys are `agent_runs.agent_key`; `model` keys are `llm_calls.model`.
  - Groups are sorted by cost descending, except `day`, which is ascending by date.
- `GET /api/v1/metrics/agents?from&to` → `AgentMetricsResponse { from, to, items: Array<{ agentKey, runs, succeeded, failed, successRate: number|null, avgDurationMs: number|null, costUsd }> }`.
  - Runs are those created in the range.
  - `successRate = succeeded / (succeeded + failed)`, where failed = FAILED, LOST or NEEDS_HUMAN. It is null when both are 0.
  - Cost is the sum of those runs' `llm_calls`.
- `MetricsService.range(query): {from: Date, to: Date}` enforces the Global Constraints' range rules.

- [ ] **Step 1: Write the failing tests** in `metrics.test.ts`. Seed two projects, runs for two agents (one with `project_id` null) and `llm_calls` across two models and three days, with costs like `0.123457`.
  - `the cost groups reconcile with llm_calls for a period (M6 AC 7)`: for each `groupBy`, the sum of `groups[].costUsd` equals `totalUsd` within 1e-6. `totalUsd` equals `SELECT sum(cost_usd) FROM llm_calls WHERE occurred_at >= from AND occurred_at < to`, run directly. A call exactly at `to` is excluded, and a call at `from` is included.
  - `calls of runs without a project are Unassigned`: the `project` group has `key: null`, `label: 'Unassigned'`.
  - `an empty period is zero, not an error`: `totalUsd: 0, groups: []`.
  - `a range over 366 days is refused`: 400.
  - `the overview counts active, blocked, running, pending and month-to-date spend`: exact numbers from the seed.
  - `agent metrics compute success rate and cost`: one agent with 3 SUCCEEDED and 1 FAILED → `successRate: 0.75`. An agent with only RUNNING → `successRate: null`.
  - `metrics need a session`: 401 without one.
- [ ] **Step 2: Run them and watch them fail** (404: no routes).
- [ ] **Step 3: Implement the module, service (SQL over `numeric`) and DTOs.**
- [ ] **Step 4: Run them.** Expected: PASS. `pnpm codegen` passes.
- [ ] **Step 5: Commit** `feat(metrics): org overview, cost and agent metrics`.

### Task 3: Dashboard: Overview and Agents screens

**Files:**
- Create: `apps/dashboard/src/features/overview/OverviewPage.tsx`, `features/agents/AgentsPage.tsx`, `features/agents/AgentPage.tsx`
- Modify: `apps/dashboard/src/app/routes.tsx` (index → `/overview`; `agents`, `agents/:key`), `app/Layout.tsx` (nav: Overview, Projects, Agents, Costs, Approvals), `src/api/types.ts`
- Test: `apps/dashboard/test/overview.test.tsx`, `apps/dashboard/test/agents.test.tsx`, fixtures in `test/fixtures.ts`

**Interfaces:**
- Consumes: Task 1's `AgentDetailResponse.evals` and Task 2's `/overview`, through the generated `api` client.
- The Overview shows KPI tiles (active tasks, blocked, running agents, pending approvals, spend MTD with `Money`), plus the blocked tasks list linking to `/tasks/:id`.
- The Agents list is a table: name, role, version, enabled, runs 7d, success 7d.
- Agent detail shows the definition summary, the prompt in a `<pre>`, a versions table (owner sees "Activate" through `ConfirmButton` on inactive versions), an enable/disable toggle (owner only), the evals table (suite, version, provider, passed/failed badge, key summary numbers, ran at) and recent runs linking to `/runs/:id`.

- [ ] **Step 1: Write the failing tests**:
  - `overview shows the KPIs and links blocked tasks`.
  - `agents list shows each agent`.
  - `agent detail shows versions, evals and the prompt as text`. A prompt containing `<script>alert(1)</script>` renders as text, with no script element.
  - `a member sees no activate or disable controls`; `an owner activates a version after confirming` (asserts the POST).
  - `an agent with no evals says so`.
  - axe on Overview, Agents and Agent detail: no serious or critical violations (existing `test/axe.ts`).
- [ ] **Step 2: Run them and watch them fail.** Run (apps/dashboard): `pnpm exec vitest run test/overview.test.tsx test/agents.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement the screens and routes.**
- [ ] **Step 4: Run them.** Expected: PASS. The existing `app.test.tsx` expectations for the index route are updated to `/overview` (ruling if any test pinned `/projects`).
- [ ] **Step 5: Commit** `feat(dashboard): overview and agents screens`.

### Task 4: Dashboard: Costs screen, docs, all checks

**Files:**
- Create: `apps/dashboard/src/features/costs/CostsPage.tsx`
- Modify: `routes.tsx` (`costs`), `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-114 eval import, IN-115 metrics semantics, IN-116 M6 split), `docs/blueprint/15-milestones.md` (tick AC 7), `README.md`
- Test: `apps/dashboard/test/costs.test.tsx`

**Interfaces:**
- Consumes: Task 2's `/metrics/costs` and `/metrics/agents`.
- Range controls: from/to date inputs (default last 30 days) and a group-by select. The table shows group, cost, calls and tokens, with a total row equal to `totalUsd`. Below it is the agent metrics table. The URL search params hold the range, so it can be shared.

- [ ] **Step 1: Write the failing tests**:
  - `costs shows groups and the total` (the total row text equals `totalUsd`).
  - `changing group-by refetches with the new groupBy` (asserts the request URL).
  - `an empty period says No spend in this period`.
  - `Unassigned project label is shown`.
  - axe on Costs.
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all checks.** Root: `pnpm lint`, `pnpm typecheck`, `pnpm codegen:check`, `pnpm test`. Python checks unchanged. Integration: `agent-evals`, `metrics`, `openapi`, `agents-api`. Expected: all pass.
- [ ] **Step 5: Docs and commit** `docs: M6a — overview, agents, costs` (tick AC 7 with the reconciliation test named).
