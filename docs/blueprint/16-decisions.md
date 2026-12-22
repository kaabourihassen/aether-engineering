# 16 — Architecture Decisions & Unresolved Questions

Each decision below gives: **Why** it is needed · **Alternatives** considered · **Trade-offs** · **Security** implications · **Complexity** (S/M/L). Platform-mandated choices (brief §2) are kept. The decisions here cover how those choices are used.

## Decided (proposed for approval)

### D-01 Control plane / agent plane / sandbox plane split
- **Why:** The brief requires NestJS to be authoritative and Python to execute agents. A third, trusted sandbox plane is needed because neither of the other two should hold Docker access. The control plane must stay small and auditable, and the runtime processes untrusted LLM output.
- **Alternatives:** (a) Executor inside NestJS: concentrates privileges (GitHub key + Docker) in one process. (b) Executor inside the Python runtime: puts Docker access next to untrusted LLM output, violating "never mount the Docker socket into an untrusted agent worker".
- **Trade-offs:** One more service to deploy and version. The benefit is clean privilege separation.
- **Security:** A compromised runtime cannot reach Docker or GitHub credentials. A compromised executor has Docker access but no GitHub key and no LLM.
- **Complexity:** M.

### D-02 Deterministic cross-agent workflow in NestJS; LangGraph only inside a run
- **Why:** The brief prefers "deterministic orchestration over uncontrolled agent autonomy". Workflow decisions must be auditable and testable.
- **Alternatives:** (a) A LangGraph supervisor graph orchestrating all agents: flexible, but control flow lives in LLM decisions and in Python, which conflicts with NestJS authority. (b) A Temporal-style workflow engine: strong durability, but an extra heavy component that duplicates BullMQ + outbox.
- **Trade-offs:** New workflow steps need code in NestJS rather than graph edits. That is acceptable, because workflow changes *should* be reviewed.
- **Security:** LLMs cannot route work around reviews or approvals.
- **Complexity:** M.

### D-03 Dispatch via transactional outbox → BullMQ → lease claim
- **Why:** State changes and job enqueueing must be atomic. Workers can die, and runs must be pausable and cancellable.
- **Alternatives:** (a) Enqueue directly after commit: jobs can be lost on crash between commit and enqueue. (b) Postgres-only queue (SKIP LOCKED): simpler, but the brief mandates BullMQ, and BullMQ provides retries, backoff and rate limiting. (c) HTTP push from NestJS to Python: needs service discovery and back-pressure handling.
- **Trade-offs:** Jobs carry only IDs, so there is an extra claim round-trip. The benefit is that no sensitive data sits in Redis and the claim is the single point of authority.
- **Security:** Redis compromise reveals only run IDs. Claims require a service token.
- **Complexity:** M.

### D-04 JSON Schema as the canonical contract format, with codegen
- **Why:** Two languages must agree on the shape of every message, and agent outputs must be validated.
- **Alternatives:** Protobuf/gRPC (strong typing, but awkward for LLM structured outputs, which are JSON-Schema-native); OpenAPI-only (does not cover queue payloads or LLM output schemas well); hand-written types on both sides (drift).
- **Trade-offs:** Codegen tooling adds build steps.
- **Security:** Strict validation at boundaries rejects malformed or injected fields.
- **Complexity:** S.

### D-05 Capability tokens + Tool Gateway for privileged tools
- **Why:** Least privilege per agent and per run. The runtime is not fully trusted.
- **Alternatives:** Give the runtime a scoped GitHub token (violates the brief); trust the runtime to self-restrict tools (no enforcement).
- **Trade-offs:** Privileged tool calls take an extra hop through NestJS (tens of ms, negligible next to LLM latency).
- **Security:** Central enforcement point; every decision is audited.
- **Complexity:** M.

### D-06 Git worktrees on a bare mirror; git runs host-side in the executor
- **Why:** The brief mandates parallel execution through worktrees. Mounting a worktree into a container breaks git, since its `.git` file points outside the mount, and exposing the gitdir would let sandboxed code tamper with history and hooks.
- **Alternatives:** Full clone per task (simple, but disk- and time-heavy for large repos); mount the gitdir into the sandbox (tampering risk).
- **Trade-offs:** Agents use git through tools rather than the CLI. This is good for auditing, but agents cannot run arbitrary git commands such as `git log -p`. Read-only history tools can be added if needed.
- **Security:** No hooks, no history rewriting, no cross-task object access from the sandbox.
- **Complexity:** M.

### D-07 Network-less sandboxes with an allowlisted install phase
- **Why:** Exfiltration is the main risk of running untrusted code next to proprietary source.
- **Alternatives:** Full egress (unsafe); no egress at all with a pre-baked dependency cache (safest, but impractical for arbitrary repos).
- **Trade-offs:** Some repos need extra registries or setup and require PO-approved allowlist entries.
- **Security:** Strong. The remaining risk is exfiltration through an allowlisted registry, for example publishing a package; publish endpoints are blocked at the proxy (only GET/CONNECT to download hosts).
- **Complexity:** M.

### D-08 Evidence produced and signed by the executor, bound to head SHA
- **Why:** "Never fabricate execution or testing evidence" must be structurally impossible, not just discouraged.
- **Alternatives:** Trust agent reports (fabrication risk); rely only on GitHub CI (not every repo has CI, and local QA needs evidence too). CI checks are *additionally* consumed when present.
- **Security:** Prevents forged evidence; SHA binding prevents bait-and-switch pushes after approval.
- **Complexity:** S–M.

### D-09 Bot never approves on GitHub; humans approve via branch protection
- **Why:** Defence in depth for the human-merge rule. GitHub enforces it even if Aether is compromised.
- **Alternatives:** Let the bot APPROVE and rely on Aether's gate (single point of failure).
- **Trade-offs:** The PO must perform a GitHub approval, or use v2's user-token flow.
- **Complexity:** S.

### D-10 Memory in the same Postgres with pgvector, mediated by NestJS
- **Why:** The brief mandates pgvector. NestJS mediation enforces scope.
- **Alternatives:** Runtime queries the DB directly with RLS (more performant, but widens the runtime's DB access); a separate vector DB (extra component, against the brief).
- **Trade-offs:** The query embedding is computed in the runtime and sent to NestJS (≈4 KB per query).
- **Security:** Scope comes from token claims, so there is no cross-project leakage.
- **Complexity:** M.

### D-11 SSE for realtime
- **Why:** Live run view and board updates are server→client streams.
- **Alternatives:** WebSocket (bidirectional, not needed; more connection management).
- **Trade-offs:** If a collaborative feature ever needs bidirectional traffic, WebSocket can be added for it specifically.
- **Security:** Ordinary cookie auth + same-origin.
- **Complexity:** S.

### D-12 Hash-chained, append-only audit in Postgres
- **Why:** Accountability for every agent and human decision.
- **Alternatives:** A separate log store (extra component); no chain (tampering undetectable).
- **Trade-offs:** Serialised audit inserts (an advisory lock). Throughput is ample for a single-org workload.
- **Security:** Tamper-evident; optional external anchoring.
- **Complexity:** S.

### D-13 Modular-monolith NestJS + two Python services (no microservices)
- **Why:** The brief says to avoid unnecessary microservices; the operator is a single person on a local machine.
- **Alternatives:** Per-domain services (operational overhead with no benefit at this scale).
- **Trade-offs:** Module boundaries must be disciplined by lint rules (`eslint-plugin-boundaries`) instead of the network.
- **Complexity:** S.

### D-14 Observability split: Postgres for business metrics, OTel for traces, Langfuse for LLM traces
- **Why:** The dashboard metrics the brief lists (success rates, costs) are facts already in Postgres. Traces and LLM spans need dedicated tools.
- **Alternatives:** Everything in Langfuse or Grafana (duplicated truth, harder to reconcile).
- **Security:** Redaction before export; Langfuse self-hosted keeps data local (see U-04).
- **Complexity:** M.

### D-15 Claude Code as a second model provider (approved by the PO, 2026-12-22)
- **Why:** The PO wants the agents to use their Claude Code subscription instead of an Anthropic API key.
- **Alternatives:** (a) API key only (the default; exact accounting). (b) `ant auth login`: no key to copy, but still billed to a Console organization, not the subscription.
- **How:** `LLM_PROVIDER=claude-code` makes the agent runtime run the `claude` CLI headless (`claude -p`). Single-shot calls (PM, TL, architect) send the prompt on stdin with `--json-schema`. Developer runs are one Claude Code session per run: the workspace tools are offered as the MCP server `aether`, and every tool call is answered by the runtime itself (IN-68..IN-71). The platform's verification, evidence, limits and approvals are unchanged.
- **Trade-offs:** Agent work shares the subscription's usage limits with the PO's own Claude Code use. Accounting uses the CLI's token usage at our prices (the CLI's cost is a list-price estimate). Claude Code runs the inner tool loop; the runtime sees every tool call and meters every model message from the CLI's event stream, so run limits still apply within a turn.
- **Security:** The long-lived token from `claude setup-token` is an agent-runtime Docker secret, passed only in the `claude` subprocess's environment. Each call runs with no built-in tools, no settings sources (no CLAUDE.md, hooks, plugins or other MCP servers), no slash commands, in a fresh directory with its own `CLAUDE_CONFIG_DIR`. A session that lists any tool other than the allowed `mcp__aether__*` tools (and `StructuredOutput` on report turns) is killed.
- **Complexity:** M.

---

## Unresolved decisions

Recommendations are mine. The PO decides. "Needed by" is the milestone that is blocked without a decision.

| ID | Question | Options | Recommendation | Needed by |
|---|---|---|---|---|
| **U-01** | LLM provider(s) and default models per alias | Anthropic only; multi-provider; local models only | **Anthropic as default** behind the `ModelClient` interface. Aliases: `reasoning-high` → Claude Opus 5.5 (`claude-opus-5-5`) for TL/Reviewer/Security/PM; `coding` → Claude Sonnet 5.5 (`claude-sonnet-5-5`) for developers/QA; `fast` → Claude Haiku 5.5 (`claude-haiku-5-5`) for summarisation/compaction. OpenAI-compatible adapter for local models as an option per project. Pricing entered in `model_prices`, not hard-coded | M2 |
| **U-02** | Embedding model | Hosted (e.g. Voyage AI code/text models) vs. local (e.g. an open embedding model served via Ollama/TEI) | **Local model by default** for local-first and privacy, configurable. The vector dimension is fixed per deployment (schema shows 1024) and changing it requires re-indexing. **Resolved (M2c, IN-24):** TEI serving `BAAI/bge-large-en-v1.5`, 1024 dimensions | M2 |
| **U-03** | Host environment | Windows 11 + Docker Desktop (WSL2); dedicated Linux host/VM | **Start on Windows + WSL2** with `/var/lib/aether` inside the WSL2 filesystem. Move to a Linux host if gVisor or more parallelism is needed | **M1** |
| **U-04** | Langfuse hosting | Self-hosted v3 (needs Postgres, ClickHouse, Redis, S3-compatible store: heavy on a laptop); Langfuse Cloud (data leaves machine); defer and use OTel/Jaeger only | **Self-host in a separate optional compose profile**, enabled from M2; OTel-only fallback when resources are tight | M2 |
| **U-05** | Sandbox runtime | runc hardened (default); gVisor `runsc`; Kata/Firecracker | **runc hardened** in v1 (works on Docker Desktop); gVisor when on a Linux host | M3 |
| **U-06** | Merge mechanics | (a) PO approves in Aether, then merges in GitHub UI; (b) dashboard "Approve & merge" using the PO's GitHub user-to-server token; (c) App merges with a bypass | **(a) for v1, (b) for v2**. Never (c) | M5 |
| **U-07** | ORM / migrations for NestJS | Drizzle (native pgvector, SQL-first); Prisma (mature DX, pgvector via raw SQL); TypeORM | **Drizzle + reviewed SQL migrations** | **M1** |
| **U-08** | Dashboard authentication | Local password + TOTP; GitHub OAuth login (via the App's user auth); OIDC | **Local password + TOTP** in v1 (fully local); add GitHub login in v2 (needed anyway for U-06b) | **M1** |
| **U-09** | Webhook delivery to a local machine | Polling only; Cloudflare Tunnel; smee.io (dev only) | **Polling always + Cloudflare Tunnel optional** (only `/webhooks/github` exposed) | M4 |
| **U-10** | CI workflow changes proposed by agents | Never; patch artifact for human to apply; grant `workflows` permission with approval | **Patch artifact** applied by the PO. Keeps the App without `workflows` permission | M4 |
| **U-11** | Default egress allowlist | Minimal registries; per-ecosystem presets | **Per-ecosystem presets** (npm, PyPI) + PO-approved additions per repo | M3 |
| **U-12** | Python consumption of BullMQ | Official `bullmq` Python package; control-plane lease-polling endpoint; Redis Streams | **Spike in M1** with the `bullmq` Python package (consumer only, job = `runId`); fallback to lease-polling if it falls short on retries/stalled-job handling. The contract is unaffected either way | **M1** |
| **U-13** | Can the QA agent write test files into the PR? | No (runs scenarios only); yes, on its own commit in the task branch; yes, via separate QA PR | **Yes, as separate commits on the task branch with `test:` scope**, re-reviewed by the Reviewer. Keeps tests with the code | M5 |
| **U-14** | Release Manager GitHub powers | None (notes only); create draft releases; create tags | **Draft releases only**; tagging and publishing need PO approval | M5 |
| **U-15** | Default budgets | Per run / per task / per project per month | Proposed defaults: run $5–8 (per agent), task $25, project $300/month. Hitting a limit → `needs_human` | M2 |
| **U-16** | Retention of prompts, code snippets and tool outputs | 30 / 90 / 365 days | **90 days** for run events/artifacts, **30 days** for LLM traces, audit indefinite | M7 |
| **U-17** | Commit signing | Unsigned; SSH signing key for the bot; commits via GitHub API (auto-verified) | **Unsigned in v1** (bot identity + trailers + audit); revisit if repos require signed commits | M4 |
| **U-18** | Stacks supported in v1 sandbox images | Node/TS + Python; add Go/Java/.NET later | **Node/TS + Python** (covers NestJS/React/Python projects, including Aether itself) | M3 |
| **U-19** | Single-user vs. multi-user | Single owner; owner + maintainers/viewers | **Schema supports roles; v1 UI ships owner-only**, maintainers/viewers in M6 | **M1** |
| **U-20** | Can Aether develop Aether? (self-hosting the platform repo as a project) | No; yes with extra gates | **Not before M7**; later only with mandatory PO approval for every PR touching `executor`, `policy`, `auth`, `tool-gateway` | M7 |
