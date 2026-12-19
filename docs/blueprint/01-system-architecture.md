# 01 — System Architecture

## 1. Architectural style

Aether is a **modular monolith control plane** plus **two specialised worker services**, all deployed with Docker Compose on one machine. This is deliberately *not* a microservice mesh. The brief requires local-first deployment, a single operator and few moving parts. The service boundaries below exist only where a **security boundary** or a **runtime boundary** (TypeScript vs. Python, trusted vs. untrusted) forces them.

| Plane | Component | Language | Trust level | Responsibility |
|---|---|---|---|---|
| Presentation | `dashboard` | React + TS | Untrusted client | Product Owner UI; read models; approvals |
| Control | `control-plane` | NestJS | **Trusted, authoritative** | State, workflow, permissions, approvals, GitHub credentials, audit, scheduling |
| Agent | `agent-runtime` | Python + LangGraph | Semi-trusted (handles LLM output, which is untrusted) | Prompt construction, context retrieval, LLM calls, tool calling, structured outputs |
| Sandbox | `executor` | Python (FastAPI) | **Trusted**, no LLM | Workspace + worktree management, sandbox container lifecycle, command execution, host-side git, scanners, evidence capture |
| Sandbox | `sandbox-*` containers | any | **Untrusted** | Run repository code: install, build, test |
| Data | PostgreSQL 16 + pgvector | — | Trusted | Source of truth, memory, audit |
| Data | Redis 7 | — | Trusted | BullMQ queues, rate limits, ephemeral locks |
| Infra | `docker-socket-proxy` | — | Trusted | Filtered Docker API. Only the Executor can reach it. |
| Infra | `egress-proxy` | — | Trusted | Allowlist-only internet egress for sandbox install phases |
| Observability | `otel-collector`, Jaeger/Tempo, Langfuse | — | Trusted | Traces, LLM traces, metrics |

### Core rule set

- **R1** Only `control-plane` writes authoritative state (tasks, runs, PRs, reviews, approvals, audit).
- **R2** Only `control-plane` holds the GitHub App private key and mints installation tokens.
- **R3** Only `executor` can reach the Docker API, and only through `docker-socket-proxy`.
- **R4** Only `agent-runtime` holds LLM provider API keys.
- **R5** Sandbox containers hold **no** credentials, have **no** `.git` directory, and have **no** network except the allowlisted egress proxy during explicit install phases.
- **R6** Every cross-plane call carries a W3C `traceparent` and either a service identity or a run capability token.

## 2. Context diagram

```mermaid
flowchart LR
    PO([Product Owner])
    subgraph Aether["Aether Engineering (local machine)"]
        DB[Dashboard]
        CP[Control Plane<br/>NestJS]
        AR[Agent Runtime<br/>Python / LangGraph]
        EX[Executor<br/>trusted sandbox manager]
    end
    GH[(GitHub<br/>App + repos)]
    LLM[(LLM providers)]
    EMB[(Embedding provider<br/>or local model)]
    PKG[(Package registries<br/>npm / PyPI / ...)]

    PO -- HTTPS (localhost) --> DB
    DB -- REST + SSE --> CP
    CP -- App JWT / installation tokens --> GH
    GH -- webhooks (via tunnel) / polling --> CP
    AR -- API keys --> LLM
    AR --> EMB
    EX -- git fetch/push with ephemeral token --> GH
    EX -. allowlisted via egress proxy .-> PKG
```

## 3. Container diagram

```mermaid
flowchart TB
    subgraph edge["network: edge (127.0.0.1 only)"]
        UI[dashboard<br/>nginx + React SPA]
    end

    subgraph core["network: core (internal)"]
        CP[control-plane<br/>NestJS]
        PG[(postgres + pgvector)]
        RD[(redis / BullMQ)]
        AR[agent-runtime<br/>workers x N]
        EX[executor<br/>FastAPI]
        OT[otel-collector]
        LF[langfuse]
    end

    subgraph dockerapi["network: docker-api (internal)"]
        DSP[docker-socket-proxy]
    end

    subgraph sbx["network: sandbox-{workspace} (internal, per workspace)"]
        S1[sandbox container<br/>non-root, no creds]
        EP[egress-proxy<br/>allowlist]
    end

    UI -->|/api/v1, SSE| CP
    CP --> PG
    CP --> RD
    AR -->|consume agent-runs| RD
    AR -->|/internal/v1 claim, events, tools, memory| CP
    AR -->|/v1 workspace tools + run token| EX
    CP -->|/v1 privileged ops: provision, push| EX
    EX --> DSP
    DSP -.->|creates| S1
    S1 -.->|install phase only| EP
    CP & AR & EX --> OT
    AR --> LF
```

## 4. Trust boundaries

```mermaid
flowchart LR
    subgraph T0["Untrusted"]
        LLMOUT[LLM output]
        REPO[Repository content<br/>code, READMEs, issues, PR comments]
        SBX[Sandbox processes]
        BROWSER[Browser]
    end
    subgraph T1["Semi-trusted"]
        AR[agent-runtime]
    end
    subgraph T2["Trusted"]
        CP[control-plane]
        EX[executor]
        PG[(postgres)]
    end
    LLMOUT --> AR
    REPO --> AR
    AR -- "capability token<br/>(scoped tools, 1 task, TTL)" --> CP
    AR -- "capability token" --> EX
    BROWSER -- "session + CSRF" --> CP
    SBX -- "nothing (no inbound API)" --- EX
```

**What the boundaries mean.** The agent runtime runs LLM output, and LLM output can be steered by prompt injection hidden in repository content. So the runtime is treated as an untrusted caller: every tool call it makes is re-authorised by the trusted service that runs the tool (Control Plane or Executor). Prompts never authorise anything. A fully compromised runtime can do only what the run's capability token allows: edit files in one worktree, run allowed commands in one sandbox, and *request* privileged operations. NestJS still validates each of those requests against policy and state.

## 5. End-to-end lifecycle (happy path)

```mermaid
sequenceDiagram
    autonumber
    actor PO as Product Owner
    participant CP as Control Plane
    participant Q as BullMQ
    participant AR as Agent Runtime
    participant EX as Executor
    participant GH as GitHub

    PO->>CP: Create project, connect repo, submit requirements
    CP->>Q: enqueue run(PM: analyse requirements)
    Q->>AR: job {runId}
    AR->>CP: claim run → RunSpec + capability token
    AR-->>CP: result: ProjectPlan (epics, stories, criteria)
    CP->>PO: approval request: requirements & plan
    PO->>CP: approve
    CP->>Q: run(Tech Lead: architecture + task breakdown)
    AR-->>CP: ArchitectureProposal + TaskBreakdown
    CP->>PO: approval request: architecture (ADR)
    PO->>CP: approve
    Note over CP: tasks → READY when deps satisfied; scheduler assigns
    CP->>EX: provision workspace (mirror fetch, worktree, branch)
    CP->>Q: run(Backend Dev, task AE-12)
    AR->>EX: read/write files, run tests (sandbox)
    AR->>EX: git commit (host-side)
    AR->>CP: tool git.push
    CP->>EX: push(branch, ephemeral single-repo token)
    EX->>GH: git push feature/AE-12-...
    AR->>CP: tool github.pr.create
    CP->>GH: create PR (templated body)
    AR-->>CP: ImplementationReport
    GH-->>CP: webhook/poll: PR opened, head SHA
    CP->>Q: run(Code Reviewer, PR #N @ headSHA)
    AR->>CP: github.pr.get_diff (actual diff)
    AR-->>CP: ReviewReport (APPROVED_WITH_COMMENTS)
    CP->>Q: run(QA Engineer)
    AR->>EX: qa.run_suite → TestRun recorded by Executor
    AR-->>CP: QAReport (PASSED, refs TestRun ids)
    CP->>PO: approval request: merge PR #N @ headSHA
    PO->>GH: approve + merge (branch protection enforced)
    GH-->>CP: PR merged
    CP->>CP: MERGED → DONE (audit, cleanup workspace)
```

## 6. Single agent run (inside the runtime)

```mermaid
sequenceDiagram
    autonumber
    participant Q as BullMQ
    participant W as Runtime worker
    participant CP as Control Plane
    participant G as LangGraph graph
    participant L as LLM
    participant T as Tool (CP or EX)

    Q->>W: job {runId, traceparent}
    W->>CP: POST /internal/v1/runs/{id}/claim
    CP-->>W: RunSpec + capability token + lease(60s)
    loop every 20s
        W->>CP: heartbeat → directive (continue / pause / cancel)
    end
    W->>CP: memory.search (scoped)
    W->>G: invoke(input, thread_id=runId)
    loop until done or limits hit
        G->>L: messages + tool schemas
        L-->>G: tool_use / final
        G->>T: tool call (token, idempotency key = runId:step)
        T-->>G: result (policy-checked)
        G-->>CP: run events (batched)
    end
    G-->>W: structured output (validated Pydantic)
    W->>CP: POST /runs/{id}/complete {AgentRunResult}
    CP->>CP: validate schema → apply transition guards → audit → outbox
```

## 7. Deployment view (Docker Compose)

| Service | Image | Networks | Ports (host) | Secrets mounted |
|---|---|---|---|---|
| dashboard | `aether/dashboard` | edge | `127.0.0.1:8080` | — |
| control-plane | `aether/control-plane` | edge, core | `127.0.0.1:3000` (API), webhook path | `github_app_key`, `webhook_secret`, `db_url`, `session_secret`, `token_signing_key` |
| agent-runtime | `aether/agent-runtime` | core | — | `llm_api_keys`, `runtime_service_token` |
| executor | `aether/executor` | core, docker-api | — | `executor_service_token`; **no GitHub key** (gets ephemeral tokens per push) |
| docker-socket-proxy | `tecnativa/docker-socket-proxy` (pinned digest) | docker-api | — | `/var/run/docker.sock` (read-only bind) |
| egress-proxy | `aether/egress-proxy` (Squid/Envoy with allowlist) | sandbox-* | — | — |
| postgres | `pgvector/pgvector:pg16` | core | — | `db_password` |
| redis | `redis:7` (AOF on, `requirepass`) | core | — | `redis_password` |
| otel-collector, jaeger | upstream | core | `127.0.0.1:16686` (Jaeger UI) | — |
| langfuse (+ deps) | upstream | core | `127.0.0.1:3001` | see U-04 |

All host ports bind to `127.0.0.1`. The GitHub webhook endpoint reaches the control plane only through an explicitly configured tunnel (see [10-github-integration.md §8](10-github-integration.md)).

## 8. Key cross-cutting mechanisms

| Mechanism | Where | Why |
|---|---|---|
| Transactional outbox | control-plane | A state change and the job it triggers commit atomically. No lost or phantom jobs. |
| Run leases + heartbeats | control-plane ↔ runtime | Detect dead workers; enable pause/cancel; safe re-claim |
| Capability tokens (EdDSA JWT, ≤ 15 min, renewed by heartbeat) | issued by control-plane; verified by control-plane and executor | Least privilege per run |
| Idempotency keys | all mutating internal calls | Retries never double-push, double-comment or double-transition |
| Optimistic concurrency (`tasks.version`) | control-plane | Concurrent transitions cannot clobber each other |
| Hash-chained audit log | postgres | Tamper evidence for every decision |
| Head-SHA binding | reviews, QA runs, approvals | Evidence always refers to the exact code being merged |

## 9. Extensibility points

| To add… | You change… | You do **not** change… |
|---|---|---|
| A new agent | `agents/definitions/<key>.yaml`, prompt file, Python agent class registered by key, output schema in `contracts` | Workflow engine, DB schema, tool gateway |
| A new tool | Tool definition (schema + policy) in contracts, handler in control-plane or executor, permission entry in agent definitions | Agents that don't use it |
| A new LLM provider | `ModelClient` adapter in runtime + pricing row | Agents, prompts, control plane |
| A new project tech stack | Sandbox image + repo execution profile (commands, allowlist) | Executor code |
| A new workflow step | Workflow policy definition + guard in control-plane | Runtime |
