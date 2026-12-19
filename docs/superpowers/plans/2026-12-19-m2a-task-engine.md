# M2a — Task Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Projects, requirement documents, the task hierarchy (epic → story → task) with acceptance criteria and a dependency DAG, minimal approvals, and the full task state machine (T1–T24). Every transition is atomic, guarded, audited and property-tested.

**Architecture:** The state machine is a **pure** module: `decide(facts, to, actor) → Decision`, with no I/O. It is property-tested over ≥10,000 random sequences. `WorkflowService.transition` is the only writer of `tasks.status`. It loads `TaskFacts` from the DB inside a transaction (row lock and version check), calls `decide`, then writes `task_transitions`, `tasks`, `audit.events` and `outbox_events` in that same transaction. Guards whose evidence sources arrive in later milestones (test runs, PRs, reviews, QA) **fail closed**.

**Tech Stack:** NestJS 12 (ESM), Drizzle 0.45 + hand-written SQL migrations, zod 4, Vitest 5, fast-check 5, Testcontainers.

**Spec:** `docs/blueprint/12-task-state-machine.md` (transitions and invariants), `08-database-schema.md` §2 (DDL for projects, requirement_documents, repositories, tasks, acceptance_criteria, task_dependencies, task_transitions, approvals), `03-control-plane-nestjs.md` §3 (workflow engine), `09-api-specification.md` (Projects, Tasks and Approvals sections), `15-milestones.md` (M2 acceptance criteria 2 and 3).

## M2 plan set

M2 is split into five plans. Each produces working, tested software:

| Plan | Delivers | M2 acceptance criteria |
|---|---|---|
| **M2a Task engine** (this plan) | projects, requirements, tasks/criteria/DAG, approvals (minimal), state machine + WorkflowService, REST API | 2, 3 |
| M2b Agent registry + LLM | `agents/` definitions + prompts for all 10 agents (sha recorded), registry tables, enable/disable, `ModelClient` (Anthropic, structured output), `llm_calls`/`model_prices`, per-run limits → `LIMIT_EXCEEDED`, optional Langfuse | 1, 7, 8 |
| M2c Memory | memory documents/chunks, local embedding model (U-02), scoped hybrid search, project isolation | 6 |
| M2d PM/TL workflow + scheduler | requirements submit → PM run → `ProjectPlan` → plan approval → TL → `ArchitectureProposal` + `TaskBreakdown` → tasks; ADR approvals gate READY; scheduler (T3) | 4, 5 |
| M2e Dashboard | React UI: projects, requirements, task board, run live view, approvals | (UI parts of 4, 5, 7) |

Order: M2a → M2b → M2c → M2d → M2e. M2b and M2c are independent of each other.

## Global Constraints

- Control plane is ESM: relative imports end in `.js`.
- Primary keys are uuid v7 (`newId()` in `src/common/ids.ts`). Mutable tables have `updated_at` and `version int` (optimistic locking).
- Migrations are forward-only plain SQL in `apps/control-plane/migrations/`. The next file is `0002_tasks.sql`. Never edit `0001_foundation.sql`: the migrator rejects modified files.
- The `aether_app` role receives table privileges through the default privileges set in 0001. Verify that new tables are covered.
- Errors are problem+json through `ProblemException` / `problems.*` (`src/common/problem.ts`). New codes are added to `ErrorCode`.
- `If-Match: <version>` is required on task transitions. A mismatch returns **412** with code `VERSION_CONFLICT`.
- Public routes are guarded by `@Auth('session')`. Mutations need CSRF; the existing guard already enforces it.
- Project key matches `^[A-Z][A-Z0-9]{1,9}$`. Task keys are `<KEY>-<n>` from `projects.task_seq`.
- Terminal task states: `DONE`, `REJECTED`, `CANCELLED`. `FAILED` is terminal for automation; only the PO re-opens it, to `READY`, via approval.
- `review_cycles` and `qa_cycles` limit: `< 3`, otherwise → `BLOCKED` with reason `ESCALATED`.
- LLMs never choose task states. Only `WorkflowService.transition` writes `tasks.status`.

## Decisions this plan makes (record in `docs/blueprint/IMPLEMENTATION-NOTES.md` as IN-12..IN-14)

- **IN-12 Repositories before GitHub:** `repositories` is created now with `installation_id` and `github_repo_id` **nullable** (no FK to `github_installations`, which arrives in M4). The PO registers a repository record by hand (`full_name`, `default_branch`, `enabled`), which lets guard T2 work in M2. M4 adds the FK and NOT NULL in an expand/contract migration.
- **IN-13 Fail-closed evidence guards:** guards that need test runs, PRs, reviews, QA or merge data (T5, T6, T8, T13, T17, T20) deny with `GUARD_FAILED` / `evidence source unavailable` until their sources exist (M3/M4). No path to `MERGED` exists in M2.
- **IN-14 Agents/assignments in M2b:** `agents` and `assignments` tables ship with M2b. In M2a, `TaskFacts.assignedAuthor` is always `null`, so DEV-actor transitions are denied.

## Review Focus

1. **Concurrent transitions on one task** (two requests with the same `If-Match`): exactly one succeeds and the other gets 412; one `task_transitions` row. Test in Task 5.
2. **Dependency cycles through indirect paths** (A→B→C→A) and self-dependency: rejected with 409 `DEPENDENCY_CYCLE`, nothing written. Test in Task 4.
3. **Cross-project references** (a dependency, parent or repository from another project): rejected with 400. A crafted id must not leak another project's task. Test in Task 4.
4. **Unblock to a state that is no longer valid** (BLOCKED → `status_before_block` when that state's guards now fail, e.g. a dependency regressed): the guards for the target state are re-evaluated rather than blindly restored. Test in Task 2.
5. **Human transition to a non-human target** (PO posts `{to: "MERGED"}`): 409 `INVALID_TRANSITION`, never a silent no-op. Test in Task 6.

---

### Task 1: Schema for projects, requirements, repositories, tasks, transitions, approvals

**Files:**
- Create: `apps/control-plane/migrations/0002_tasks.sql`
- Modify: `apps/control-plane/src/database/schema.ts`
- Modify: `apps/control-plane/test/integration/database.test.ts` (add the immutability check for `task_transitions`)

**Interfaces:**
- Produces Drizzle tables `projects`, `requirementDocuments`, `repositories`, `tasks`, `acceptanceCriteria`, `taskDependencies`, `taskTransitions`, `approvals`, exported via `schema`.
- Produces `export const TASK_STATUSES = [...] as const` and `export type TaskStatus = (typeof TASK_STATUSES)[number]` in `schema.ts`. Order exactly as in the `task_status` enum of 08 §2.

- [ ] **Step 1: Write the failing test** in `database.test.ts`:

```ts
it('task_transitions is append-only for the app role', async () => {
  await expect(appPool.query(`UPDATE task_transitions SET reason = 'x'`)).rejects.toThrow(/permission denied/);
  await expect(appPool.query('DELETE FROM task_transitions')).rejects.toThrow(/permission denied/);
});
```

- [ ] **Step 2: Run** `pnpm --filter @aether/control-plane test:integration -- database` → FAIL (relation does not exist).
- [ ] **Step 3: Write `0002_tasks.sql`.** Copy the 08 §2 DDL for `projects`, `requirement_documents`, `repositories` (with IN-12 nullability, no `github_installations` FK), `task_status`, `tasks`, `acceptance_criteria`, `task_dependencies`, `task_transitions`, `approvals`, plus their indexes. Also add:
  - `REVOKE UPDATE, DELETE ON task_transitions FROM aether_app;`
  - `ALTER TABLE tasks ADD CONSTRAINT tasks_kind_fields CHECK (kind = 'task' OR (type IS NULL AND required_role IS NULL));`
  - FK `requirement_documents.approval_id` and `tasks.plan_approval_id` → `approvals(id)`.
- [ ] **Step 4: Mirror the tables in `schema.ts`.** `task_status` uses `pgEnum('task_status', TASK_STATUSES)`. The existing "Drizzle schema mirrors the SQL schema" test covers drift.
- [ ] **Step 5: Run** the integration database suite → PASS (7 existing + 1 new).
- [ ] **Step 6: Commit** `feat(db): tasks, projects, approvals schema (M2a)`.

### Task 2: Pure task state machine

**Files:**
- Create: `apps/control-plane/src/workflow/task-state-machine.ts`
- Create: `apps/control-plane/src/workflow/actor-class.ts`
- Test: `apps/control-plane/test/unit/task-state-machine.test.ts`

**Interfaces:**
- Consumes: `TaskStatus` from `schema.ts`; `Actor` from `src/audit/audit-hash.ts`.
- Produces:

```ts
export type ActorClass = 'PO' | 'PM' | 'TL' | 'DEV' | 'REV' | 'QA' | 'SEC' | 'SYS';
export function actorClass(actor: Actor, assignedAuthor: string | null): ActorClass | null;
// human → PO; system|service → SYS; agent 'project-manager' → PM, 'tech-lead' → TL, 'code-reviewer' → REV,
// 'qa-engineer' → QA, 'security-engineer' → SEC; agent === assignedAuthor → DEV; anything else → null

export interface TaskFacts {
  task: { kind: 'epic' | 'story' | 'task'; status: TaskStatus; statusBeforeBlock: TaskStatus | null;
          blockedReason: string | null; reviewCycles: number; qaCycles: number;
          requiredRole: string | null; createdByPO: boolean };
  parentPlanApproved: boolean;          // T1
  criteriaCount: number;                // T2
  repository: { enabled: boolean } | null;   // T2
  dependencyStatuses: TaskStatus[];     // T2
  pendingScopeChange: boolean;          // T2
  projectPaused: boolean;               // T3
  assignedAuthor: string | null;        // T4/T5 (always null until M2b)
  evidence: EvidenceFacts | null;       // T5/T6/T8/T13/T17/T20: the DB loader returns null until M3/M4 → guards fail closed
  approval: { kind: string; status: 'approved' | 'rejected'; decidedByHuman: boolean } | null; // T10/T18/T22/T23/FAILED→READY
}
export interface EvidenceFacts {
  headSha: string; testRunsGreenOnHead: boolean; prExistsOnHead: boolean;
  review: { outcome: string; headSha: string; reviewer: string; author: string; blockingFindings: number } | null;
  secVerdict: 'PASS' | 'PASS_WITH_FINDINGS' | 'BLOCK' | null;
  qa: { verdict: 'PASSED' | 'FAILED'; headSha: string; allCriteriaVerified: boolean; bugCount: number } | null;
  merge: { mergedSha: string; approvalBoundSha: string; approvedByHuman: boolean } | null;
}
export type Decision =
  | { ok: true; transition: TransitionId; to: TaskStatus; effects: Effect[] }
  | { ok: false; code: 'INVALID_TRANSITION' | 'ACTOR_NOT_PERMITTED' | 'GUARD_FAILED'; detail: string };
export type TransitionId = `T${number}` | 'REOPEN';
export type Effect = { type: string; payload?: Record<string, unknown> };   // e.g. 'scheduler.notify', 'runs.pause', 'notify.po'
export function decide(facts: TaskFacts, to: TaskStatus, actor: ActorClass | null, reason?: string): Decision;
export const TERMINAL: ReadonlySet<TaskStatus>;   // DONE, REJECTED, CANCELLED
```

The transition table is a `TransitionDef[]` (`id`, `from` (status or `'*nonTerminal'` / `'*active'`), `to`, `actors`, `guards: Guard[]`, `effects`). Each guard is `(f: TaskFacts, reason?: string) => string | null`, which returns a denial detail or null. Copy guards and actors from doc 12 §2, row by row. Special rules:
- T11/T15: if the cycle counter is `>= 3`, the decision is **ok with `to: 'BLOCKED'`** and `blockedReason 'ESCALATED'` (the redirect is part of the transition, not a denial).
- T21: `reason` required. Effect `runs.pause`, `notify.po`, `notify.pm`.
- T22: target = `statusBeforeBlock`. If `blockedReason === 'ESCALATED'`, actor must be PO **and** `approval.kind === 'resume_escalated'` approved. **Re-run the target state's entry guards** (T2's guards when returning to READY). See Review Focus 4.
- T23: PO, or PM with an approved `approval` of any kind for this task.
- `REOPEN`: FAILED → READY, PO only, with an approved approval.
- Epics and stories: `decide` returns `INVALID_TRANSITION` for every `to` except `CANCELLED`/`BLOCKED`. Their status is derived (Task 4).

- [ ] **Step 1: Write table-driven failing tests.** One `it` per row T1–T24 plus REOPEN, each with a minimal happy `TaskFacts` and ≥1 denial case. Required cases:

```ts
expect(decide(f({ status: 'PLANNING', criteriaCount: 0 }), 'READY', 'TL')).toMatchObject({ ok: false, code: 'GUARD_FAILED' });
expect(decide(f({ status: 'PLANNING', dependencyStatuses: ['IN_PROGRESS'] }), 'READY', 'TL').ok).toBe(false);
expect(decide(f({ status: 'IN_PROGRESS' }), 'IMPLEMENTATION_COMPLETE', 'DEV')).toMatchObject({ ok: false, code: 'GUARD_FAILED' }); // IN-13
expect(decide(f({ status: 'CHANGES_REQUESTED', reviewCycles: 3 }), 'IN_PROGRESS', 'SYS')).toMatchObject({ ok: true, to: 'BLOCKED' });
expect(decide(f({ status: 'IN_PROGRESS' }), 'BLOCKED', 'PM')).toMatchObject({ ok: false }); // no reason
expect(decide(f({ status: 'BLOCKED', statusBeforeBlock: 'READY', blockedReason: 'waiting', dependencyStatuses: ['IN_PROGRESS'] }), 'READY', 'PM'))
  .toMatchObject({ ok: false, code: 'GUARD_FAILED' }); // Review Focus 4
expect(decide(f({ status: 'DONE' }), 'CANCELLED', 'PO')).toMatchObject({ ok: false, code: 'INVALID_TRANSITION' });
expect(decide(f({ status: 'READY' }), 'MERGED', 'PO')).toMatchObject({ ok: false, code: 'INVALID_TRANSITION' });
expect(actorClass({ type: 'agent', agent: 'backend-developer', runId: 'r' }, null)).toBeNull();
```

- [ ] **Step 2: Run** `pnpm --filter @aether/control-plane test -- task-state-machine` → FAIL (module not found).
- [ ] **Step 3: Implement** `task-state-machine.ts` and `actor-class.ts` as specified.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(workflow): pure task state machine T1–T24`.

### Task 3: Property tests for invariants (≥10,000 sequences)

**Files:**
- Test: `apps/control-plane/test/unit/task-state-machine.property.test.ts`
- Modify: `apps/control-plane/package.json` (devDependency `fast-check@^5.0.1`)

**Interfaces:**
- Consumes: `decide`, `TaskFacts`, `TERMINAL` (Task 2).
- Produces: `test/unit/support/task-model.ts`, exporting `arbFacts(): fc.Arbitrary<TaskFacts>` and `arbCommand(): fc.Arbitrary<{ to: TaskStatus; actor: ActorClass | null; reason?: string }>`. Task 5 reuses them.

The model applies `decide` repeatedly to a simulated task. On `ok`, it updates the status, `statusBeforeBlock`, the cycle counters (T9: `reviewCycles++`; T14: `qaCycles++`) and the transition log. Facts fields other than status are regenerated per step from the arbitraries (the world changes between steps). To make the evidence-gated paths reachable **in the model only**, `arbFacts` generates `EvidenceFacts` (Task 2) as well as `null`. The DB loader keeps returning `null` until M3/M4.

- [ ] **Step 1: Write the properties** (`fc.assert(..., { numRuns: 10_000 })`, sequences of length 1–60):
  1. No self-approval: every log entry into `REVIEW_APPROVED` has `review.reviewer !== review.author`.
  2. SHA consistency: every entry into `MERGED` has `mergedSha === approvalBoundSha === review.headSha === qa.headSha`.
  3. Human gate: every entry into `MERGED` has `merge.approvedByHuman === true`.
  4. Evidence: every entry into `IMPLEMENTATION_COMPLETE` / `QA_PASSED` has `testRunsGreenOnHead` / `qa.allCriteriaVerified`.
  5. Single author: every T5 entry has actor `DEV`.
  6. Terminal states are absorbing: after `DONE`, `REJECTED` or `CANCELLED`, every further `decide` is not ok.
  7. Cycle bound: `reviewCycles` and `qaCycles` never exceed 3 on a path that reaches `IN_PROGRESS`.
  8. With `evidence: null`, no sequence reaches `IMPLEMENTATION_COMPLETE` (IN-13).
- [ ] **Step 2: Run** `pnpm --filter @aether/control-plane test -- property` → PASS. If a property fails, fix `decide` (not the property). The fast-check counterexample is the regression case: add it to the Task 2 table tests.
- [ ] **Step 3: Commit** `test(workflow): property tests for task invariants (10k runs)`.

### Task 4: Projects, requirements, tasks, criteria and dependency DAG services

**Files:**
- Create: `apps/control-plane/src/projects/projects.service.ts`, `projects.module.ts`
- Create: `apps/control-plane/src/tasks/tasks.service.ts`, `tasks.module.ts`, `dag.ts`
- Test: `apps/control-plane/test/integration/tasks.test.ts`

**Interfaces:**
- Consumes: `AuditService.append(tx, …)`, `DB`, `newId`.
- Produces:

```ts
ProjectsService.create(input: { key: string; name: string; description?: string }, actor: Actor): Promise<ProjectRow>
ProjectsService.get(id: string): Promise<ProjectRow>                     // 404 if missing
ProjectsService.registerRepository(projectId, { fullName, defaultBranch, enabled }, actor): Promise<RepositoryRow>
RequirementsService.createDraft(projectId, { title, bodyMd }, actor): Promise<RequirementDocumentRow>  // revision = max+1
TasksService.create(projectId, input: CreateTaskInput, actor: Actor, tx?: Tx): Promise<TaskRow>
  // CreateTaskInput: { kind, title, description?, type?, parentId?, priority?, requiredRole?, repositoryId?, criteria?: {ref,text}[], spec? }
  // key = `${project.key}-${++task_seq}` (UPDATE … RETURNING in the same tx); parent must be same project and kind epic→story→task
TasksService.addDependency(taskId, dependsOnId, actor): Promise<void>     // 409 DEPENDENCY_CYCLE
TasksService.removeDependency(taskId, dependsOnId, actor): Promise<void>
TasksService.get(id): Promise<TaskDetail>   // task + criteria + dependsOn[] + dependents[]
TasksService.list(projectId, filter: { status?, kind?, role?, parentId?, q? }): Promise<TaskRow[]>
TasksService.derivedStatus(epicOrStoryId): Promise<'PLANNED' | 'IN_PROGRESS' | 'DONE'>
  // DONE if all children in {DONE, CANCELLED, REJECTED}; IN_PROGRESS if any child left CREATED/PLANNING/READY; else PLANNED
export function wouldCreateCycle(tx: Tx, taskId: string, dependsOnId: string): Promise<boolean>   // dag.ts, recursive CTE
```

- [ ] **Step 1: Write the failing integration tests:** project key validation (`'ae'` → 400, duplicate → 409); task keys are sequential under 20 concurrent creates (`AE-1..AE-20`, no gaps or duplicates); parent kind rules; cross-project parent/dependency/repository → 400 (Review Focus 3); cycles: self → 409, A→B→C→A → 409 `DEPENDENCY_CYCLE` with no row written (Review Focus 2); derived status of a story; every create writes one `audit.events` row (`project.created`, `task.created`, `task.dependency_added`).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Add error codes `DEPENDENCY_CYCLE` and `GUARD_FAILED` to `ErrorCode`. The cycle check runs inside the insert transaction after `SELECT … FOR UPDATE` on both task rows, so concurrent edges cannot create a cycle together.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(tasks): projects, requirements, task hierarchy, DAG`.

### Task 5: WorkflowService — atomic, guarded transitions

**Files:**
- Create: `apps/control-plane/src/workflow/workflow.service.ts`, `facts-loader.ts`, `workflow.module.ts`
- Test: `apps/control-plane/test/integration/workflow.test.ts`

**Interfaces:**
- Consumes: `decide`, `actorClass` (Task 2); `AuditService.append`; `OutboxService.enqueue`.
- Produces:

```ts
WorkflowService.transition(input: {
  taskId: string; to: TaskStatus; actor: Actor; expectedVersion: number;
  reason?: string; evidence?: Array<{ type: string; id: string }>; runId?: string; approvalId?: string;
}): Promise<{ task: TaskRow; transitionId: string }>
// 404 missing task · 412 VERSION_CONFLICT · 409 INVALID_TRANSITION | ACTOR_NOT_PERMITTED | GUARD_FAILED (detail from Decision)
WorkflowService.history(taskId: string): Promise<TaskTransitionRow[]>
loadFacts(tx: Tx, task: TaskRow, approvalId?: string): Promise<TaskFacts>   // facts-loader.ts; evidence: null; assignedAuthor: null (IN-14)
```

Order inside one `db.transaction`, as in doc 12 §4:
1. `SELECT … FOR UPDATE`
2. version check
3. `loadFacts`
4. `decide`
5. insert `task_transitions` (with `task_version` = the new version)
6. update `tasks` (`status`, `status_before_block`/`blocked_reason` on BLOCKED, cleared on unblock; cycle counters; `version + 1`)
7. `audit.append` with action `task.transitioned` and data `{from, to, transition, reason}`
8. one outbox message per `Effect` (destination `workflow:<effect.type>`)

The relay ignores unknown `workflow:*` destinations until consumers exist: mark them dispatched with a log line. Extend `OutboxRelay.dispatch` for that.

- [ ] **Step 1: Write the failing tests:**
  - happy path CREATED → PLANNING → READY writes 2 transitions, 2 `task.transitioned` audit rows and outbox `workflow:scheduler.notify`;
  - wrong `expectedVersion` → 412;
  - two concurrent transitions with the same version → exactly one 2xx, one 412, one transition row (Review Focus 1);
  - **forced failure mid-transaction**: make the outbox insert throw (spy `OutboxService.enqueue` to reject once) → the task is unchanged, there are 0 new `task_transitions` rows and 0 new `audit.events` rows (M2 acceptance criterion 3);
  - every `task_transitions` row has an `audit.events` row with `subject_id = task_id` in the same transaction (compare `xmin` or rely on the rollback test plus a count equality check over the whole suite);
  - the `evidence` passed by the caller is stored but **not** trusted: IN_PROGRESS → IMPLEMENTATION_COMPLETE with caller evidence → 409 GUARD_FAILED.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** → PASS, plus re-run the full integration suite (no regressions in runs/auth).
- [ ] **Step 5: Commit** `feat(workflow): atomic guarded transitions with audit + outbox`.

### Task 6: Approvals (minimal) and REST API

**Files:**
- Create: `apps/control-plane/src/approvals/approvals.service.ts`, `approvals.controller.ts`, `approvals.module.ts`
- Create: `apps/control-plane/src/projects/projects.controller.ts`, `apps/control-plane/src/tasks/tasks.controller.ts`
- Modify: `apps/control-plane/src/app.module.ts` (register `ProjectsModule`, `TasksModule`, `WorkflowModule`, `ApprovalsModule`)
- Test: `apps/control-plane/test/integration/tasks-api.test.ts`

**Interfaces:**
- Consumes: Tasks 4 and 5 services; `AuthService` TOTP verification for step-up.
- Produces:

```ts
ApprovalsService.request(tx: Tx, input: { projectId; kind; subjectType; subjectId; summary; details; requestedBy: Actor; boundSha?: string }): Promise<ApprovalRow>
ApprovalsService.decide(id: string, decision: 'approve' | 'reject', userId: string, note?: string, totpCode?: string): Promise<ApprovalRow>
  // only pending; kinds requiring step-up: merge, release, deployment, sensitive_operation, resume_escalated → MFA_REQUIRED if user has TOTP and no valid code
ApprovalsService.list(filter: { status?: string; projectId?: string }): Promise<ApprovalRow[]>
```

Routes (verbs as path segments per IN-01, all `@Auth('session')`):
- `GET/POST /api/v1/projects`, `GET /api/v1/projects/:id`
- `POST /api/v1/projects/:id/repositories`
- `GET/POST /api/v1/projects/:id/requirements`
- `GET/POST /api/v1/projects/:id/tasks` (board filters `status, kind, role, parent, q`)
- `GET /api/v1/tasks/:id`, `GET /api/v1/tasks/:id/transitions`
- `POST /api/v1/tasks/:id/transitions` (`{to, reason?, approvalId?}`, `If-Match` required → 428 `PRECONDITION_REQUIRED` if missing)
- `POST/DELETE /api/v1/tasks/:id/dependencies`
- `GET /api/v1/approvals`, `GET /api/v1/approvals/:id`, `POST /api/v1/approvals/:id/approve|reject`

Approval decisions do **not** transition tasks themselves. The caller passes `approvalId` to the transition, and the guard reads the approval from the DB. Automatic reactions (e.g. plan approval → T1) are M2d policies.

- [ ] **Step 1: Write the failing API tests:**
  - the board query filters by status;
  - `If-Match` missing → 428, stale → 412;
  - PO `{to: 'MERGED'}` → 409 `INVALID_TRANSITION` (Review Focus 5);
  - PO cancels a READY task → 200 and `GET /transitions` shows actor `{type:'human'}`;
  - PO unblock of an ESCALATED task without an approved `resume_escalated` approval → 409, and with it → 200;
  - deciding an approval twice → 409;
  - `resume_escalated` with TOTP enabled and no code → 401 `MFA_REQUIRED`;
  - all mutations without CSRF → 403 (one representative route per controller).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Add `PRECONDITION_REQUIRED` (428) and change `VERSION_CONFLICT` responses from workflow to status 412 (`new ProblemException(412, 'VERSION_CONFLICT', …)`).
- [ ] **Step 4: Run** the full suite: `pnpm lint && pnpm typecheck && pnpm test && pnpm --filter @aether/control-plane test:integration` → all green.
- [ ] **Step 5: Record IN-12..IN-14** in `docs/blueprint/IMPLEMENTATION-NOTES.md` and tick M2 acceptance criteria 2 and 3 in `15-milestones.md` only after their tests are green.
- [ ] **Step 6: Commit** `feat(api): projects, tasks, transitions, approvals endpoints (M2a)`.
