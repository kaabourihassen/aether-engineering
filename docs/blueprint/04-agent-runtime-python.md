# 04 — Agent Runtime (Python) Architecture

## 1. Scope

The runtime **executes agent runs**. It builds prompts, retrieves context, calls LLMs, calls tools, validates structured output and reports results. It **never** writes authoritative state, holds GitHub or Docker credentials, or decides workflow transitions.

## 2. Package layout

```
services/agent-runtime/src/aether_runtime/
├── main.py                    # entry: starts N worker loops + health endpoint
├── settings.py                # pydantic-settings; secrets from *_FILE
├── worker/
│   ├── consumer.py            # BullMQ (python) worker → RunExecutor
│   ├── lease.py               # claim, heartbeat task, directive handling (pause/cancel)
│   └── run_executor.py        # one run end-to-end; error classification
├── clients/
│   ├── control_plane.py       # typed client for /internal/v1 (httpx, retries, idempotency)
│   └── executor.py            # typed client for executor /v1 (workspace tools)
├── agents/
│   ├── base.py                # BaseAgent, AgentSpec, RunContext
│   ├── registry.py            # key → class; loads agents/definitions/*.yaml
│   ├── project_manager/       # agent.py, graph.py (if non-standard), schemas → contracts
│   ├── tech_lead/
│   ├── backend_developer/
│   ├── frontend_developer/
│   ├── ai_engineer/
│   ├── devops_engineer/
│   ├── code_reviewer/
│   ├── qa_engineer/
│   ├── security_engineer/
│   └── release_manager/
├── graphs/                    # reusable LangGraph building blocks
│   ├── tool_loop.py           # ReAct-style act/observe loop with budget guard
│   ├── plan_execute.py        # plan → execute steps → verify
│   └── review.py              # fetch diff → per-file analysis → consolidate → validate
├── llm/
│   ├── client.py              # ModelClient protocol
│   ├── anthropic_adapter.py   # default provider
│   ├── openai_compat.py       # OpenAI-compatible endpoints (incl. local vLLM/Ollama)
│   ├── structured.py          # schema-forced output + validate + bounded repair
│   └── pricing.py             # cost from usage × price table (synced from control plane)
├── tools/
│   ├── base.py                # Tool[I, O]: name, schema, executor target, idempotent flag
│   ├── registry.py            # filters to tools allowed by capability token
│   ├── workspace.py           # → executor (files, exec, git local)
│   ├── platform.py            # → control-plane tool gateway (push, PR, tasks, memory writes)
│   └── memory.py              # memory.search
├── context/
│   ├── builder.py             # assembles prompt within token budget
│   ├── budget.py              # token allocation per section
│   └── repo_map.py            # compact tree/symbol map of the workspace
├── prompts/
│   ├── loader.py              # loads constitution + agent prompt by version, sha256
│   └── render.py              # strict templating (no arbitrary code; missing var = error)
├── memory/indexer.py          # memory-index jobs: chunk + embed + POST chunks
├── telemetry/                 # OTel setup, Langfuse callbacks, log redaction
└── evaluation/                # offline eval harness (see 14)
```

## 3. Core abstractions

```python
# agents/base.py (illustrative)
from typing import Generic, TypeVar
from pydantic import BaseModel

I = TypeVar("I", bound=BaseModel)
O = TypeVar("O", bound=BaseModel)

class Limits(BaseModel):
    max_steps: int = 60
    max_input_tokens: int = 2_000_000
    max_output_tokens: int = 200_000
    max_cost_usd: float = 5.0
    wall_clock_s: int = 3600

class ModelPolicy(BaseModel):
    primary: str        # model alias, e.g. "reasoning-high"; resolved by control-plane config
    fallback: str | None = None

class AgentSpec(BaseModel):
    key: str            # "backend-developer"
    version: str        # semver of the definition
    tools: list[str]    # requested tools; the effective set = intersection with the token
    limits: Limits
    model_policy: ModelPolicy
    output_schema: str  # contract id, e.g. "outputs/ImplementationReport@1"

class RunContext(BaseModel):
    run_id: str; task_id: str | None; project_id: str
    workspace_id: str | None; capability_token: str
    trace_parent: str; prompt_sha256: str

class BaseAgent(Generic[I, O]):
    spec: AgentSpec
    input_model: type[I]
    output_model: type[O]

    def build_graph(self, deps: "AgentDeps"): ...         # default: plan_execute + tool_loop
    def system_prompt(self, ctx: RunContext, inp: I) -> str: ...
    async def run(self, ctx: RunContext, inp: I) -> O: ...  # compiled graph, thread_id = run_id
```

Each agent is mostly configuration: a spec, a prompt and an output schema. Custom graphs exist only where the procedure really differs: the Reviewer's per-file pass, and the QA agent's scenario → execute → report pass.

## 4. Standard graph

```mermaid
stateDiagram-v2
    [*] --> gather_context
    gather_context --> plan
    plan --> act
    act --> act: tool call (budget ok)
    act --> verify: model signals done
    act --> escalate: budget/limit hit or blocked
    verify --> act: self-check failed (max 2)
    verify --> finalize
    finalize --> [*]: structured output validated
    escalate --> [*]: status=needs_human / blocked
```

- **gather_context:** memory.search (org, project and task scopes), task + acceptance criteria, handoff notes, prior review findings, repo map.
- **verify:** an agent-specific checklist. Developers must have a passing `TestRun` on their latest commit, recorded by the executor. The verify step checks this through the platform, not through the model's claim.
- **finalize:** schema-forced structured output → Pydantic validation → at most 2 repair attempts → otherwise the run fails with `OUTPUT_SCHEMA_VIOLATION`.

## 5. LLM abstraction

```python
class ModelClient(Protocol):
    async def complete(self, *, model: str, system: list[Block], messages: list[Message],
                       tools: list[ToolSchema] | None, output_schema: dict | None,
                       max_tokens: int, cache_breakpoints: list[int]) -> ModelResponse: ...
```

- **Model aliases** (`reasoning-high`, `coding`, `fast`) are mapped to concrete model IDs in control-plane configuration, so swapping models is a configuration change. The proposed defaults are in U-01.
- **Prompt caching:** the constitution + agent prompt + organisation memory form a stable prefix and are marked cacheable. Large cost and latency savings are expected on multi-step tool loops.
- **Usage accounting:** each call yields an `llm_call` event (model, tokens in/out/cached, latency, cost estimate, prompt sha), sent to the control plane and to Langfuse.

## 6. Context assembly and token budgeting

| Section | Default budget share | Source |
|---|---|---|
| Constitution + agent prompt | fixed | `agents/prompts` |
| Organisation memory (standards relevant to task) | 10% | memory.search scope=org, top-k |
| Project memory (architecture, ADRs, conventions) | 20% | scope=project, top-k + pinned ADRs |
| Task memory (criteria, handoffs, review findings, bug reports) | 25% | scope=task, recency-ordered |
| Repo map / file excerpts | 30% | executor, retrieved on demand by tools |
| Working scratch (tool results) | remainder | compacted by summarising old tool results |

Agents load files **on demand** through tools instead of preloading. When the context window nears its limit, older tool results are replaced by summaries, and the originals are kept in `run_events`.

## 7. Run lifecycle, pause, cancel, resume

1. Job received → `claim`. If the claim is refused (already claimed, cancelled or paused), the job is acknowledged and dropped.
2. A heartbeat every 20s returns a `directive`:
   - `continue`
   - `pause`: the graph is interrupted at the next node boundary, the checkpoint is saved, the run is reported `PAUSED`, and the lease is released.
   - `cancel`: the graph is interrupted, in-flight tool calls are abandoned (tools are idempotent and the control plane ignores late results), and the run is reported `CANCELLED`.
3. **Checkpointing:** LangGraph `PostgresSaver` writes into the dedicated schema `runtime_checkpoints`. This is the runtime's *only* DB access: a separate DB role with rights on that schema only. A resumed attempt restores from the last checkpoint.
4. **Idempotent side effects:** each tool call has key `"{runId}:{stepIndex}:{toolName}"`. The gateway and executor return the stored result on replay.

## 8. Failure classification

| Class | Examples | Handling |
|---|---|---|
| `TRANSIENT_INFRA` | LLM 429/5xx, network, executor busy | In-run retry with exponential backoff + jitter (max 5), then job-level retry |
| `LIMIT_EXCEEDED` | steps, tokens, cost, wall clock | Run ends `needs_human` with a progress summary; no auto-retry |
| `OUTPUT_SCHEMA_VIOLATION` | invalid structured output after repairs | Run `FAILED`; counts toward the escalation threshold |
| `POLICY_DENIED` | a tool rejected by the gateway | Returned to the model as a tool error (it may adapt); 3 denials in a run → `needs_human` |
| `AGENT_BLOCKED` | missing info, ambiguous requirement | Structured `Escalation` → task `BLOCKED` |
| `FATAL` | bug in runtime | Run `FAILED`, DLQ, alert |

## 9. Executor API surface used by tools

`files.read | files.write | files.apply_patch | files.list | files.search | exec.run | git.status | git.diff | git.commit | qa.run_suite | security.scan`. Every call carries the run capability token. The executor verifies its signature with the control plane's public key (JWKS, cached) and checks that `workspace_id` and the tool are in the token's claims.
