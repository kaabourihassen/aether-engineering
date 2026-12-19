# 03 — Control Plane (NestJS) Module Architecture

## 1. Internal layering (every module)

```
controller (HTTP / SSE / webhook)  → validates DTOs, authN/authZ guards
application service (use cases)    → orchestrates one use case inside one DB transaction
domain (entities, policies, guards)→ pure TypeScript, no Nest/DB imports, unit-testable
repository (Drizzle / SQL)         → persistence only
```

Cross-module calls go through exported application services, never through another module's repositories. Side effects that leave the process (queue jobs, GitHub calls triggered by state changes, SSE notifications) are written to the **outbox** in the same transaction and dispatched afterwards.

## 2. Modules

| Module | Responsibility | Owns tables | Depends on |
|---|---|---|---|
| `ConfigModule` | Typed env/secret loading (Zod), fail-fast at boot | — | — |
| `DatabaseModule` | Drizzle connection pool, transaction helper (`withTx`), migrations runner | — | Config |
| `QueueModule` | BullMQ connections, queue registry, DLQ handling | — | Config |
| `OutboxModule` | `outbox_events` writer + relay (poll + `LISTEN/NOTIFY`) → BullMQ / SSE / executor calls | `outbox_events` | Database, Queue |
| `TelemetryModule` | OTel SDK, trace propagation into jobs and HTTP, structured logging (pino) with redaction | — | Config |
| `AuthModule` | PO login, sessions, CSRF, TOTP for sensitive approvals; service identity auth; run capability token issue/verify | `users`, `user_sessions`, `service_identities` | Database |
| `AuditModule` | Append-only, hash-chained audit writer; query API | `audit_events` | Database |
| `PolicyModule` | Action classification (AUTONOMOUS / REQUIRES_APPROVAL / PROHIBITED), tool permission evaluation, repo policies | `repository_policies` (via Repositories) | Agents, Repositories |
| `ProjectsModule` | Projects, project keys (`AE`), settings, budgets | `projects` | Audit |
| `RequirementsModule` | Versioned requirement documents, approval linkage | `requirement_documents` | Projects, Approvals |
| `RepositoriesModule` | Connected repos, enablement, execution profiles, protected-branch snapshot | `repositories`, `repository_policies` | GitHub |
| `GithubModule` | App JWT, installation-token broker (in-memory cache), REST/GraphQL client, webhook ingress + signature verification, PR sync & reconciliation poller | `github_installations`, `webhook_deliveries`, `pull_requests`, `pr_commits` | Config, Outbox |
| `AgentsModule` | Agent registry, versioned definitions + prompts loaded from `agents/`, enable/disable, per-project overrides | `agents`, `agent_versions`, `prompt_versions` | Audit |
| `TasksModule` | Epics/stories/tasks hierarchy, acceptance criteria, dependencies (DAG validation) | `tasks`, `task_dependencies`, `acceptance_criteria` | Projects |
| `WorkflowModule` | **The deterministic orchestrator.** Task state machine, transition guards, evidence checks, workflow policies that decide which agent runs next | `task_transitions` | Tasks, Runs, Reviews, Quality, Approvals, Audit, Outbox |
| `SchedulerModule` | Assignment (role → agent), dependency-ready detection, concurrency limits (global / project / repo / agent), budget checks, enqueueing runs | `assignments` | Workflow, Agents, Runs |
| `RunsModule` | Agent run lifecycle: create, claim, lease, heartbeat directives, events ingest, completion, failure, retry, reaper for expired leases | `agent_runs`, `run_events`, `llm_calls`, `tool_calls` | Auth, Outbox |
| `ToolGatewayModule` | Executes **privileged tools** requested by runs (push, PR ops, task ops, memory writes) after capability + policy checks; idempotency | `tool_calls` (shared with Runs), `idempotency_keys` | Policy, GitHub, Executor client, Tasks, Memory |
| `WorkspacesModule` | Executor client; workspace records; provisioning/teardown orchestration | `workspaces` | Executor (HTTP), Outbox |
| `ReviewsModule` | Code reviews and findings bound to PR head SHA | `reviews`, `review_findings` | PRs |
| `QualityModule` | Test runs (from executor evidence), QA reports, bug reports, security scans and findings | `test_runs`, `qa_reports`, `bug_reports`, `security_findings` | Workspaces |
| `ApprovalsModule` | Approval requests, decisions, expiry, SHA binding, notification | `approvals` | Auth (TOTP), Audit, Workflow |
| `ReleasesModule` | Release candidates, notes, readiness, deployment plans | `releases`, `release_items` | PRs, Approvals |
| `MemoryModule` | Scoped memory documents, chunk storage, pgvector search with scope enforcement, index jobs | `memory_documents`, `memory_chunks` | Queue |
| `ArtifactsModule` | Artifact metadata; files stored on local disk volume (content-addressed) | `artifacts` | — |
| `MetricsModule` | Cost ledger aggregation, success/rejection rates, read models for dashboards | materialised views | Runs, Workflow |
| `RealtimeModule` | SSE streams (org feed, task feed, run live log), fed by outbox and run events | — | Outbox |
| `HealthModule` | Liveness/readiness, dependency checks, worker registry (heartbeats from runtime and executor) | `worker_heartbeats` | Database, Queue |

## 3. The Workflow engine

The state machine is declared as **data plus guard functions** in code, which keeps it reviewable and testable:

```ts
// modules/workflow/domain/task-state-machine.ts (illustrative)
export const transitions: TransitionDef[] = [
  {
    from: 'IN_PROGRESS', to: 'IMPLEMENTATION_COMPLETE',
    actors: ['agent:developer'],                         // role class, resolved from the assignment
    guards: [assigneeIsActor, branchHasCommitsAheadOfBase, latestTestRunOnHeadSha],
    evidence: ['commit_sha', 'test_run_id', 'implementation_report_id'],
    effects: [enqueue('github.pr.ensure')],
  },
  // … full table in 12-task-state-machine.md
];
```

`WorkflowService.transition(taskId, to, actor, evidence, expectedVersion)` does the following:

1. `SELECT … FOR UPDATE` on the task and checks `version = expectedVersion`.
2. Finds the transition definition. If none exists, returns `409 INVALID_TRANSITION`.
3. Checks that the actor is permitted, using the actor's role and the assignment.
4. Runs guards. Guards load evidence from the DB, never from the caller's payload alone.
5. Writes `task_transitions`, updates `tasks.status`/`version`, appends `audit_events`, and writes `outbox_events` for the effects, all in one transaction.

**Workflow policies** (`modules/workflow/policies/*.ts`) react to domain events and decide the next step deterministically, for example: `on PR_OPEN → create review run for code-reviewer`, and `on PR_OPEN && touchesSensitivePaths → also create security-engineer run`. LLMs never choose the next state. They only return structured outcomes, which policies map to transitions.

## 4. Queue topology (BullMQ)

| Queue | Producer | Consumer | Attempts / backoff | Notes |
|---|---|---|---|---|
| `agent-runs` | Outbox relay | agent-runtime (Python) | 3, exponential 30s → 4m. Infra failures only; logical failures are run-level | Payload: `{runId, traceparent, idempotencyKey}` |
| `memory-index` | Outbox relay | agent-runtime indexer | 5, exponential | Chunk + embed documents |
| `github-events` | Webhook controller, reconciler | control-plane | 8, exponential | Processes stored webhook deliveries |
| `workspace-ops` | Outbox relay | control-plane (calls executor) | 5, exponential | Provision / teardown / cleanup |
| `maintenance` | Repeatable jobs | control-plane | — | Lease reaper (30s), PR reconciler (60s), workspace GC (1h), approval expiry (5m) |
| `dead-letter` | Any final failure | control-plane | — | Recorded in `dead_letters`; raises escalation; visible in dashboard |

## 5. Run leases and escalation

- `claim` sets `lease_expires_at = now + 60s`. Each heartbeat extends it and returns a directive.
- The **reaper** finds runs with an expired lease in `RUNNING`. It marks them `LOST`, and if `attempt < max_attempts` creates a new attempt that resumes from the LangGraph checkpoint. Otherwise it marks the run `FAILED`.
- **Escalation rule:** 3 failed attempts for the same task step, or 3 review cycles, or 2 QA failures for the same root cause, moves the task to `BLOCKED (reason=ESCALATED)` and creates a notification for the Project Manager agent and an approval-centre item for the Product Owner. Automatic retries stop.

## 6. Policy classification (examples)

| Action | Class |
|---|---|
| Read repo, run tests in sandbox, commit to own task branch, push own task branch, open/update PR, post review comments | AUTONOMOUS |
| Create epics/stories from approved requirements | AUTONOMOUS (scope fixed by approved plan) |
| Scope change (new story outside approved plan) | REQUIRES_APPROVAL |
| New ADR / architecture change, new runtime dependency with copyleft licence, DB migration that drops data, change in `.github/`, CI or deploy config | REQUIRES_APPROVAL |
| Merge to protected branch, production deployment, repo settings change | REQUIRES_APPROVAL (human performs or authorises) |
| Push to protected branch, force-push, deleting branches not owned by the task, approving own PR, modifying audit log, reading secrets | PROHIBITED (no tool exists, or the gateway rejects it) |
