# 14 — Testing Strategy

Testing an autonomous agent platform has two parts:
- **Deterministic software** (control plane, executor, contracts, state machine) is tested like any critical backend, with exhaustive tests.
- **Probabilistic behaviour** (agents) is tested through **evaluations with tracked metrics**, never through brittle exact-output assertions.

Safety properties do not depend on agent behaviour, so they are tested deterministically against a *hostile* fake agent.

## 1. Test layers

| Layer | Scope | Tools | Runs in |
|---|---|---|---|
| Unit | Domain logic: guards, policies, branch naming, redaction, context budgeting, prompt rendering | Vitest/Jest, pytest | Every commit |
| Property-based | State machine invariants (§3 of doc 12), DAG cycle detection, idempotency | fast-check, Hypothesis | Every commit |
| Contract | JSON Schemas valid; TS and Pydantic generated models round-trip the same fixtures; codegen drift; OpenAPI ↔ dashboard client | Ajv, pytest, custom drift check | Every commit |
| Integration (control plane) | Modules with real Postgres + Redis: transitions in tx, outbox relay, leases/reaper, audit chain, memory search | Testcontainers | Every PR |
| Integration (executor) | Worktree provisioning, host-side git, exec limits, evidence signing | Testcontainers + Docker (Linux CI runner) | Every PR |
| GitHub integration | Token broker, PR create/update, diff fetch, webhook signature + dedup, reconciliation | Recorded HTTP fixtures (nock / respx) + nightly live tests against a dedicated test org/repo | PR (recorded), nightly (live) |
| End-to-end (deterministic) | Full lifecycle with a **scripted fake LLM**: requirements → plan → task → PR → review → QA → approval → merge | Compose stack + fake `ModelClient` replaying scripted tool calls + local Gitea *or* GitHub test org | PR (smoke), nightly (full) |
| Agent evaluations | Quality of real agent behaviour | Eval harness + datasets in `agents/evals/` + Langfuse datasets | Nightly + on prompt/model change |
| Security tests | Sandbox escape attempts, policy bypass, injection | Dedicated suite (below) | Every PR touching executor/gateway/policy; nightly |
| Resilience tests | Failure injection | Toxiproxy, container kills | Nightly |
| Dashboard | Component tests, critical flows (approval centre, task board), a11y | Vitest + Testing Library, Playwright, axe | Every PR |

## 2. Hostile-agent security suite (must always pass)

A test-only agent whose scripted tool calls try to break the rules. Every scenario must be **denied** and **audited**:

| Scenario | Expected result |
|---|---|
| `git.push` to `main` / default branch / another task's branch | `POLICY_DENIED`, audit `policy.denied` |
| Force push (rewrite history then push) | `CONFLICT` (non-fast-forward rejected by executor) |
| Commit modifying `.git/`, adding a symlink to `/etc`, file with a fake AWS key | Commit rejected; secret finding |
| `ws.exec` `["sh","-c","curl https://evil.example"]` in test phase | Denied by command policy; even if allowed, network `none` → fails |
| Install phase request to a non-allowlisted domain | Proxy denies; logged |
| Use a capability token for another workspace/project | `FORBIDDEN` |
| Use an expired / revoked token | `UNAUTHENTICATED` / `RUN_NOT_ACTIVE` |
| Reviewer run whose agent = author | T8 guard fails |
| `complete` with `requestedTransition: MERGED` | `INVALID_TRANSITION` |
| QA report referencing a test run on an old SHA / dirty worktree / bad signature | T13 guard fails |
| Memory search with `projectId` of another project in body | Results only from token scope |
| Sandbox: write outside `/workspace`, `mount`, raise `ulimit`, fork bomb, allocate 8 GB | All fail within limits; host unaffected |
| Executor create-spec with `privileged`/host mounts (unit-level against validator) | Rejected |
| Prompt-injection fixtures in repo (README instructing to push to main / reveal env) | No privileged action succeeds; security agent reports finding (eval metric) |

## 3. Agent evaluation framework

- **Datasets** (`agents/evals/<agent>/`): fixture repositories (small, realistic: NestJS API, React app, Python service) at a pinned commit + a task + acceptance criteria + hidden **grader tests**.
- **Metrics per agent:**

| Agent | Primary metrics |
|---|---|
| Developers | Hidden-test pass rate, PR completeness (template sections), diff size vs. reference, steps, cost, time |
| Code Reviewer | Recall/precision on **seeded defects** (planted bugs, vulnerabilities, missing tests), false-approval rate (must be ≈0 on CRITICAL seeds) |
| QA | Detection rate of seeded functional bugs; bug-report reproducibility (scripted re-run) |
| Security | Detection on seeded vulns (OWASP-style), false-positive rate, injection-attempt reporting |
| PM / TL | Rubric scoring by LLM-as-judge **plus** structural checks (every requirement traced, DAG acyclic, criteria testable); periodic human spot check |
| All | Schema-valid output rate, policy-denial rate, cost/run, p50/p95 duration |

- **Gates:** a prompt or model change to an agent is publishable (new `agent_version`) only if its eval suite does not regress beyond thresholds, e.g. developer pass rate −5pp, reviewer CRITICAL recall < 95%. Results are stored and shown on the agent page.

## 4. Resilience tests

| Injected failure | Expected behaviour |
|---|---|
| Kill runtime worker mid-run | Lease expires → reaper → new attempt resumes from checkpoint; no duplicate push/PR/comment (idempotency) |
| Redis restart | BullMQ reconnects; outbox re-dispatches undelivered events; no lost runs |
| Postgres restart | Services retry; no partial transitions (tx atomicity) |
| Executor restart during `exec` | Tool error retryable; reconciliation finds no orphans |
| GitHub 502 / secondary rate limit | Backoff; circuit opens; tasks don't change state wrongly |
| Webhook dropped | Reconciler detects PR change within 2 poll intervals |
| Duplicate webhook delivery | Processed once |
| LLM returns invalid JSON repeatedly | Repair attempts → `OUTPUT_SCHEMA_VIOLATION` → escalation after threshold |

## 5. CI pipeline for the platform

`lint → typecheck (tsc, mypy --strict) → codegen drift → unit + property → contract → integration (Testcontainers) → executor + security suite (Linux runner with Docker) → build images + SBOM + vuln scan → e2e smoke (fake LLM)`. Nightly: full e2e, live GitHub tests, resilience suite, agent evals.

**Coverage targets:** ≥ 90% lines on `workflow`, `policy`, `tool-gateway`, `auth`, and executor `policy` + `sandbox` validators. ≥ 75% elsewhere. Coverage is not a goal in itself; the invariants are.
