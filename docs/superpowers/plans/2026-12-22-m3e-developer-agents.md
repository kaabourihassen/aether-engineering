# M3e Developer Agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Developer agents (backend, frontend, AI, DevOps) implement a task end to end against its READY workspace: edit, run commands, commit, and produce a passing signed suite. The control plane starts their runs, gates dispatch on the sandbox, and moves the task ASSIGNED → IN_PROGRESS → IMPLEMENTATION_COMPLETE only on executor evidence.

**Architecture:**
- **Control plane:**
  - A `development` module starts one `implementation` run per task when the task is ASSIGNED (or back IN_PROGRESS) and its workspace is READY.
  - It applies T4 when that run is claimed.
  - When the run completes, it refreshes the workspace head from the executor and applies T5 against database evidence (`test_runs` on that head). Otherwise it blocks the task.
  - The claim refuses sandbox runs while the executor reports Docker down, and requeues them.
- **Runtime:**
  - A LangGraph `StateGraph` (gather → act ⇄ tools → verify → finalize | escalate) drives a tool-calling `ModelClient`.
  - The model's tools are the executor's workspace routes, called with the run's capability token.
  - The final `ImplementationReport` has its facts (head, branch, test runs) replaced by verified values.

**Tech Stack:**
- NestJS + Drizzle (control plane);
- Python 3.12, LangGraph, httpx, the Anthropic SDK (runtime);
- FastAPI (executor);
- a NestJS + TypeScript fixture repository;
- compose for the live check.

**Spec:**
- `docs/blueprint/04-agent-runtime-python.md` §3 (core abstractions), §4 (standard graph), §6 (context budget), §8 (failure classes), §9 (executor surface);
- `05-agent-specifications.md` §5.3–5.6;
- `11-execution-environment.md` §9 (dispatch gating, M3d IN-58);
- `12-task-state-machine.md` T4, T5, T21, T22;
- `14-testing-strategy.md` §3 (eval datasets);
- `15-milestones.md` M3 AC 7: "On a fixture NestJS repo, the Backend Developer agent implements a small task end-to-end locally with a passing suite (eval dataset item)."

## Global Constraints

- The stack choices are fixed (LangGraph runtime, NestJS control plane, executor-only Docker access). Never mount the Docker socket into the runtime.
- The runtime never holds Docker, git or host credentials. It reaches the workspace only through executor routes, carrying the run's capability token (`Authorization: Bearer <lease.token>`).
- No push and no PR in M3 ("against **local** branches (no push yet)"). The tools `git.push`, `github.pr.*`, `handoff.create`, `escalate.raise` and `task.get` are not offered to the model in M3e.
- Never fabricate evidence: test claims come only from executor-signed records. The report's `headSha`, `branch`, `taskId` and `testsExecuted` are set by the runtime from executor results, never taken from the model.
- T5 needs, on the **current** head as reported by the executor:
  - at least 1 commit ahead of base;
  - a clean worktree;
  - for **every** suite of the repository's execution profile, a `test_runs` row with `exit_code = 0`, `timed_out = false`, `dirty = false`, `scripts_changed = false`, `fresh_install = true` (IN-62).
- Anthropic tool names match `^[a-zA-Z0-9_-]{1,64}$` (no dots): capability `ws.read` is offered as tools such as `ws_read_file`.
- Opus-tier models return 400 on forced `tool_choice` `any`/`tool`: use `auto` (the default; send nothing).
- Pass the assistant's `content` blocks back unchanged (thinking blocks included), and never edit earlier messages: no history editing (preserved thinking).
- Per tool result, at most 16 000 characters reach the model (the tail is cut, with a marker saying so). The full result is in the `tool_call` run event.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never commit on main.

## Review Focus

1. **Two activations for one task.** The ASSIGNED transition and the workspace becoming READY race (or one hook fires twice). Exactly one unfinished `implementation` run must exist. `test_activation_is_single_under_both_triggers` (Task 2).
2. **A model that claims tests it never ran, or a forged head.** The report says `headSha` X and `testsExecuted` [random id]. The stored output carries the executor's head and only verified passing records, and T5 is judged on database evidence alone. `test_report_facts_are_replaced_by_verified_values` (Task 6), `test_t5_refused_without_green_fresh_run_on_head` (Task 1).
3. **Huge or binary tool output** (a 5 MB `files:read`, an `npm test` log flood). The model sees at most 16 000 characters with a truncation marker, and the run continues. `test_tool_result_is_capped` (Task 5).
4. **The executor busy or flapping mid-run** (429 with `Retry-After`, a 502, or a connection reset during `git:commit`):
   - 429 waits and retries within a 300 s total;
   - 502 and connection errors end the run `TRANSIENT_INFRA` (`EXECUTOR_UNAVAILABLE`), so the control plane requeues it;
   - a 409 "nothing to commit" after a retried commit reaches the model as a tool error, never a crash.

   `test_sandbox_busy_waits_then_requeues`, `test_executor_down_is_transient` (Task 5).
5. **Executor heartbeat stale or Docker down at claim.** A run holding `ws.exec` or `qa.run_suite` is refused with `SANDBOX_UNAVAILABLE`, stays QUEUED, and is re-dispatched later. Runs without sandbox tools (PM/TL) are never gated. `test_claim_gated_on_docker` (Task 3).

---

### Task 1: Executor head state and T5 evidence

**Files:**
- Modify: `services/executor/src/aether_executor/api.py` (admin route), `services/executor/tests/test_api.py`
- Create: `apps/control-plane/migrations/0011_workspace_head.sql`
- Modify: `apps/control-plane/src/database/schema.ts`, `apps/control-plane/src/workspaces/executor.client.ts`, `apps/control-plane/src/workspaces/workspaces.service.ts`, `apps/control-plane/src/workflow/facts-loader.ts`, `apps/control-plane/src/workflow/task-state-machine.ts`, `docs/blueprint/12-task-state-machine.md` (T5 guard note)
- Test: `apps/control-plane/test/unit/task-state-machine.test.ts`, `apps/control-plane/test/integration/development.test.ts` (new)

**Interfaces:**
- Produces:
  - `GET /v1/admin/workspaces/{id}/git` (executor service token) returns a `GitStatusResult` with `files: []`. Returns 404 when the worktree is not ready.
  - `ExecutorClient.gitState(workspaceId): Promise<GitStatusResult>`.
  - `WorkspacesService.refreshHead(taskId): Promise<{ headSha: string; ahead: number; dirty: boolean } | null>`. It calls the executor outside any transaction and stores `head_sha`, `commits_ahead` and `head_dirty` on the workspace row.
  - `EvidenceFacts` gains `commitsAhead: number` and `worktreeDirty: boolean`.
  - `loadFacts` fills `evidence` from the task's workspace in READY/IN_USE, and leaves it null otherwise.
  - T5 guards become `[hasEvidence, aheadOfBase, cleanWorktree, testsGreen]`, with the same set as the `IMPLEMENTATION_COMPLETE` entry guards.

- [ ] **Step 1: Write the failing executor test** `test_admin_git_state_reports_head_ahead_dirty`.
  - After one commit on a provisioned workspace, GET returns `ahead == 1`, `dirty is False`, `headSha` equal to the worktree HEAD, and `files == []`.
  - With the runtime token it returns 401; for an unknown workspace it returns 404.
- [ ] **Step 2: Run it.** `uv run pytest -q services/executor/tests/test_api.py -k admin_git_state` → FAIL (404 route).
- [ ] **Step 3: Implement the route** on the existing `adm` router, reusing `WorkspaceGit.status` and returning `files=[]`.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Write the failing unit tests** in `task-state-machine.test.ts`:
  - `test_t5_refused_without_green_fresh_run_on_head` gives refusals in each of these cases:
    - `evidence: null`: "no evidence";
    - `commitsAhead: 0`: "branch has no commit ahead of base";
    - `worktreeDirty: true`: "worktree has uncommitted changes";
    - `testRunsGreenOnHead: false`: "no green test run on the current head SHA".
  - `T5 allowed with all four` (actor DEV, the assigned author).
- [ ] **Step 6: Write the failing integration test** in `development.test.ts`, called `evidence facts from the workspace and test_runs`.
  - Seed a READY workspace with `head_sha` H, `commits_ahead` 1 and `head_dirty` false.
  - The profile's suites are `unit` and `lint`.
  - `loadFacts(...).evidence.testRunsGreenOnHead` is false with only a `unit` row on H.
  - It is still false when the `lint` row has `fresh_install = false`.
  - It is true once both rows are green and fresh on H.
  - It is false again after `head_sha` moves to H2.
- [ ] **Step 7: Run them.**
  - From `apps/control-plane`: `pnpm exec vitest run test/unit/task-state-machine.test.ts`, and `pnpm exec vitest run --project integration test/integration/development.test.ts`.
  - Expected: FAIL.
- [ ] **Step 8: Implement.**
  - Migration `ALTER TABLE workspaces ADD COLUMN commits_ahead integer NOT NULL DEFAULT 0, ADD COLUMN head_dirty boolean NOT NULL DEFAULT false;`, plus the schema.ts fields `commitsAhead` and `headDirty`.
  - The facts loader query joins `workspaces` (by task) and `repositories.execution_profile` (the suite names).
  - The green check is in SQL over `test_runs` where `workspace_id`, `head_sha = workspace.head_sha` and the five flags all match.
  - `testRunsGreenOnHead` requires a profile with at least one suite.
  - The other `EvidenceFacts` fields are `prExistsOnHead: false`, with `review`, `secVerdict`, `qa` and `merge` null.
- [ ] **Step 9: Run all three again.** Expected: PASS. Then run `pnpm exec vitest run test/unit` → all pass. The T4 guard `hasEvidence` now needs a READY workspace; update any test that assumed null evidence.
- [ ] **Step 10: Commit.**

```bash
git add services/executor apps/control-plane docs/blueprint/12-task-state-machine.md
git commit -m "feat: T5 evidence from the executor's head and fresh signed test runs"
```

### Task 2: Developer activation, T4 on claim, completion → T5 or BLOCKED

**Files:**
- Create: `apps/control-plane/src/development/development.module.ts`, `apps/control-plane/src/development/development.policy.ts`
- Modify: `apps/control-plane/src/app.module.ts`, `apps/control-plane/src/runs/runs.service.ts` (claim hook), `apps/control-plane/src/workflow/policy-hooks.ts` (`onRunClaimed`), `apps/control-plane/src/workspaces/workspaces.service.ts` (READY → `hooks.workspaceReady`)
- Test: `apps/control-plane/test/integration/development.test.ts`

**Interfaces:**
- Consumes (Task 1): `WorkspacesService.refreshHead(taskId)`, and `loadFacts` evidence.
- Produces:
  - `DevelopmentPolicy.activate(tx, taskId): Promise<AgentRunRow | null>`. It runs under `SELECT … FOR UPDATE` on the task. It starts a run only when:
    - the task status is ASSIGNED or IN_PROGRESS;
    - the workspace is READY;
    - the active `author` assignment is a developer agent;
    - no `implementation` run of the task is in `UNFINISHED_RUN`.
  - The run is `runs.createForWorkflow(tx, { agentKey: author, purpose: 'implementation', projectId, taskId, idempotencyKey: \`implementation:${taskId}:${n + 1}\`, input })`.
  - Its `input` has this shape, with no other keys:

```json
{
  "context": {
    "task": { "key": "HN-1", "title": "…" },
    "repository": { "full_name": "aether/hello-node" },
    "workspace": { "branch": "aether/hn-1-…" }
  },
  "taskId": "…",
  "title": "…",
  "description": "…",
  "criteria": [{ "id": "<uuid>", "ref": "AC-1", "text": "…" }],
  "spec": {},
  "workspace": { "id": "…", "branch": "…", "baseRef": "main" },
  "deliveryMode": "local"
}
```

  - Hooks:
    - `onRunClaimed(tx, run)`: for an `implementation` run whose task is ASSIGNED, apply T4 with actor SYS.
    - `onRunCompleting` (`implementation`, SUCCEEDED):
      - the output must pass `assertContract('ImplementationReport')`, or the run fails with `OUTPUT_SCHEMA_VIOLATION`;
      - then `refreshHead`, then apply T5 with actor `{ type: 'agent', agentKey: run.agentKey, runId }`;
      - if T5 is refused, return `{ error: { class: 'AGENT_BLOCKED', code: 'IMPLEMENTATION_INCOMPLETE', message: <guard detail> } }`.
    - `onRunCompleted` (`implementation`, any final status but SUCCEEDED): apply T21 → BLOCKED with reason `implementation run <status>: <error code>`.
    - `onTaskTransitioned` (to ASSIGNED or IN_PROGRESS) and `workspaceReady(tx, taskId)` both call `activate`.

- [ ] **Step 1: Write the failing integration tests** in `development.test.ts`. They use the existing harness, a fake executor client and the runtime simulator.
  - `test_activation_is_single_under_both_triggers`: transition to ASSIGNED and fire `workspaceReady` concurrently. Exactly one `implementation` run exists, with `input.deliveryMode === 'local'` and the criteria ids.
  - `claim applies T4`: claiming the run moves the task to IN_PROGRESS, with a `task.transitioned` audit row for T4.
  - `completion with green evidence → IMPLEMENTATION_COMPLETE`: the fake executor reports ahead 1, clean, on head H, and both suites are green on H.
  - `completion without evidence → run FAILED IMPLEMENTATION_INCOMPLETE, task BLOCKED`.
  - `needs_human run → task BLOCKED with the error code in the reason`.
  - `PO unblock (T22 → IN_PROGRESS) starts implementation run #2`.
  - `a disabled developer agent → no run, workflow.activation_skipped audit`.
- [ ] **Step 2: Run them.** `pnpm exec vitest run --project integration test/integration/development.test.ts` → FAIL.
- [ ] **Step 3: Implement the module.**
  - `refreshHead` makes a network call, so the completing hook calls it **before** taking the task lock (`await this.workspaces.refreshHead(run.taskId)`). The guard then reads the stored row inside the transaction.
  - A null result (executor unreachable) fails the run `TRANSIENT_INFRA`/`EXECUTOR_UNAVAILABLE`, so the existing requeue logic retries the whole run.
- [ ] **Step 4: Run them.** Expected: PASS. Then run the full integration suite → all pass.
- [ ] **Step 5: Commit.** `feat(control-plane): developer runs start on ASSIGNED + READY workspace; T4 on claim, T5 on evidence`.

### Task 3: Sandbox dispatch gate (IN-58 carried from M3d)

**Files:**
- Modify: `apps/control-plane/src/runs/runs.service.ts`, `apps/control-plane/src/health/health.module.ts` (`WorkersService.executorState()`), `apps/control-plane/src/config/config.ts` (`SANDBOX_GATE_RETRY_MS`, default 15000)
- Test: `apps/control-plane/test/integration/runs.test.ts` or `development.test.ts`

**Interfaces:**
- Produces:
  - `WorkersService.executorState(): Promise<'up' | 'down'>`. It returns `'up'` only when some `executor` heartbeat is younger than `WORKER_STALE_MS` and its `meta.docker === 'up'`.
  - In `claim`, a QUEUED run whose `allowedTools` include `ws.exec` or `qa.run_suite` and whose executor state is `'down'`:
    - stays QUEUED;
    - is re-enqueued (`enqueueRun(tx, id, \`${id}:gate:${Date.now()}\`, now + SANDBOX_GATE_RETRY_MS)`);
    - gets `409 RUN_NOT_CLAIMABLE` with `reason: 'SANDBOX_UNAVAILABLE'`, thrown after commit;
    - has an audit row `run.deferred` written at most once per run (the first time only).

- [ ] **Step 1: Write the failing test** `test_claim_gated_on_docker`. These cases each give the result shown:
  - executor heartbeat `meta.docker: 'down'`: the claim answers 409 `SANDBOX_UNAVAILABLE`, the run is QUEUED, and a new outbox `run.dispatch` row has `available_at` at least 15 s ahead;
  - heartbeat `'up'`: the claim succeeds;
  - heartbeat 2 min old: 409;
  - a tech-lead run (no sandbox tools): claimable with no heartbeat at all.
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Implement.** The runtime already drops a job on `RUN_NOT_CLAIMABLE`, so no runtime change is needed.
- [ ] **Step 4: Run it.** Expected: PASS. Then run the full integration suite → PASS.
- [ ] **Step 5: Commit.** `feat(control-plane): sandbox runs wait QUEUED while the executor reports Docker down`.

### Task 4: Tool-calling model client (+ scripted fake)

**Files:**
- Modify: `services/agent-runtime/src/aether_runtime/llm/client.py`, `services/agent-runtime/src/aether_runtime/llm/anthropic_adapter.py`, `services/agent-runtime/src/aether_runtime/llm/__init__.py`, `services/agent-runtime/src/aether_runtime/settings.py` (`LLM_FAKE_SCRIPT: str | None`), `services/agent-runtime/src/aether_runtime/main.py`
- Create: `services/agent-runtime/src/aether_runtime/llm/scripted.py`
- Test: `services/agent-runtime/tests/test_llm.py`, `services/agent-runtime/tests/test_scripted_model.py`

**Interfaces:**
- Produces:
  - `ToolSpec(BaseModel)`: `name: str`, `description: str`, `input_schema: dict`.
  - `ToolCall(BaseModel)`: `id: str`, `name: str`, `input: dict`.
  - `ModelResponse` gains `content: list[dict[str, Any]] = []` (the assistant blocks exactly as returned, for appending) and `tool_calls: list[ToolCall] = []`.
  - `ModelClient.complete(..., tools: list[ToolSpec] | None = None)`. Existing callers pass nothing.
  - `ScriptedModelClient(steps: list[dict])`. Each step is either `{"tool_calls": [{"name", "input"}]}` or `{"final": {...}}`. The `final` step's JSON text answers a call that has `output_schema`, and any other call too. Every call yields `input_tokens=0` and `latency_ms=0`. Its `model` is the requested model.
  - `ScriptedModelClient.load(path)`.
  - When `LLM_FAKE_SCRIPT` is set, `main.py` uses the scripted client instead of Anthropic and logs a WARNING at startup ("scripted LLM: test use only").

- [ ] **Step 1: Write failing tests** with a stubbed `anthropic.AsyncAnthropic`, using the existing pattern in `test_llm.py`:
  - `test_tools_sent_with_names_and_schemas`;
  - `test_tool_use_blocks_become_tool_calls_and_content_is_kept`: the response holds thinking + text + `tool_use`; `content` equals the three dumped blocks, and `tool_calls == [ToolCall(id, name, input)]`;
  - `test_tool_choice_never_sent`;
  - `test_last_message_gets_cache_breakpoint`;
  - `test_scripted_client_replays_steps_and_errors_when_exhausted`, which raises `LlmFatal("scripted LLM ran out of steps")`.
- [ ] **Step 2: Run them.** `uv run pytest -q services/agent-runtime/tests/test_llm.py services/agent-runtime/tests/test_scripted_model.py` → FAIL.
- [ ] **Step 3: Implement.**
  - The adapter maps `tools` to `[{name, description, input_schema}]`.
  - `content = [b.model_dump(exclude_none=True) for b in resp.content]`, and `tool_calls` are taken from blocks of type `tool_use`.
  - `cache_control: {"type": "ephemeral"}` goes on the last content block of the last message. Copy the message: do not mutate the caller's list.
- [ ] **Step 4: Run them.** Expected: PASS. Also run the existing `test_llm_agent.py` → PASS.
- [ ] **Step 5: Commit.** `feat(runtime): tool-calling ModelClient and a scripted model for tests`.

### Task 5: Executor client and workspace tools

**Files:**
- Create: `services/agent-runtime/src/aether_runtime/clients/executor.py`, `services/agent-runtime/src/aether_runtime/tools/__init__.py`, `services/agent-runtime/src/aether_runtime/tools/workspace.py`
- Modify: `services/agent-runtime/src/aether_runtime/settings.py` (`EXECUTOR_URL`, default `http://executor:8000`), `infra/compose/docker-compose.yml` (agent-runtime `EXECUTOR_URL`)
- Test: `services/agent-runtime/tests/test_workspace_tools.py`

**Interfaces:**
- Consumes (Task 4): `ToolSpec`, `ToolCall`.
- Produces:
  - `ExecutorClient(http: httpx.AsyncClient, token: Callable[[], str])` with `call(workspace_id, route, body) -> dict`. Its errors:
    - `ExecutorProblem(status, code, detail, body)` for 4xx;
    - `ExecutorUnavailable` for 5xx, connection or timeout errors, and for 429 still busy after a cumulative 300 s of `Retry-After` waits;
    - 409 `RUN_NOT_ACTIVE` raises `LeaseLost`;
    - 401 retries once with a re-read token, then raises `ExecutorProblem`.
  - `WorkspaceTools(client, workspace_id, allowed_tools)` with:
    - `specs() -> list[ToolSpec]`: only tools whose capability is in `allowed_tools`;
    - `run(call: ToolCall) -> ToolOutcome(content: str, is_error: bool, raw: dict)`.
  - The tools, each with its capability, executor route and schema:

| Tool | Capability | Route | Schema |
|---|---|---|---|
| `ws_read_file` | `ws.read` | `files:read` | `FilesReadRequest` |
| `ws_list_files` | `ws.read` | `files:list` | `FilesListRequest` |
| `ws_search` | `ws.read` | `files:search` | `FilesSearchRequest` |
| `ws_write_file` | `ws.write` | `files:write` | `FilesWriteRequest` |
| `ws_apply_patch` | `ws.write` | `files:patch` | `FilesPatchRequest` |
| `ws_exec` | `ws.exec` | `exec` | `ExecRequest` |
| `ws_git_status` | `ws.git_status` | `git:status` | `{}` |
| `ws_git_diff` | `ws.git_diff` | `git:diff` | `GitDiffRequest` |
| `ws_git_commit` | `ws.git_commit` | `git:commit` | `GitCommitRequest` |
| `qa_run_suite` | `qa.run_suite` | `qa:run-suite` | `RunSuiteRequest` |

  - The schemas are inlined from the contracts bundle; add `aether_contracts.schemas.request_schema(name)` next to `output_schema`.
  - `ToolOutcome.content` is the JSON text, capped at 16 000 characters: `…[truncated N characters; full result in run events]`.
  - A 4xx `ExecutorProblem` becomes `is_error=True` with `{"code", "detail"}`.
  - An unknown tool name becomes `is_error=True`, "unknown tool".
  - `WorkspaceTools.denials` counts POLICY_DENIED results.

- [ ] **Step 1: Write failing tests**, using an `httpx.MockTransport` executor:
  - `test_specs_filtered_by_capabilities_and_named_for_anthropic`:
    - with `allowed_tools=['ws.read', 'qa.run_suite']`, exactly `ws_read_file`, `ws_list_files`, `ws_search` and `qa_run_suite` are offered;
    - every name matches `^[a-zA-Z0-9_-]{1,64}$`;
    - the schemas have no `$ref`.
  - `test_calls_carry_the_current_token`: the token getter changes between calls, and each request carries the current value.
  - `test_tool_result_is_capped`: a 5 MB `content` gives `len(outcome.content) <= 16_100` and includes `truncated`.
  - `test_policy_denied_is_a_tool_error_and_counted`.
  - `test_sandbox_busy_waits_then_requeues`: answer 429 `Retry-After: 1` twice then 200, and the call succeeds after about 2 s of patched sleeps. Always 429 raises `ExecutorUnavailable` once the cumulative wait exceeds 300 s, with sleep patched.
  - `test_executor_down_is_transient`: 502 and `ConnectError` raise `ExecutorUnavailable`.
  - `test_run_not_active_is_lease_lost`.
- [ ] **Step 2: Run them.** `uv run pytest -q services/agent-runtime/tests/test_workspace_tools.py` → FAIL.
- [ ] **Step 3: Implement.** `RunExecutor._execute` maps `ExecutorUnavailable` to `_report_infra_failure(…, "EXECUTOR_UNAVAILABLE", …)`, next to `LlmUnavailable`.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(runtime): executor client and capability-filtered workspace tools`.

### Task 6: DeveloperAgent (LangGraph graph) for the four developer roles

**Files:**
- Modify: `services/agent-runtime/pyproject.toml` (`langgraph>=1.0`), `uv.lock`, `services/agent-runtime/src/aether_runtime/agents/registry.py`, `services/agent-runtime/src/aether_runtime/worker/run_executor.py` (executor client wiring)
- Create: `services/agent-runtime/src/aether_runtime/agents/developer.py`, `services/agent-runtime/src/aether_runtime/graphs/__init__.py`, `services/agent-runtime/src/aether_runtime/graphs/tool_loop.py`
- Test: `services/agent-runtime/tests/test_developer_agent.py`

**Interfaces:**
- Consumes: Task 4 `ModelClient(tools=…)` and `ScriptedModelClient`; Task 5 `WorkspaceTools` and `ExecutorClient`.
- Produces:
  - `build_tool_loop(...)` returns a compiled LangGraph `StateGraph` over `LoopState(TypedDict)`, with the fields `messages`, `verify_attempts`, `suite_records` and `final`. Its nodes:
    - `gather`: the user message is the run input minus `context`, plus the memory block when allowed;
    - `act`: one model call with tools. A response with tool calls goes to `tools`, a response without them goes to `verify`;
    - `tools`: runs each call in order and appends one `user` message whose content is the `tool_result` blocks. The `qa_run_suite` results that come back 200 are kept in `suite_records`. Then back to `act`;
    - `verify`, `finalize`, `escalate`: described below.
  - `verify` calls `ws_git_status` itself, not through the model. It needs:
    - `ahead >= 1`;
    - `dirty == False`;
    - a `suite_records` entry with `headSha == status.headSha`, `exitCode == 0`, `freshInstall`, `not dirty` and `not scriptsChanged`.

    On failure it appends a user message that names what is missing, and goes back to `act`; at most 2 times, then `escalate`.
  - `finalize`: one call with `output_schema = ImplementationReport`, through the existing `structured_complete`, passing the history and the same `tools` (the API requires tools when the history has `tool_use`). The runtime then overwrites `taskId`, `branch`, `headSha` and `testsExecuted` (`[{testRunId: r.id, suite: r.suite}]` from the verified records).
  - `escalate`: raises `AgentError("needs_human", "AGENT_BLOCKED", "VERIFY_FAILED", <what is missing>)`.
  - `ws_*` tool calls end in `escalate` with code `POLICY_DENIALS` once there are 3 denials.
  - Every model call goes through `ctx.next_step()`, `_Guarded` (directives, wall clock) and `ctx.record_llm_call`. Every tool call emits a `tool_call` event with `{tool, input, isError, result (full, redacted by the existing sink)}` and increments `ctx.usage.tool_calls`.
  - `DeveloperAgent(agent, constitution, model, executor_http)` with `run(ctx)`. The registry builds a `DeveloperAgent` for every definition with `role_class: developer` (backend, frontend, AI, DevOps). A run with no `workspace.id` in its input fails `FATAL`/`NO_WORKSPACE`.
  - No persistent checkpointer: a retried attempt restarts the graph, and the worktree keeps the work.

- [ ] **Step 1: Write failing tests**, using a scripted model and a MockTransport executor that keeps state: files, head, ahead, dirty, and suite records.
  - `test_backend_developer_happy_path`: script `ws_list_files` → `ws_write_file` → `ws_git_commit` → `qa_run_suite` → (no tools) → final. The output validates against `ImplementationReport`, `headSha` equals the executor head, `testsExecuted == [{testRunId: <record id>, suite: "unit"}]`, and `ctx.usage.tool_calls == 4`.
  - `test_report_facts_are_replaced_by_verified_values`: the final report says `headSha` `"f" * 40` and `testsExecuted` `[{"testRunId": "<random uuid>", "suite": "unit"}]`. The returned values are the executor head and the real record.
  - `test_verify_sends_the_model_back_then_escalates`: the model stops without running the suite three times, and the run raises `AgentError` `needs_human`/`VERIFY_FAILED` after 2 verify retries.
  - `test_suite_on_old_head_does_not_verify`: commit, suite, commit again, stop. Verify fails ("no passing fresh suite on head …").
  - `test_three_policy_denials_escalate`.
  - `test_registry_builds_developer_agent_for_all_four_roles`: the four definitions give `DeveloperAgent`, and `tech-lead` still gives `LlmAgent`.
  - `test_cancel_directive_stops_between_tool_calls`: a `RunCancelled` raised by `ctx.check()` before the second tool call.
- [ ] **Step 2: Run them.** `uv run pytest -q services/agent-runtime/tests/test_developer_agent.py` → FAIL.
- [ ] **Step 3: Implement.** Add `langgraph` and run `uv lock`. The graph uses `StateGraph`, `add_conditional_edges` and `compile()`; it is invoked with `ainvoke(state, {"recursion_limit": max_steps * 3})`. Step limits are still enforced by `ctx.next_step()`.
- [ ] **Step 4: Run them.** Expected: PASS. Then run the full runtime suite: `uv run pytest -q services/agent-runtime`, ruff and mypy.
- [ ] **Step 5: Commit.** `feat(runtime): LangGraph developer agent — tool loop, platform verify, verified report`.

### Task 7: Fixture NestJS repository and the eval item

**Files:**
- Create: `infra/sandbox/fixtures/nest-greeting/`, holding:
  - `package.json` with `scripts.test = "tsc -p tsconfig.json && node --test dist/test"`;
  - `package-lock.json`, generated with `npm install` on the host;
  - `tsconfig.json`;
  - `src/app.module.ts`;
  - `src/greeting.controller.ts` and `src/greeting.service.ts`, exposing `GET /greeting/:name` → `Hello, <name>!`;
  - `test/greeting.test.ts`, using `@nestjs/testing` and calling the controller;
  - `.gitignore` with `node_modules/` and `dist/`.

  The dependencies are pinned exactly: `@nestjs/common`, `@nestjs/core`, `@nestjs/testing`, `reflect-metadata`, `rxjs`, `typescript` and `@types/node`.
- Create: `agents/evals/backend-developer/nest-farewell/` with:
  - `item.yaml`: fixture, task title, objective, criteria, metrics;
  - `grader/farewell.grader.test.ts`: hidden; checks `GET /farewell/:name` → `Goodbye, <name>!` and a 400 for an empty name;
  - `solution.json`: the scripted-model steps that solve it, for the plumbing run;
  - `README.md`.
- Create: `scripts/eval-developer.mjs`
- Test: `scripts/eval-developer.mjs --check` (structure); the live run in Task 8

**Interfaces:**
- Produces: `node scripts/eval-developer.mjs --item agents/evals/backend-developer/nest-farewell --project <compose project>`, which:
  1. seeds the fixture;
  2. creates the project, repository (profile `{sandboxImage: node, install: {argv: [npm, ci]}, suites: {unit: {argv: [npm, test]}}}`) and task through the API, using `E2E_EMAIL`/`E2E_PASSWORD`;
  3. moves CREATED → PLANNING by SQL (the documented stand-in), then READY through the API;
  4. waits up to 30 min for IMPLEMENTATION_COMPLETE or BLOCKED;
  5. grades: copies the worktree to `/tmp` inside a `--network none` sandbox-node container, adds the grader file, and runs `npm test`;
  6. prints the JSON `{item, agent, taskStatus, graderPassed, steps, costUsd, durationMs, runId}`, and exits 0 only when `graderPassed`.

- [ ] **Step 1: Build the fixture.** `npm install` in the fixture on the host, then `npm test` → `pass 1`. Commit the lockfile, not `node_modules`.
- [ ] **Step 2: Write the eval item and grader.** Apply `solution.json`'s file contents by hand in a scratch copy of the fixture, add the grader file, and run `npm test`; expected: pass 2, plus the grader cases. Against the unmodified fixture, the grader fails.
- [ ] **Step 3: Write `scripts/eval-developer.mjs`.** `--check` validates the item files (YAML parses, the grader and fixture exist) and exits 0.
- [ ] **Step 4: Commit.** `feat(evals): NestJS fixture and backend-developer eval item (M3 AC 7)`.

### Task 8: Live end-to-end check, docs

**Files:**
- Modify: `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-63..IN-67), `docs/blueprint/15-milestones.md` (M3 AC 7 note and M3 closing note), `README.md` (developer runs, evals), `services/agent-runtime/README` (if any)
- Test: live compose project `aether-m3e`

- [ ] **Step 1: Bring up the stack.** `-p aether-m3e`, with the M3 live pattern ports. Include `agent-runtime`, started with an override file (in the scratchpad) that sets `LLM_FAKE_SCRIPT=/scripts/solution.json` and mounts the item's `solution.json`.
- [ ] **Step 2: Run the eval.** `node scripts/eval-developer.mjs --item agents/evals/backend-developer/nest-farewell --project aether-m3e`. Expected:
  - task IMPLEMENTATION_COMPLETE;
  - `graderPassed: true`;
  - a `test_runs` row with `fresh_install = t` on the workspace head;
  - commits with the `Aether-*` trailers;
  - an audit trail with T3, T4 and T5.
- [ ] **Step 3: Gate check.**
  - Stop `docker-socket-proxy`, then create a second task through to ASSIGNED. Its run stays QUEUED with a `run.deferred` audit row, and the runtime logs `SANDBOX_UNAVAILABLE`.
  - Start the proxy again. The run is claimed within about 30 s.
- [ ] **Step 4: Tear down.** `down -v`, remove the data volume, and confirm no `aether.managed` containers are left.
- [ ] **Step 5: Docs.** Write the notes:
  - IN-63: evidence facts and T5 guards;
  - IN-64: developer activation, T4/T5/BLOCKED;
  - IN-65: the dispatch gate;
  - IN-66: tool loop, tool names, caps, no history editing, verified report, no checkpointer;
  - IN-67: the eval item and the scripted model.

  M3 AC 7 is noted as plumbing proven with the scripted model; the keyed (real LLM) eval run is pending, like M2 AC 7. Run all checks (Python, Node, integration, `-m docker`), then commit `docs(m3e): …`.

## Execution note

Native execution under the standing authorization. The plan, rulings and live-check results go in the ledger. The final Opus review runs, then one fix pass, then PR → CI → merge.
