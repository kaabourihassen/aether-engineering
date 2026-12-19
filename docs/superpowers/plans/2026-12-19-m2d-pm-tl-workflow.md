# M2d — PM/TL Workflow and Scheduler Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A submitted requirements document flows through the Project Manager to a pending plan approval (M2 AC 4). After approval, the Tech Lead produces an architecture proposal and a task breakdown that become real tasks. ADR drafts gate readiness (AC 5), and a scheduler assigns READY tasks to developer agents.

**Architecture:**
- **Policies decide, agents propose.** Every step is a deterministic workflow policy in the control plane, which reacts to two hooks:
  - **Run completing:** before the run's status is written.
  - **Approval decided:** inside the decision's transaction.
- **Agents never choose the next state** (doc 03 §3). They return structured outputs (`ProjectPlan`, `ArchitectureProposal`, `TaskBreakdown`). The control plane validates them semantically and applies them. This is the `plan.submit` effect, done from the output instead of through a tool call.
- **Scheduler:** moves READY tasks to ASSIGNED and stops there. ASSIGNED → IN_PROGRESS needs a workspace (M3).
- **Runtime:** gains a token-budgeted memory section in the context (doc 04 §6).

**Tech Stack:** NestJS 12 + Drizzle + Postgres 16; Python 3.12 runtime; contracts from JSON Schema.

**Spec:**
- `docs/blueprint/15-milestones.md` (M2 AC 4, 5)
- `05-agent-specifications.md` §2–§5 (tools, activation rules, PM/TL cards)
- `07-communication-contracts.md` §7 (output schemas)
- `03-control-plane-nestjs.md` §3 (policies)
- `12-task-state-machine.md` (T1, T2, T3)
- `04-agent-runtime-python.md` §4, §6 (gather_context, budgets)
- `09-api-specification.md` §2 (`/requirements/{rev}:submit`, approvals)
- `08-database-schema.md`

## Scope (M2 sub-plan table)

| Sub-plan | Delivers | M2 AC |
|---|---|---|
| M2a–M2c (merged) | task engine; registry + LLM; memory | 1, 2, 3, 6, 8 (7 half) |
| **M2d (this plan)** | requirements → PM → plan approval → TL architecture (ADR approvals) → TL breakdown → tasks → READY → scheduler → ASSIGNED; memory in the PM/TL context | 4, 5 |
| M2e | dashboard + optional Langfuse profile | UI half of 7 |

**Deferred on purpose (decision for the PO, see "Decisions"):**
- **Tool gateway:** `POST /internal/v1/tools/{tool}:invoke`, the runtime tool loop, `memory.propose` and `handoff.create` move to M3. Their first real users are the developer agents, which need the executor's workspace tools there anyway.
- **What M2d does instead:** PM and TL make one structured completion each, and the platform applies their outputs. ADR drafts become proposed memory documents from the `ArchitectureProposal` output itself, which is what `memory.propose` would have done.

## Global Constraints

- "LLMs never choose the next state. They only return structured outcomes, which policies map to transitions." (doc 03 §3)
- **No silent PM/TL runs:**
  - Activation follows doc 05 §4: `requirements.submitted` → PM; `plan.approved` → TL (architecture); `story.approved` → TL (task breakdown).
  - A disabled agent is never run. For a direct PO action this is refused (409 `POLICY_DENIED`); for a policy-triggered step it is skipped with an audit event.
- PM/TL limits come from their definitions (PM 40 steps / $3; TL 60 steps / $6). A run gets its project (and task) ids, so its capability token carries `prj`/`tsk` (memory scope, M2c).
- "`DONE` is reachable only through the merge event"; PM "must not override architecture". The plan never sets a task status beyond what T1/T2/T3 allow.
- Guards read the database, never the agent's claim (doc 12 §4). Every transition goes through `WorkflowService.transition`.
- **Approvals:** a decision only records the human's answer (M2a). Effects run in policies inside the same transaction.
- **Never fabricate evidence:** the live LLM tests are skipped and reported as skipped when there is no API key.
- **Conventions:** ESM imports end in `.js`; edit schema JSON with targeted edits; migrations are new files (the migrator rejects edits to applied ones); commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; `pnpm lint` + `pnpm typecheck` (and ruff/mypy) before each commit.

## Decisions this plan makes (record as IN-30..IN-37)

- **IN-30 Requirement ids:**
  - A requirements document names its requirements `REQ-<n>`.
  - `:submit` extracts the distinct ids (`/\bREQ-\d+\b/g`) into `requirement_documents.requirement_refs` and refuses a document with none (400 `VALIDATION_FAILED`).
  - The ids make "every requirement is traced to ≥ 1 story" checkable.
- **IN-31 Outputs instead of the tool gateway:**
  - `plan.submit` is applied from the PM/TL structured output.
  - ADR drafts become `proposed` project memory documents (kind `adr`) with an `architecture` approval each.
  - The architecture overview becomes an `active` project memory document (kind `architecture`).
  - The tool gateway and `memory.propose`/`handoff.create` move to M3.
- **IN-32 Purposes:**
  - A run's output schema is `definition.purposes[purpose] ?? definition.output_schema`.
  - Purposes used: PM `plan`; TL `architecture` (`ArchitectureProposal`) and `breakdown` (`TaskBreakdown`).
- **IN-33 Plan validation and re-plan:**
  - A `ProjectPlan` is accepted only if all of these hold:
    - epic and story refs are unique;
    - every story has ≥ 1 acceptance criterion;
    - every `dependsOn` names a story of the plan;
    - the story graph is acyclic;
    - every traceability ref is a known `REQ-<n>`;
    - every `REQ-<n>` of the document is traced to ≥ 1 existing story.
  - Otherwise the run ends `FAILED` (`OUTPUT_SCHEMA_VIOLATION` / `PLAN_INVALID`, with the reasons). A new PM run gets the reasons as `input.previousErrors`.
  - At most 3 attempts per revision (`PLAN_MAX_ATTEMPTS`); then `plan.failed` is audited and the PO resubmits.
  - The same rules apply to a `TaskBreakdown`: `storyId` must equal the run's task, refs must be unique, deps must be within the breakdown and acyclic, and each task needs ≥ 1 criterion.
- **IN-34 Superseding:**
  - Submitting revision N supersedes earlier `submitted` revisions.
  - Their pending `plan` approvals become `superseded`, and their active PM runs get the `cancel` directive.
  - Approving a superseded plan is impossible: the approval is no longer pending.
- **IN-35 ADR gate (AC 5):**
  - New guard on T2 (`noPendingArchitecture`): the project has no `pending` `architecture` approval and no non-terminal TL `architecture` run.
  - Rejecting an ADR archives its document and starts a TL architecture revision run with the PO's note.
  - T2 gains actor `SYS`, for re-evaluating readiness when an ADR or a dependency resolves (doc 12 T19 "dependents re-evaluated").
  - T1's guard also accepts the task's **own** approved `plan_approval_id`, which epics need: they have no parent.
- **IN-36 Scheduler:**
  - Runs every `SCHEDULER_INTERVAL_MS` (default 5000, only when `BACKGROUND_JOBS`) and on `scheduler.notify`.
  - Under a transaction-level advisory lock, it walks READY tasks of active projects by priority, then age.
  - It picks the enabled developer agent whose activation matches `required_role`, if that agent has a free slot: author assignments on tasks in ASSIGNED…AWAITING_HUMAN_APPROVAL in that project, counted against `concurrency.max_per_project`.
  - It assigns the author and transitions T3 (`SYS`).
  - It never creates runs (M3, after workspaces).
  - Budgets are deferred: there is no project budget column yet, so "budget available" is recorded as `true` with a TODO in IN-36.
- **IN-37 Context assembly:**
  - Before its completion, a PM/TL run with a memory client builds a "Memory" system block from `memory.search` (query from the purpose input) plus pinned documents.
  - The block is capped by doc 04 §6 shares of `CONTEXT_BUDGET_TOKENS` (default 100 000): organization 10 %, project 20 %, task 25 %, using estimated tokens (`ceil(chars / 4)`).
  - Pinned documents go first. A hit that does not fit is cut to the remaining budget, never dropped silently: the block says how many hits were omitted.

## Review Focus

1. **An LLM plan that skips a requirement, invents a `REQ-` id, or has a dependency cycle:** it never reaches the approval centre, no task is created, re-planning is bounded, and the reasons are visible on the failed run. Test in Task 2.
2. **The requirements change after a plan was produced:** the old plan's approval is superseded, its PM run is cancelled, and approving or materialising it is impossible. Test in Task 2.
3. **A completion or approval delivered twice** (runtime retry; a double-click on "approve"): tasks are materialised exactly once and runs are not duplicated (idempotency keys). Test in Tasks 1 and 3.
4. **Tasks while an ADR is pending or was rejected:** they stay PLANNING until no architecture approval is pending and no revision is running, then become READY without a manual step. Test in Task 4.
5. **Concurrent scheduler ticks, a paused project, a disabled agent, a full concurrency slot:** no double assignment, no assignment in a paused project or to a disabled agent, never more than `max_per_project`. Test in Task 5.

---

### Task 1: Run and approval plumbing for workflow policies

**Files:**
- Modify:
  - `apps/control-plane/src/runs/runs.service.ts` (`createForWorkflow`, completion hooks, purpose → output schema)
  - `apps/control-plane/src/approvals/approvals.service.ts` (decision hooks)
  - `apps/control-plane/src/agents/agent-files.ts` (expose `purposes`)
- Create: `apps/control-plane/src/workflow/policy-hooks.ts`
- Test: `apps/control-plane/test/integration/workflow-hooks.test.ts`

**Interfaces:**
- Produces:

```ts
// workflow/policy-hooks.ts
export interface RunCompletionHook {
  /** Inside complete()'s transaction, before the status is written. Returning an error turns SUCCEEDED into FAILED. */
  onRunCompleting(tx: Tx, run: AgentRunRow, result: AgentRunResult): Promise<{ error?: RunError } | void>;
}
export interface ApprovalDecidedHook { onApprovalDecided(tx: Tx, approval: ApprovalRow): Promise<void> }
export const RUN_COMPLETION_HOOKS = Symbol('RUN_COMPLETION_HOOKS');   // multi-provider: RunCompletionHook[]
export const APPROVAL_DECIDED_HOOKS = Symbol('APPROVAL_DECIDED_HOOKS');
// runs.service.ts
createForWorkflow(tx: Tx, input: { agentKey: string; purpose: string; input: Record<string, unknown>; projectId: string;
  taskId?: string; idempotencyKey: string }, actor: Actor): Promise<AgentRunRow | null>   // null = agent disabled (audited 'workflow.activation_skipped')
```

- [ ] **Step 1: Write the failing tests:**
  - `createForWorkflow`:
    - sets `project_id`/`task_id`; the claimed token carries `prj`/`tsk`;
    - TL with purpose `breakdown` gets `outputSchema` `outputs/TaskBreakdown@1` and purpose `architecture` gets `outputs/ArchitectureProposal@1`;
    - the same idempotency key twice → one run;
    - a disabled agent → `null` plus an audit row.
  - A registered test hook that returns an error turns a SUCCEEDED completion into `FAILED` with that error.
  - Completing twice calls the hook once (the second call is the idempotent replay).
  - A decision hook runs once per decision, in the same transaction: a hook that throws rolls the decision back.
- [ ] **Step 2: Run** `pnpm --filter @aether/control-plane exec vitest run --project integration test/integration/workflow-hooks.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Hooks are injected as arrays (`@Optional() @Inject(TOKEN) hooks: Hook[] = []`); policy modules register with `{ provide: RUN_COMPLETION_HOOKS, useExisting: X, multi }` via a small registry service, since Nest has no multi-providers. The test registers its hook through that registry.
- [ ] **Step 4: Run** the test plus `runs.test.ts`, `approvals`-related tests → PASS.
- [ ] **Step 5: Commit** `feat(workflow): run and approval hooks, workflow-created runs, purposes`.

### Task 2: Requirements → PM → plan approval (AC 4)

**Files:**
- Create:
  - `apps/control-plane/migrations/0006_planning.sql`: `requirement_documents.requirement_refs text[] NOT NULL DEFAULT '{}'`; table `project_plans(id, project_id, requirement_document_id, run_id, attempt int, plan jsonb, status CHECK in pending/approved/rejected/superseded, approval_id, task_map jsonb NOT NULL DEFAULT '{}', created_at)`.
  - `apps/control-plane/src/planning/{planning.module,planning.policy,plan-validator}.ts`
  - `packages/contracts/fixtures/requirements/sample-shop.md` (REQ-1..REQ-6)
  - `packages/contracts/fixtures/outputs/ProjectPlan.sample-shop.json` (valid for it: 2 epics, 6 stories, a dependency chain, every REQ traced)
- Modify: `projects/projects.service.ts` and `projects.controller.ts` (`POST /api/v1/projects/{id}/requirements/{rev}/submit`, IN-01 path style); `database/schema.ts`.
- Test: `test/integration/planning.test.ts`; `test/unit/plan-validator.test.ts`

**Interfaces:**
- Consumes: Task 1 hooks and `createForWorkflow`.
- Produces:

```ts
export function validateProjectPlan(plan: ProjectPlan, requirementRefs: string[]): string[]            // [] = valid
export function validateTaskBreakdown(b: TaskBreakdown, storyId: string): string[]
// PM run input: { context: { project: { name, key } }, requirements: { documentId, revision, title, bodyMd, refs }, previousErrors?: string[], feedback?: string }
// PM run: agentKey 'project-manager', purpose 'plan', idempotencyKey `plan:${documentId}:${attempt}`
```

- [ ] **Step 1: Write the failing tests.**
  - **Unit (validator), one test per rule, each with its reason string:**
    - a missing trace;
    - an unknown `REQ-99`;
    - a trace to a non-existent story;
    - duplicate refs;
    - a story without criteria;
    - an unknown `dependsOn`;
    - a cycle.
  - **Integration (runtime simulated by claim + complete with fixtures, as in `runs.test.ts`):**
    - Submitting the fixture stores refs `REQ-1..REQ-6` and creates one PM run (project set, purpose `plan`). Completing it with the sample plan creates a `project_plans` row and a pending `plan` approval whose summary names the revision (**AC 4**).
    - A submitted document with no `REQ-` id → 400. A disabled PM → 409 `POLICY_DENIED`.
    - **Review Focus 1:**
      - an invalid plan → run `FAILED` (`PLAN_INVALID`, the reasons in the error message), no approval, and a new PM run with `previousErrors`;
      - after 3 invalid attempts there is no 4th run and `plan.failed` is audited.
    - **Review Focus 2:** submitting revision 2 while revision 1's plan approval is pending:
      - approval → `superseded`; revision 1 → `superseded`;
      - revision 1's active PM run gets directive `cancel` at its next heartbeat;
      - `POST /approvals/{old}/approve` → 409.
    - A plan rejected with a note → a new PM run with `feedback`.
- [ ] **Step 2: Run** both tests → FAIL.
- [ ] **Step 3: Implement** `PlanningPolicy` (a `RunCompletionHook` for `project-manager`/`plan` and an `ApprovalDecidedHook` for `plan` rejections) and the submit route.
- [ ] **Step 4: Run** → PASS; `pnpm --filter @aether/contracts test` (fixtures stay valid).
- [ ] **Step 5: Commit** `feat(planning): requirements submission, PM plan validation and plan approval`.

### Task 3: Plan approval → epics/stories → TL architecture → ADR approvals

**Files:**
- Create: `apps/control-plane/src/planning/architecture.policy.ts`
- Modify: `planning.policy.ts`; `workflow/task-state-machine.ts` and `facts-loader.ts` (T1 accepts the task's own approved `plan_approval_id`, IN-35)
- Test: extend `planning.test.ts`; extend `task-state-machine` unit/property tests for the T1 change

**Interfaces:**
- Consumes: `MemoryService.createDocument` / `setStatus` (M2c); `TasksService.create`; `WorkflowService.transition`.
- Produces:
  - `project_plans.task_map` (`{ [ref]: taskId }`);
  - TL architecture run: purpose `architecture`, idempotencyKey `architecture:${planId}:${n}`, input `{ context: { project }, plan, stories: [{ref, taskId, title}], feedback? }`.

- [ ] **Step 1: Write the failing tests:**
  - **Approving the plan:**
    - epics and stories are created (kind, parent, priority, criteria with the plan's refs, story dependencies from `dependsOn`, `plan_approval_id` set);
    - they move to PLANNING via T1 (`SYS`);
    - the requirements document becomes `approved`;
    - one TL architecture run exists.
  - **Review Focus 3:** approving twice → the second is 409 and the task count is unchanged. Replaying the PM completion creates nothing new.
  - **Completing the architecture run with the fixture `ArchitectureProposal`:**
    - one active project memory document of kind `architecture` (rendered markdown, queued for indexing);
    - one `proposed` document of kind `adr` per draft;
    - one pending `architecture` approval per ADR (subject `memory_document`).
  - Approving an ADR → its document `active` (queued for indexing). Rejecting one → `archived`, plus a TL architecture revision run with `feedback`.
  - Once architecture is accepted, the first TL breakdown run exists. It goes to the first story in dependency order (purpose `breakdown`, `taskId` = story, idempotencyKey `breakdown:${storyId}`).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `planning.test.ts`, `workflow.test.ts`, `task-state-machine.property.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(planning): materialise approved plans, TL architecture and ADR approvals`.

### Task 4: TL breakdown → tasks → READY with the ADR gate (AC 5)

**Files:**
- Create: `apps/control-plane/src/planning/breakdown.policy.ts`, `apps/control-plane/src/planning/readiness.service.ts`
- Modify: `workflow/task-state-machine.ts` (T2 actors + `SYS`; guard `noPendingArchitecture`), `facts-loader.ts` (`pendingArchitecture: boolean`)
- Test: `test/integration/breakdown.test.ts`; property-test update

**Interfaces:**
- Produces: `ReadinessService.promote(tx, projectId): Promise<string[]>`. It tries T2 (actor `SYS`) for every PLANNING task of kind `task` in the project and returns the ids that became READY. Guard failures are expected and quiet.

- [ ] **Step 1: Write the failing tests:**
  - **Completing a breakdown run with the fixture `TaskBreakdown`** (its `storyId` set to the run's story):
    - tasks of kind `task` under the story, with `required_role` and criteria (`AC-1..`);
    - `spec` = `{objective, likelyPaths, contractRefs, testExpectations, estimatedSize}`;
    - dependencies mapped from refs;
    - `repository_id` = the project's only enabled repository (left null when there are 0 or 2+);
    - status PLANNING.
  - The next story's breakdown run is created. The last breakdown creates none.
  - An invalid breakdown (a wrong `storyId`, a cycle, a task with no criteria) → run `FAILED` (`BREAKDOWN_INVALID`), no tasks created, and a retry run while attempts < 3.
  - **AC 5 / Review Focus 4:**
    - while an ADR approval is pending, every new task stays PLANNING, and a PO transition to READY gets 409 `GUARD_FAILED` naming the pending architecture approval;
    - approving the last pending ADR makes the dependency-free tasks READY and leaves dependent ones PLANNING;
    - while a TL revision run is active, nothing becomes READY.
  - A task whose repository is not enabled stays PLANNING.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** `promote` is called after a breakdown is applied, after an architecture approval is decided, and from the T19-style re-evaluation when a task reaches MERGED/DONE (wire the call; M5 produces MERGED).
- [ ] **Step 4: Run** the new tests plus the workflow and property tests → PASS.
- [ ] **Step 5: Commit** `feat(planning): TL task breakdown, readiness with the ADR gate`.

### Task 5: Scheduler (T3)

**Files:**
- Create: `apps/control-plane/src/scheduler/{scheduler.module,scheduler.service}.ts`
- Modify:
  - `config/config.ts` (`SCHEDULER_INTERVAL_MS`, default 5000);
  - `outbox/outbox.relay.ts`: `workflow:scheduler.notify` calls `SchedulerService.tick()` after dispatch. The other `workflow:*` effects are still marked dispatched.
  - `agents/agent-registry.service.ts` (expose `concurrency.max_per_project`)
- Test: `test/integration/scheduler.test.ts`

**Interfaces:**
- Produces: `SchedulerService.tick(): Promise<{ assigned: { taskId: string; agentKey: string }[] }>`.

- [ ] **Step 1: Write the failing tests:**
  - A READY backend task is assigned to `backend-developer` and moves to ASSIGNED (T3, actor `SYS`, audited).
  - A P0 task is assigned before an older P2 one.
  - **Review Focus 5:**
    - two concurrent `tick()` calls assign each task once;
    - with `max_per_project` = 4 and 6 READY backend tasks, 4 are assigned and 2 stay READY;
    - a paused project gets no assignment;
    - a disabled `backend-developer` gets none;
    - a `frontend` task is not assigned to the backend agent.
  - The `scheduler.notify` effect of T2 triggers a tick without waiting for the interval.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Each tick is one transaction under `pg_advisory_xact_lock(hashtext('aether.scheduler'))`; it uses `AssignmentsService.assign` and `WorkflowService.transition` in that transaction.
- [ ] **Step 4: Run** `scheduler.test.ts`, `assignments.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(scheduler): assign READY tasks to developer agents`.

### Task 6: Memory in the PM/TL context, live checks, docs

**Files:**
- Create: `services/agent-runtime/src/aether_runtime/memory/context.py`
- Modify:
  - `agents/llm_agent.py`: before the completion, if `ctx.memory`, add the memory block as a cacheable system block after the prompt.
  - `settings.py`: `CONTEXT_BUDGET_TOKENS`.
- Create tests:
  - `services/agent-runtime/tests/test_context.py`;
  - `tests/test_pm_tl_live.py`: skipped without `ANTHROPIC_API_KEY`. PM on `sample-shop.md` → the plan passes the same validator rules (ported checks: traced REQs, acyclic).
- Docs: `IMPLEMENTATION-NOTES.md` (IN-30..IN-37), `15-milestones.md` (tick AC 4 and AC 5 with test names), README ("From requirements to tasks": submit, approve, what happens, the `REQ-<n>` convention).

**Interfaces:**
- Produces:

```python
async def build_memory_block(memory: MemoryClient, query: str, *, budget_tokens: int, has_task: bool) -> str
```

  - The block has three shares:
    - organization: 10 % of `budget_tokens`;
    - project: 20 %;
    - task: 25 %, only if `has_task`.
  - Query per purpose:
    - `plan`: the requirements title + first 500 characters;
    - `architecture`: the plan summary;
    - `breakdown`: the story title + criteria.

- [ ] **Step 1: Write the failing tests:**
  - Pinned documents come first.
  - No section exceeds its share (estimated tokens).
  - An oversized hit is cut and the block says `(N more results omitted)`.
  - A run without a memory client gets no block.
  - `MemoryUnavailable` propagates: IN-29 applies, and there is no empty block.
- [ ] **Step 2: Run** `uv run pytest services/agent-runtime` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the full checks:
  - `pnpm lint && pnpm typecheck && pnpm test && pnpm --filter @aether/control-plane test:integration`
  - `uv run ruff check …`, `ruff format --check`, `mypy`, `pytest`

  Everything is green, with the live tests skipped (state it).
- [ ] **Step 5: Commit** `feat(runtime): budgeted memory context for PM and TL; docs`.
