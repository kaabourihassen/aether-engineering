# 09 — API Endpoint Specifications

## 1. API surfaces

| Surface | Base path | Callers | Auth |
|---|---|---|---|
| Public API | `/api/v1` | Dashboard (PO) | Session cookie (`HttpOnly`, `SameSite=Strict`) + CSRF header; TOTP step-up for sensitive approvals |
| Realtime | `/api/v1/stream/*` (SSE) | Dashboard | Session cookie |
| Internal API | `/internal/v1` | agent-runtime, executor | Service token (bootstrap) → run capability token (per run) |
| Webhooks | `/webhooks/github` | GitHub | HMAC `X-Hub-Signature-256` |
| Executor API | `executor:/v1` | agent-runtime (capability token), control-plane (`/v1/admin`, service token) | as noted |

**Conventions:**
- JSON with camelCase fields.
- Errors are `application/problem+json` with a `code`.
- Pagination is a `?cursor=&limit=` cursor.
- Filtering uses explicit query params.
- `Idempotency-Key` is required on POSTs that create side effects.
- `If-Match: <version>` is required on task transitions and settings updates (`412` on mismatch).
- OpenAPI 3.1 is published at `/api/v1/openapi.json` (disabled outside dev unless authenticated).

## 2. Public API (`/api/v1`)

### Auth & users
| Method | Path | Purpose |
|---|---|---|
| POST | `/auth/login` | Email + password (+ TOTP if enrolled) → session |
| POST | `/auth/logout` | Revoke session |
| GET | `/auth/me` | Current user, role |
| POST | `/auth/totp/enroll`, `/auth/totp/verify` | MFA enrolment |
| GET/POST/PATCH | `/users`, `/users/{id}` | Owner-only user management |

### Organization & agents
| Method | Path | Purpose |
|---|---|---|
| GET | `/overview` | Org KPIs: active tasks by state, running agents, pending approvals, spend MTD, blocked tasks |
| GET | `/agents` | Registry with status, active version, current load, success rate |
| GET | `/agents/{key}` | Definition, tools, limits, prompt (rendered constitution + agent prompt), version history |
| PATCH | `/agents/{key}` | Enable/disable (audited) |
| POST | `/agents/{key}/versions/{version}:activate` | Activate a published version (REQUIRES owner) |
| GET | `/agents/{key}/runs` | Run history for an agent |

### Projects, requirements, repositories
| Method | Path | Purpose |
|---|---|---|
| GET/POST | `/projects` | List / create |
| GET/PATCH | `/projects/{id}` | Detail / update settings, budgets |
| POST | `/projects/{id}:pause`, `:resume` | Pause all agent execution for project (directive to running runs) |
| GET/POST | `/projects/{id}/requirements` | List revisions / create draft |
| POST | `/projects/{id}/requirements/{rev}:submit` | Submit → triggers PM analysis |
| GET | `/github/installations` | Installations visible to the App |
| GET | `/github/installations/{id}/repositories` | Discoverable repos |
| POST | `/projects/{id}/repositories` | Connect repo (creates disabled record) |
| PATCH | `/repositories/{id}` | Execution profile, sensitive paths, protected branches |
| POST | `/repositories/{id}:enable`, `:disable` | Explicit enablement (checks branch protection) |
| POST | `/repositories/{id}:verify` | Re-check access + branch protection |

### Tasks & workflow
| Method | Path | Purpose |
|---|---|---|
| GET | `/projects/{id}/tasks` | Board query: `status`, `kind`, `role`, `parent`, `q` |
| POST | `/projects/{id}/tasks` | PO creates task manually |
| GET | `/tasks/{id}` | Detail incl. criteria, deps, assignment, PR, latest reviews/QA, workspace |
| PATCH | `/tasks/{id}` | Edit title/description/priority/criteria (allowed states only) |
| GET | `/tasks/{id}/transitions` | State history with actor + evidence |
| POST | `/tasks/{id}/transitions` | Human transition, e.g. `CANCELLED`, unblock (`{to, reason}`; `If-Match`) |
| GET | `/tasks/{id}/timeline` | Merged feed: transitions, runs, handoffs, PR events, approvals |
| POST/DELETE | `/tasks/{id}/dependencies` | Manage deps (cycle check) |
| POST | `/tasks/{id}:retry` | Resume an escalated/BLOCKED task (creates approval record) |

### Runs (live execution)
| Method | Path | Purpose |
|---|---|---|
| GET | `/runs` | Filter by project/agent/status |
| GET | `/runs/{id}` | Run detail: spec, usage, result, error |
| GET | `/runs/{id}/events` | Paginated events (LLM calls, tool calls, messages) |
| GET | `/runs/{id}/tool-calls/{toolCallId}` | Full tool input/output (redacted) |
| POST | `/runs/{id}:pause`, `:resume`, `:cancel` | Directives (audited) |

### Pull requests, reviews, quality
| Method | Path | Purpose |
|---|---|---|
| GET | `/projects/{id}/pull-requests` | PR list with state, head SHA, review/QA/security status |
| GET | `/pull-requests/{id}` | Detail incl. evidence chain for the current head SHA |
| GET | `/pull-requests/{id}/diff` | Proxied diff (cached) |
| GET | `/pull-requests/{id}/reviews` | Reviews + findings |
| PATCH | `/review-findings/{id}` | PO marks `accepted_risk` (audited; may require MFA for HIGH+) |
| GET | `/tasks/{id}/qa-reports`, `/qa-reports/{id}` | QA reports, bug reports |
| GET | `/test-runs/{id}` | Test run + artifact links |
| GET | `/projects/{id}/security-findings` | Security findings |

### Approvals
| Method | Path | Purpose |
|---|---|---|
| GET | `/approvals` | Approval centre: `status=pending` by default |
| GET | `/approvals/{id}` | Full context: summary, diff stats, evidence, risk flags |
| POST | `/approvals/{id}:approve` | `{note, totpCode?}`; merge approvals validate `bound_sha == PR head` |
| POST | `/approvals/{id}:reject` | `{note}` → workflow reaction (e.g., back to CHANGES_REQUESTED) |

### Releases, artifacts, audit, metrics, settings
| Method | Path | Purpose |
|---|---|---|
| GET/POST | `/projects/{id}/releases` | List / request release preparation (activates Release Manager) |
| GET | `/releases/{id}` | Notes, plan, readiness |
| GET | `/artifacts/{id}` | Metadata; `/artifacts/{id}/content` streams redacted content |
| GET | `/audit-events` | Filter by project/actor/action/subject/time; `:verify` endpoint to check chain |
| GET | `/metrics/agents` | Success rate, avg duration, cost per agent (time range) |
| GET | `/metrics/projects/{id}` | Completion rate, review rejection rate, QA failure rate, cost, blocked tasks |
| GET | `/metrics/costs` | Spend by project/agent/model/day |
| GET | `/dead-letters`, POST `/dead-letters/{id}:retry`, `:resolve` | DLQ management |
| GET/PATCH | `/settings` | Model aliases, concurrency limits, model prices, egress allowlist defaults (never returns secrets; secret presence shown as booleans) |
| GET | `/health` | Aggregate health (DB, Redis, workers, executor, GitHub reachability) |

### Realtime (SSE)
| Path | Events |
|---|---|
| `/stream/org` | `task.transitioned`, `run.*`, `approval.*`, `pr.*` (org-wide, coalesced) |
| `/stream/projects/{id}` | Project-scoped domain events |
| `/stream/runs/{id}` | Live run events (node enter/exit, assistant messages, tool start/finish, usage ticks) |

SSE supports `Last-Event-ID` resume from the outbox sequence. **Rationale for SSE over WebSocket:** traffic is server→client, commands are ordinary REST calls, SSE works through proxies, and it reconnects automatically.

## 3. Internal API (`/internal/v1`)

| Method | Path | Caller | Purpose |
|---|---|---|---|
| GET | `/.well-known/jwks.json` | executor, runtime | Public keys for capability tokens |
| POST | `/workers/heartbeat` | runtime, executor | Worker registry (capacity, version) |
| POST | `/runs/{id}/claim` | runtime | Lease run → `ClaimResponse` |
| POST | `/runs/{id}/heartbeat` | runtime | Extend lease → directive |
| POST | `/runs/{id}/events` | runtime | Batched `RunEvent`s |
| POST | `/runs/{id}/complete` | runtime | `AgentRunResult` (validated, applies workflow) |
| POST | `/runs/{id}/fail` | runtime | Infra failure report (job will retry) |
| POST | `/tools/{tool}:invoke` | runtime | Privileged tool gateway |
| POST | `/memory/search` | runtime | `{query, queryEmbedding, kinds?, k}`; scope from token |
| POST | `/memory/chunks` | runtime (indexer, service token) | Upsert chunks for a document from a `memory-index` job |
| GET | `/context/tasks/{id}` | runtime | Task bundle: criteria, deps, handoffs, open findings, bug reports |
| POST | `/evidence/test-runs` | executor | Signed `TestRunRecord` + artifacts |
| POST | `/evidence/scanner-runs` | executor | Scanner outputs |
| POST | `/artifacts` | runtime, executor | Upload artifact (size-limited, redaction applied) |
| GET | `/revocations` | executor | Revoked run IDs since cursor |

## 4. Executor API

| Method | Path | Caller | Purpose |
|---|---|---|---|
| POST | `/v1/admin/workspaces` | control-plane | Provision: `{workspaceId, repo, mirrorUrl, baseRef, branch, mode, sandboxProfile}` (idempotent) |
| POST | `/v1/admin/workspaces/{id}:push` | control-plane | `{branch, token (ephemeral), expectedLocalSha}` |
| POST | `/v1/admin/workspaces/{id}:refresh` | control-plane | Fetch + rebase/merge base (policy-controlled) |
| DELETE | `/v1/admin/workspaces/{id}` | control-plane | Teardown (container + worktree + prune) |
| GET | `/v1/admin/workspaces` | control-plane | Reconciliation listing |
| POST | `/v1/workspaces/{id}/files:read`, `:write`, `:patch`, `:list`, `:search` | runtime | File tools |
| POST | `/v1/workspaces/{id}/exec` | runtime | Command in sandbox |
| POST | `/v1/workspaces/{id}/git:status`, `git:diff`, `git:commit` | runtime | Host-side git |
| POST | `/v1/workspaces/{id}/qa:run-suite` | runtime | Run named suite → TestRunRecord |
| POST | `/v1/workspaces/{id}/security:scan` | runtime | Run scanners |
| GET | `/v1/health` | control-plane | Docker reachability, disk, running sandboxes |

## 5. Webhooks

`POST /webhooks/github`:
1. Verify HMAC-SHA256 (constant-time compare) → `401` if invalid. The attempt is logged and the payload is not stored.
2. `INSERT … ON CONFLICT (delivery_id) DO NOTHING` (dedup).
3. Enqueue `github-events {deliveryId}` and respond `202` in < 1s. Processing happens asynchronously.

## 6. Error codes (stable)

`UNAUTHENTICATED · FORBIDDEN · NOT_FOUND · VALIDATION_FAILED · CONTRACT_VIOLATION · INVALID_TRANSITION · GUARD_FAILED (with failing guard names) · VERSION_CONFLICT · IDEMPOTENCY_KEY_REUSED · POLICY_DENIED · APPROVAL_REQUIRED · APPROVAL_STALE (SHA changed) · RUN_NOT_ACTIVE · LEASE_LOST · BUDGET_EXCEEDED · RATE_LIMITED · UPSTREAM_GITHUB · UPSTREAM_EXECUTOR`
