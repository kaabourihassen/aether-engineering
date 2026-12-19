# M2b — Agent Registry + LLM Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** All 10 agents exist as versioned data (definition + prompt + output schema) that the control plane registers and the PO can enable/disable, and the agent runtime can run an LLM-backed agent through Anthropic with structured output, usage/cost accounting and enforced per-run limits.

**Architecture:** `agents/` at the repo root is the single source of agent data. The control plane syncs it into `agents` / `prompt_versions` / `agent_versions` at boot (published versions are immutable), resolves model aliases and prices into each run's spec, and records every LLM call in `llm_calls` with a cost it computes itself. The Python runtime loads the same files, refuses a run whose prompt hash differs from the claim, and runs a generic `LlmAgent` (one structured completion + bounded repair) through a `ModelClient` protocol whose default implementation is the Anthropic SDK. Tool loops, memory and the PM/TL procedures come in M2c/M2d.

**Tech Stack:** NestJS 12 + Drizzle + Postgres (control plane, ESM); Python 3.12 runtime with `anthropic` (1.x), `pyyaml`, `jsonschema`; JSON Schema contracts with the existing codegen.

**Spec:** `docs/blueprint/05-agent-specifications.md` (template §1, tools §2, activation §4, cards §5), `06-agent-system-prompts.md` (prompt assembly, constitution, 10 prompts), `04-agent-runtime-python.md` §3–§5, §8 (limits, ModelClient, failure classes), `07-communication-contracts.md` §2, §3, §7 (run contracts, output types), `08-database-schema.md` §2 (agents, prompt_versions, agent_versions, assignments, llm_calls, model_prices), `09-api-specification.md` (Organization & agents), `13-security-model.md` (LLM keys), `16-decisions.md` U-01, U-04, `15-milestones.md` M2 AC 1, 7, 8.

## Scope (M2 sub-plan table)

| Sub-plan | Delivers | M2 AC |
|---|---|---|
| M2a (done, PR #1) | task engine | 2, 3 |
| **M2b (this plan)** | agent definitions + prompts for all 10 agents, registry tables + sync, enable/disable, assignments (IN-14), `ModelClient` (Anthropic, structured output), `llm_calls` / `model_prices`, per-run limits → `LIMIT_EXCEEDED` | 1, 8, and the recording half of 7 |
| M2c | memory | 6 |
| M2d | PM/TL workflow + scheduler | 4, 5 |
| M2e | dashboard + optional Langfuse compose profile (U-04) | UI/Langfuse half of 7 |

## Global Constraints

- LLM API keys live only in the agent-runtime Docker secret (doc 13): `ANTHROPIC_API_KEY_FILE=/run/secrets/anthropic_api_key`. The control plane never holds or returns them.
- Model aliases (U-01): `reasoning-high` → `claude-opus-5-5` (PM, TL, Code Reviewer, Security Engineer), `coding` → `claude-sonnet-5-5` (developers, QA), `fast` → `claude-haiku-5-5`. Exact IDs, no date suffixes. Aliases resolve in control-plane config, so a model swap is configuration.
- Pricing comes from `model_prices`, never hard-coded in code (U-01). A migration seeds the current rates as data.
- A published agent version is immutable (doc 05 §1): changing a definition or prompt requires a new `version`.
- Prompts describe rules; the platform enforces them (doc 06 design note). No security decision may depend on prompt text.
- Templating is strict: a missing `{{variable}}` is a render error (doc 06).
- Every run records `prompt_sha256` (doc 06) and its model, tokens, cost and duration (AC 7).
- Never fabricate execution or test evidence: tests that need the real Anthropic API are skipped (not faked) when no key is present, and reported as skipped.
- Control plane and contracts are ESM: relative imports end in `.js`. Python 3.12. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; gate every commit on `pnpm lint` + typecheck.

## Decisions this plan makes (record as IN-17..IN-22)

- **IN-17 Prompt hash:** `promptSha256 = sha256(constitution + "\n\n---\n\n" + agentPrompt)` over the raw UTF-8 files (LF line endings enforced by `.gitattributes` for `agents/**`). Both sides compute it the same way; the runtime refuses a claimed run whose hash differs (`FATAL` / `PROMPT_MISMATCH`), before any LLM call.
- **IN-18 Sync and activation:** the control plane syncs `agents/` at boot. A new key or version is inserted; a version whose definition or prompt differs from the stored one aborts boot with a clear error. An agent's first version becomes active automatically; later versions need `POST /agents/{key}/versions/{version}/activate` (owner). `echo` stays as an internal test agent (`role_class: system`), defined in `agents/` like the others.
- **IN-19 Cost authority:** the runtime estimates cost (for its own limit checks) from prices delivered in the claimed `RunSpec`; the control plane recomputes every `llm_calls.cost_usd` from `model_prices` and run totals are the sum of `llm_calls` when any exist. Cache writes are charged at 1.25 × the input rate, cache reads at `cached_input_per_mtok`.
- **IN-20 Model call shape:** non-streaming `client.beta.messages.create` with `max_tokens ≤ 16000`, `output_config = {effort, format: json_schema}`, adaptive thinking (default on these models), the constitution + agent prompt as cached system blocks, and server-side refusal fallbacks (`betas=["server-side-fallback-2026-07-01"]`, `fallbacks="default"`). The served model (`response.model`) is what gets priced. Effort per alias: `reasoning-high` → `high`, `coding` → `medium`, `fast` → `low`.
- **IN-21 Run creation needs prices:** creating a run whose resolved models have no `model_prices` row is refused (409 `POLICY_DENIED`), unless the agent's `maxCostUsd` is 0 (echo). Otherwise the cost limit could not be enforced.
- **IN-22 Disabling:** a disabled agent cannot get new runs (409 `POLICY_DENIED`) or new assignments; a QUEUED run of a disabled agent is cancelled at claim (`RUN_NOT_CLAIMABLE`, error `AGENT_DISABLED`). Runs already RUNNING finish.

## Review Focus

1. **A definition or prompt edited without a version bump:** boot refuses to start and names the file; the stored version never changes silently. Test in Task 2.
2. **Agent disabled while its runs are queued:** the queued run is not executed; it ends CANCELLED with `AGENT_DISABLED`. Test in Task 3.
3. **A model with no price:** run creation is refused, never a run with an unenforceable cost limit. Test in Task 3.
4. **Prompt drift between control plane and runtime images** (different `agents/` deployed): the runtime refuses the run with `PROMPT_MISMATCH` before calling the model. Test in Task 7.
5. **Under-reported usage from the runtime:** stored cost is recomputed from the control plane's own prices for the served model; an `llm_call` for a model with no price is stored with cost 0 and a `run.cost_unpriced` audit event. Test in Task 5.

---

### Task 1: Agent data — definitions, prompts, output schemas

**Files:**
- Create: `agents/_constitution.md`, `agents/prompts/<key>.md` × 10 (verbatim from doc 06 §0–§10), `agents/prompts/echo.md` (empty), `agents/definitions/<key>.yaml` × 11, `.gitattributes` (`agents/** text eol=lf`)
- Create: `packages/contracts/schemas/agents.schema.json` (`AgentDefinition`), `packages/contracts/schemas/outputs.schema.json` (`ProjectPlan`, `ArchitectureProposal`, `TaskBreakdown`, `ImplementationReport`, `ReviewReport`, `Finding`, `QAReport`, `BugReport`, `SecurityReport`, `ReleaseReadinessReport`, plus `EchoOutput`), regenerated TS + Python
- Test: `packages/contracts/test/agent-definitions.test.ts`

**Interfaces:**
- Produces: `AgentDefinition` contract: `key` (`^[a-z][a-z0-9-]{1,63}$`), `version` (semver), `display_name`, `role_class` ∈ {management, developer, reviewer, qa, security, release, system}, `identity`, `prompt` (path under `agents/`), `model_policy {primary, fallback?}` (aliases), `limits {max_steps, max_cost_usd, wall_clock_s, max_output_tokens}`, `input_schema?`, `output_schema` (`outputs/<Type>@1`), `purposes?` (map purpose → output schema id, for TL's `breakdown`), `tools[]` (names from doc 05 §2), `activation[]`, `concurrency {max_per_project}`.
- Produces: output schema ids `outputs/<Type>@1` that resolve to `$defs/<Type>` in `outputs.schema.json`.

Mapping (doc 05 §5 cards supply tools, limits and model policy): project-manager → ProjectPlan; tech-lead → ArchitectureProposal, `purposes: {breakdown: outputs/TaskBreakdown@1}`; backend/frontend/ai/devops-developer → ImplementationReport; code-reviewer → ReviewReport; qa-engineer → QAReport; security-engineer → SecurityReport; release-manager → ReleaseReadinessReport; echo → EchoOutput (limits as in today's `agent-catalog.ts`).

- [ ] **Step 1: Write the failing test** `agent-definitions.test.ts`: loads every `agents/definitions/*.yaml`; asserts
  - each validates against `AgentDefinition` (`assertContract`), and the 10 doc-05 keys plus `echo` are present, keys unique, file name = `key`;
  - `prompt` file exists, and every `output_schema` / `purposes` value resolves in `outputs.schema.json`;
  - every tool is in the doc 05 §2 catalogue (list kept in the test);
  - `model_policy` aliases ∈ {reasoning-high, coding, fast, none};
  - one fixture per output type in `packages/contracts/fixtures/outputs/` validates, and a fixture with an extra property fails.
- [ ] **Step 2: Run** `pnpm --filter @aether/contracts test` → FAIL (no files).
- [ ] **Step 3: Write the data and schemas; run codegen** (`pnpm codegen`).
- [ ] **Step 4: Run** the contracts tests and `pnpm codegen-check` → PASS.
- [ ] **Step 5: Commit** `feat(agents): definitions, prompts and output schemas for all 10 agents`.

### Task 2: Registry schema and boot-time sync

**Files:**
- Create: `apps/control-plane/migrations/0003_agents.sql`, `apps/control-plane/src/agents/agent-files.ts`, `agents.module.ts`, `agent-registry.service.ts`
- Modify: `src/database/schema.ts`, `src/config/config.ts` (`AGENTS_DIR`, default `<repo>/agents`; `MODEL_ALIASES` JSON), `apps/control-plane/Dockerfile` and `services/Dockerfile` (copy `agents/`)
- Test: `test/integration/agents.test.ts`, `test/unit/agent-files.test.ts`

**Interfaces:**
- Produces:

```ts
loadAgentFiles(dir: string): AgentFileSet   // agent-files.ts: { constitution: string; agents: Array<{ definition: AgentDefinition; prompt: string; promptSha256: string }> }
promptSha256(constitution: string, agentPrompt: string): string   // IN-17
AgentRegistryService.sync(files: AgentFileSet): Promise<{ inserted: string[]; unchanged: string[] }>   // throws AgentVersionConflict
AgentRegistryService.resolve(key: string): Promise<ResolvedAgent>   // 404 unknown; includes enabled, active version row, definition, promptSha256
```

`0003_agents.sql`: doc 08 DDL for `agents` (`role_class` CHECK incl. `system`), `prompt_versions` (`agent_id` null = constitution), `agent_versions`, `assignments` (+ `one_active_author`), `llm_calls` (+ index `(run_id, step)`), `model_prices` (seeded: anthropic `claude-opus-5-5` 4/20/0.20, `claude-sonnet-5-5` 2/10/0.10, `claude-haiku-5-5` 0.10/0.50/0.01, `effective_from` 2026-12-01); `agent_runs` gains nullable `agent_version_id uuid REFERENCES agent_versions(id)`. `REVOKE UPDATE, DELETE ON llm_calls FROM aether_app`.

- [ ] **Step 1: Write the failing tests:**
  - unit: `promptSha256('C', 'P')` equals the sha256 of `"C\n\n---\n\nP"` (pinned hex); `loadAgentFiles` rejects a definition whose file name ≠ key, a missing prompt file, and a file containing `\r` (CRLF would change the hash);
  - integration: after app start, `agents` has 11 rows, each with an active version whose `prompt_versions.sha256` equals `promptSha256(...)`; a second sync is a no-op (`unchanged` = all); syncing a temp copy whose `backend-developer.md` changed but version didn't → throws `AgentVersionConflict` naming `backend-developer@<version>` and nothing changes (Review Focus 1); a bumped version is inserted but not activated; the Drizzle drift check covers the new tables.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Sync runs in `OnApplicationBootstrap` (after migrations), in one transaction, with an advisory lock so two replicas cannot race. Audit `agent.version_published`.
- [ ] **Step 4: Run** unit + integration (including `database.test.ts`) → PASS.
- [ ] **Step 5: Commit** `feat(agents): registry tables and immutable boot-time sync`.

### Task 3: Registry API, enable/disable, runs from the registry

**Files:**
- Create: `src/agents/agents.controller.ts`, `src/agents/model-policy.ts`
- Modify: `src/runs/runs.service.ts` (create/claim use the registry), delete `src/runs/agent-catalog.ts`; `packages/contracts/schemas/runs.schema.json` (`RunAgent.modelPolicy` gains optional `models: {primary: string; fallback?: string}` and `effort`; `RunSpec` gains optional `pricing: Record<model, {inputPerMtok, outputPerMtok, cachedInputPerMtok}>`)
- Test: `test/integration/agents-api.test.ts`, extend `runs.test.ts`

**Interfaces:**
- Consumes: `AgentRegistryService.resolve`.
- Produces:

```ts
resolveModelPolicy(policy: {primary: string; fallback?: string}, aliases: ModelAliases): { primary: string; fallback?: string; models: {primary: string; fallback?: string}; effort: 'low'|'medium'|'high' }
AgentRegistryService.setEnabled(key: string, enabled: boolean, actor: Actor): Promise<AgentRow>
AgentRegistryService.activate(key: string, version: string, actor: Actor): Promise<AgentRow>
```

Routes (`@Auth('session')`): `GET /api/v1/agents` (key, display name, role class, enabled, active version, runs last 7 days, success rate), `GET /api/v1/agents/:key` (definition, prompt text, version history — never secrets), `PATCH /api/v1/agents/:key` `{enabled}` (owner), `POST /api/v1/agents/:key/versions/:version/activate` (owner), `GET /api/v1/agents/:key/runs`.

- [ ] **Step 1: Write the failing tests:**
  - **AC 1:** `GET /agents` lists the 10 doc-05 agents (+ echo), each with active version, `promptSha256` (64 hex) and output schema;
  - disable `backend-developer` → `POST /runs {agentKey:'backend-developer'}` → 409 `POLICY_DENIED`; re-enable → allowed; both audited (`agent.disabled` / `agent.enabled`); a maintainer gets 403;
  - **Review Focus 2:** create an echo run, disable echo, `claim` → `RUN_NOT_CLAIMABLE` and the run is CANCELLED with error code `AGENT_DISABLED`;
  - **Review Focus 3:** delete the `claude-sonnet-5-5` price row → creating a `backend-developer` run → 409 `POLICY_DENIED` naming the model; echo (maxCostUsd 0) still works;
  - a created run stores `agent_version_id`, `prompt_sha256` of the active version and the resolved model policy; the claim's `RunSpec` carries `modelPolicy.models`, `effort` and `pricing`;
  - activating an unknown version → 404; activating a known one switches new runs to it.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**; regenerate contracts.
- [ ] **Step 4: Run** the full integration suite (runs/python-runtime must stay green) → PASS.
- [ ] **Step 5: Commit** `feat(agents): registry API, enable/disable, runs resolved from the registry`.

### Task 4: Assignments (IN-14)

**Files:**
- Create: `src/agents/assignments.service.ts`
- Modify: `src/workflow/facts-loader.ts` (`assignedAuthor` = key of the active `author` assignment), `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-14 now resolved)
- Test: `test/integration/assignments.test.ts`

**Interfaces:**
- Produces:

```ts
AssignmentsService.assign(taskId: string, agentKey: string, role: 'author'|'reviewer'|'qa'|'security'|'planner', by: Actor, tx?: Tx): Promise<AssignmentRow>
AssignmentsService.release(taskId: string, role: AssignmentRole, by: Actor): Promise<void>
AssignmentsService.active(taskId: string): Promise<AssignmentRow[]>
```

Rules: the agent must be enabled; an `author` must be a `developer` agent whose `activation` matches the task's `required_role` (doc 05 §4); one active author per task (unique index → 409 `ALREADY_EXISTS`); the task must be kind `task` in the same project scope. Audit `task.assigned` / `task.unassigned`. No API yet (the M2d scheduler calls it).

- [ ] **Step 1: Write the failing tests:** assign `backend-developer` as author of a backend task → T3 (READY → ASSIGNED, SYS) now passes its `hasAuthor` guard through `WorkflowService`; a `frontend-developer` author on a backend task → 400; a second author → 409; a disabled agent → 409 `POLICY_DENIED`; an agent actor `{type:'agent', agent:'backend-developer'}` is classed DEV only on the task it is the author of.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(agents): task assignments feed the workflow's author facts`.

### Task 5: LLM call accounting and prices

**Files:**
- Create: `src/agents/pricing.service.ts`, `src/agents/prices.controller.ts`
- Modify: `src/runs/runs.service.ts` (`ingestEvents` writes `llm_calls`; `complete` aggregates)
- Test: `test/integration/llm-accounting.test.ts`

**Interfaces:**
- Produces:

```ts
PricingService.priceFor(provider: string, model: string, at: Date, tx?: DbOrTx): Promise<ModelPriceRow | null>   // latest effective_from <= at
PricingService.cost(usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens?: number }, price: ModelPriceRow): number   // IN-19
```

Routes: `GET /api/v1/settings/model-prices`, `PUT /api/v1/settings/model-prices` (owner; inserts a new `effective_from` row, audited).

- [ ] **Step 1: Write the failing tests:**
  - an `llm_call` event (model `claude-sonnet-5-5`, 1M in, 0.5M out, 2M cached) in an event batch creates one `llm_calls` row with `cost_usd` = 2 + 5 + 0.2 = 7.2, whatever `usage.costUsd` the runtime claimed (Review Focus 5);
  - an unpriced model → cost 0 and one `run.cost_unpriced` audit event;
  - `complete` sets run `input_tokens/output_tokens/cached_tokens/cost_usd/llm_calls` to the sums over `llm_calls`; a run without llm calls keeps the reported usage (echo);
  - replaying the same event batch (same `eventId`s) does not duplicate `llm_calls`;
  - `PUT` prices as maintainer → 403; as owner → new row used for later calls only.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(runs): record llm calls with control-plane-computed cost`.

### Task 6: Runtime ModelClient (Anthropic) and structured output

**Files:**
- Create: `services/agent-runtime/src/aether_runtime/llm/{__init__,client,anthropic_adapter,structured,pricing}.py`
- Modify: `services/agent-runtime/pyproject.toml` (`anthropic>=1.0`, `pyyaml`, `jsonschema`), `settings.py` (`anthropic_api_key_file`)
- Test: `services/agent-runtime/tests/test_llm.py`, `tests/test_anthropic_live.py` (skipped without `ANTHROPIC_API_KEY`)

**Interfaces:**
- Produces:

```python
class ModelResponse(BaseModel): text: str; model: str; stop_reason: str; input_tokens: int; output_tokens: int; cache_read_tokens: int; cache_write_tokens: int; latency_ms: int
class ModelClient(Protocol):
    async def complete(self, *, model: str, system: list[str], messages: list[dict], output_schema: dict | None, max_tokens: int, effort: str) -> ModelResponse: ...
class AnthropicModelClient(ModelClient): def __init__(self, api_key: str, *, client: anthropic.AsyncAnthropic | None = None)
class LlmUnavailable(Exception)    # 429/5xx/connection after SDK retries → TRANSIENT_INFRA
class LlmFatal(Exception)          # 400/401/403/404 → FATAL
class ModelRefused(Exception)      # stop_reason == "refusal" (carries stop_details.category)
async def structured_complete(client: ModelClient, *, model: str, system: list[str], user: str, schema: dict, max_tokens: int, effort: str, on_call: Callable[[ModelResponse], Awaitable[None]]) -> dict
    # validates with jsonschema; ≤ 2 repair calls quoting the validation errors; then raises AgentError("failed","OUTPUT_SCHEMA_VIOLATION",...)
def estimate_cost(resp: ModelResponse, price: dict) -> float   # IN-19 formula
```

Adapter per IN-20: system blocks = constitution, agent prompt, each `{"type":"text","text":…}` with `cache_control: {"type":"ephemeral"}` on the last; `output_config={"effort": effort, "format": {"type":"json_schema","schema": schema}}`; `max_retries=2` (SDK retries); typed exception chain `BadRequestError`/`AuthenticationError`/`PermissionDeniedError`/`NotFoundError` → `LlmFatal`, `RateLimitError`/`APIStatusError ≥ 500`/`APIConnectionError`/`APITimeoutError` → `LlmUnavailable`. Usage from `usage.input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`.

- [ ] **Step 1: Write the failing tests** (`test_llm.py`), with a fake `ModelClient` and, for the adapter, an `AsyncAnthropic` whose HTTP client uses a mock transport returning canned Messages JSON:
  - the request body carries `model`, both system blocks with `cache_control` on the last, `output_config.effort` + `format`, `fallbacks: "default"` and the fallback beta header; the response maps to `ModelResponse` incl. cache tokens and `response.model`;
  - 429 (after retries, `max_retries=0` in the test) → `LlmUnavailable`; 401 → `LlmFatal`; `stop_reason: "refusal"` → `ModelRefused`;
  - `structured_complete`: invalid JSON then valid → returns the second, with 2 `on_call` callbacks; 3 invalid → `OUTPUT_SCHEMA_VIOLATION`; `stop_reason: "max_tokens"` counts as invalid;
  - `estimate_cost` matches the IN-19 example from Task 5.
- [ ] **Step 2: Run** `uv run pytest services/agent-runtime/tests/test_llm.py` → FAIL.
- [ ] **Step 3: Implement** (read the installed SDK's `AsyncAnthropic` constructor for the HTTP-client/transport parameter before writing the mock; SDK 1.x uses `httpx2`).
- [ ] **Step 4: Run** → PASS; `test_anthropic_live.py` reports SKIPPED without a key.
- [ ] **Step 5: Commit** `feat(runtime): Anthropic ModelClient with structured output and usage accounting`.

### Task 7: Runtime registry, LlmAgent and per-run limits

**Files:**
- Modify: `agents/registry.py` (load `agents/` via `AGENTS_DIR`; key@version → agent; echo stays a Python class), `agents/base.py` (limits), `worker/run_executor.py` (prompt check, `llm_call` events, error classes), `infra/compose/docker-compose.yml` (secret `anthropic_api_key`, `AGENTS_DIR`), `scripts/init-secrets.mjs` (creates an empty `anthropic_api_key` placeholder; never generates a key)
- Create: `agents/llm_agent.py`
- Test: `tests/test_limits.py`, `tests/test_llm_agent.py`, extend `tests/test_run_executor.py`

**Interfaces:**
- Consumes: `ModelClient`, `structured_complete`, `estimate_cost` (Task 6); `RunSpec.agent.modelPolicy.models/effort`, `RunSpec.pricing` (Task 3).
- Produces:

```python
class LlmAgent(BaseAgent):  # one per definition; system = [constitution, agent prompt]; user = JSON of the run input
    async def run(self, ctx: RunContext) -> dict
RunContext.record_llm_call(resp: ModelResponse) -> None   # meters usage, emits llm_call, then enforces limits
RunContext.check() -> None                                 # also enforces wall_clock_s
# limit codes (AgentError("needs_human", "LIMIT_EXCEEDED", code, msg)): MAX_STEPS, MAX_COST, MAX_OUTPUT_TOKENS, WALL_CLOCK
```

Rules: before running, the executor recomputes `promptSha256` from its own files and compares it with `RunSpec.agent.promptSha256` → mismatch = `FATAL` / `PROMPT_MISMATCH`, no LLM call (Review Focus 4). An empty or missing key file makes LLM agents end `needs_human` / `LLM_NOT_CONFIGURED` (echo unaffected). `ModelRefused` → `needs_human`, class `AGENT_BLOCKED`, code `MODEL_REFUSAL`; `LlmUnavailable` → the existing infra-failure path (job retry); `LlmFatal` → `failed` / `FATAL`.

- [ ] **Step 1: Write the failing tests:**
  - **AC 8** (`test_limits.py`): a test-only `LoopingAgent(LlmAgent)` that calls the fake model forever is stopped with `LIMIT_EXCEEDED` by each limit separately: `MAX_STEPS` (max_steps 5), `MAX_COST` (fake usage priced so call 3 crosses `max_cost_usd`), `MAX_OUTPUT_TOKENS`, `WALL_CLOCK` (`wall_clock_s` 1 with a fake clock); the run result is `needs_human` with usage that includes every call made, and an `llm_call` event per call;
  - `test_llm_agent.py`: the agent sends constitution + prompt as two system parts, the input as JSON, the resolved model and effort; returns validated output; `ModelRefused` → `needs_human`/`MODEL_REFUSAL`;
  - `test_run_executor.py`: a `RunSpec` whose `promptSha256` differs from the local files → result `failed`/`FATAL`/`PROMPT_MISMATCH` and the fake model was never called; a missing key → `needs_human`/`LLM_NOT_CONFIGURED`.
- [ ] **Step 2: Run** `uv run pytest services/agent-runtime` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Python suite, then `pnpm --filter @aether/control-plane test:integration` (python-runtime test still green with echo) → PASS.
- [ ] **Step 5: Docs:** IN-17..IN-22 in `IMPLEMENTATION-NOTES.md`; tick M2 AC 1 and AC 8 in `15-milestones.md`; note AC 7 as "recording done (M2b), UI + Langfuse in M2e". README: how to put an API key in `infra/compose/secrets/anthropic_api_key`.
- [ ] **Step 6: Run** `pnpm lint && pnpm typecheck && pnpm test && pnpm --filter @aether/control-plane test:integration` → all green.
- [ ] **Step 7: Commit** `feat(runtime): LLM agents with enforced per-run limits`.
