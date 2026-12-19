# Aether Engineering — Technical Implementation Blueprint

| | |
|---|---|
| **Status** | v1.0 — **Approved** by the Product Owner on 2026-12-19 (all U-01..U-20 recommendations accepted). Implementation deviations: [IMPLEMENTATION-NOTES.md](IMPLEMENTATION-NOTES.md) |
| **Date** | 2026-12-19 |
| **Author** | Principal AI Systems Architect |
| **Approver** | Product Owner |
| **Implementation** | Not started. Blocked on approval of this blueprint (see §Approval request). |

## Document map

The blueprint answers the 17 deliverables in the First Assignment:

| # | Deliverable | Document |
|---|---|---|
| 1 | System architecture | [01-system-architecture.md](01-system-architecture.md) |
| 2 | Architecture diagrams | [01-system-architecture.md](01-system-architecture.md) (context, container, trust-boundary, deployment, sequence diagrams) |
| 3 | Monorepo structure | [02-monorepo-structure.md](02-monorepo-structure.md) |
| 4 | NestJS module architecture | [03-control-plane-nestjs.md](03-control-plane-nestjs.md) |
| 5 | Python agent runtime architecture | [04-agent-runtime-python.md](04-agent-runtime-python.md) |
| 6 | Complete agent specifications | [05-agent-specifications.md](05-agent-specifications.md) |
| 7 | Individual agent system prompts | [06-agent-system-prompts.md](06-agent-system-prompts.md) |
| 8 | Communication contracts | [07-communication-contracts.md](07-communication-contracts.md) |
| 9 | Database schema | [08-database-schema.md](08-database-schema.md) |
| 10 | API endpoint specifications | [09-api-specification.md](09-api-specification.md) |
| 11 | GitHub App integration design | [10-github-integration.md](10-github-integration.md) |
| 12 | Local execution and Docker architecture | [11-execution-environment.md](11-execution-environment.md) |
| 13 | Task state machine | [12-task-state-machine.md](12-task-state-machine.md) |
| 14 | Security and permissions model | [13-security-model.md](13-security-model.md) |
| 15 | Testing strategy | [14-testing-strategy.md](14-testing-strategy.md) |
| 16 | Implementation milestones | [15-milestones.md](15-milestones.md) |
| 17 | Acceptance criteria per milestone | [15-milestones.md](15-milestones.md) |
| — | Architecture decisions (why / alternatives / trade-offs / security / complexity) and **unresolved decisions** | [16-decisions.md](16-decisions.md) |

## The design in ten points

1. **Three planes, one authority.** NestJS (control plane) owns every authoritative fact: task state, permissions, approvals, GitHub credentials, audit. Python (agent plane) *thinks* and *proposes*. A separate trusted **Executor** (sandbox plane) *runs code*. No plane can do another's job.
2. **Deterministic orchestration across agents, LLM autonomy only inside a run.** The task state machine and workflow policies in NestJS decide *which* agent runs *when*. LangGraph is used only for the reasoning loop *within* a single agent run.
3. **Agents act only through tools, and tools are permissioned per agent identity.** Every run gets a short-lived capability token listing exactly the tools its agent may call, scoped to one project, one task and one workspace.
4. **Privileged operations never reach the agent.** GitHub tokens, Docker access and database writes stay in trusted services. A developer agent "pushes" by asking the Tool Gateway; NestJS validates the branch and mints a single-repo token that lives for one push.
5. **Evidence is produced by the platform, not claimed by agents.** Test results come from the Executor's captured exit codes and output. Diffs come from GitHub. Approvals are bound to a PR head SHA, and any new push invalidates them.
6. **Separation of duties is enforced in code.** Author ≠ reviewer is a state-machine guard, not a prompt instruction. Bot reviews on GitHub are posted as `COMMENT`/`REQUEST_CHANGES` only, never `APPROVE`. Merging into protected branches requires a human.
7. **Isolated, disposable sandboxes.** Each task gets a Git worktree. Each run gets a non-root, resource-limited, network-restricted container with no credentials and no `.git` directory. Git operations run host-side in the trusted Executor.
8. **Reliable messaging.** Transactional outbox → BullMQ → lease-based run claiming with heartbeats → idempotent tools → dead-letter handling and escalation after repeated failure.
9. **Scoped memory.** Organization, project and task memory live in Postgres + pgvector, are retrieved by scope and token budget, and are mediated by NestJS, so an agent can never read another project's memory.
10. **Observable by construction.** OpenTelemetry traces span NestJS → Redis → Python → Executor. LLM calls go to Langfuse. Business metrics (success rates, review rejections, cost per project) come from Postgres, which is the source of truth.

## Approval request

The Product Owner is asked to:

1. **Approve or amend the architecture** in documents 01–14.
2. **Decide the open questions** in [16-decisions.md § Unresolved decisions](16-decisions.md#unresolved-decisions). Each one has a recommendation. Five block Milestone 1:
   - **U-03** Host environment (Windows + Docker Desktop/WSL2 vs. a dedicated Linux host)
   - **U-07** ORM / migration tool
   - **U-08** Dashboard authentication method
   - **U-12** Python ↔ BullMQ consumption approach (to be confirmed by a spike in M1)
   - **U-19** Single-user vs. multi-user

   **U-01** (LLM provider and default models) and **U-02** (embedding model) block Milestone 2.
3. **Approve the milestone plan** in [15-milestones.md](15-milestones.md), including the proposed *walking skeleton* in M1.

Once approved, implementation starts with Milestone 1 (Foundation). Nothing beyond this blueprint has been built.
