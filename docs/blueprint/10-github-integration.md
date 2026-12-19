# 10 — GitHub App Integration Design

## 1. Why a GitHub App

| Need | GitHub App | PAT (classic / fine-grained) | Deploy keys |
|---|---|---|---|
| Not tied to a person's account | ✔ | ✘ | ✔ |
| Short-lived tokens (1 h) | ✔ | ✘ (long-lived) | ✘ |
| Downscope per token (repos + permissions) | ✔ | ✘ | per repo only, git only |
| PR/API operations | ✔ | ✔ | ✘ |
| Webhooks built in | ✔ | ✘ | ✘ |
| Distinct bot identity in history | ✔ (`app[bot]`) | ✘ | ✘ |

## 2. App registration (minimum permissions)

| Permission | Level | Used for |
|---|---|---|
| Metadata | Read | Required baseline |
| Contents | Read & write | Clone/fetch, push task branches |
| Pull requests | Read & write | Create/update PRs, fetch diffs, post review comments |
| Checks | Read | CI status for reviewer/QA evidence |
| Commit statuses | Read | Legacy CI status |
| Issues | Read (optional) | Linking issues as requirement sources (later) |
| **Workflows** | **None** | Deliberate: pushes that modify `.github/workflows/*` are rejected by GitHub. This structurally prevents agents from changing CI (and exfiltrating CI secrets) |
| **Administration** | **None** | The App cannot change branch protection or repo settings |

**Webhook events:** `installation`, `installation_repositories`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, `push`, `check_suite`, `check_run`, `status`.

## 3. Credential handling (token broker)

```mermaid
sequenceDiagram
    participant TG as ToolGateway (CP)
    participant TB as TokenBroker (CP, GithubModule)
    participant GH as GitHub API
    participant EX as Executor
    TG->>TB: need token(repo=X, perms={contents:write}, purpose=push, runId)
    TB->>TB: sign App JWT (RS256, private key from Docker secret, exp ≤ 10 min)
    TB->>GH: POST /app/installations/{id}/access_tokens {repository_ids:[X], permissions:{contents:write}}
    GH-->>TB: token (expires ≤ 1h)
    TB-->>TG: token (held in memory only)
    TG->>EX: push(workspace, branch, token)  -- over internal network
    EX->>EX: git push via credential helper reading token from an in-memory pipe
    EX-->>TG: remote SHA
    Note over EX: token never written to disk or logged; process env scrubbed
```

- Tokens are minted **per operation class** with the narrowest permission set: read-only for fetch and diff, `contents:write` for push, `pull_requests:write` for PR ops. They are cached in memory per (installation, repo, permission-set) until 5 minutes before expiry.
- The App private key exists only in the control-plane container (Docker secret, mode 0400). Rotation runbook: generate a new key in GitHub → deploy → verify → delete the old key.
- Tokens are **never** sent to the agent runtime or the dashboard, never stored in Postgres, and redacted from logs (pattern `ghs_*`).

## 4. Repository authorization (two gates)

1. **GitHub gate:** the PO installs the App on selected repositories.
2. **Aether gate:** the PO connects a repo to a project and **explicitly enables** it, configuring:
   - an execution profile (sandbox image, suites, install commands, egress allowlist)
   - sensitive paths
   - protected branches

On enable, the control plane reads branch protection / rulesets for the default branch. It **refuses to enable** a repo whose default branch lacks protection that (a) blocks direct pushes and (b) requires a PR review, unless the PO records an explicit override approval. The control plane re-verifies daily.

## 5. Branch policy

- Pattern: `^(feature|bugfix|infrastructure)/[A-Z][A-Z0-9]{1,9}-\d+-[a-z0-9]+(-[a-z0-9]+)*$`, max 80 characters, e.g. `feature/AE-142-add-invoice-export`.
- The prefix is derived from `tasks.type`. The description is slugified from the task title by the **platform**; the agent does not choose it.
- `git.push` checks:
  - the branch equals the workspace's branch
  - the branch is not in protected branches and is not the default branch
  - the push is never a force push (the executor uses `git push origin <branch>:<branch>` without `+`, and the remote SHA must be an ancestor; otherwise it returns `CONFLICT`)
  - the local SHA equals `expectedLocalSha`
- Rebases onto an updated base happen only through `:refresh`. By default this is a **merge** of the base into the task branch, so no history rewrite and no force push.

## 6. Commits and pull requests

**Commit identity:** author `Aether <Agent Display Name> <{app_id}+{app_slug}[bot]@users.noreply.github.com>`, committed through the executor with trailers:

```
feat(invoices): add CSV export endpoint

Aether-Task: AE-142
Aether-Run: 0193f2c1-…
Aether-Agent: backend-developer@1.0.0
```

**PR body**, rendered by the control plane from the `ImplementationReport` and platform data:

```markdown
## AE-142 — Add invoice CSV export
<!-- aether:task=AE-142 run=0193f2c1 agent=backend-developer@1.0.0 -->

### Objective
…
### Implementation summary
…
### Modified files
| File | Change | Purpose |
…
### Technical decisions
- …
### Tests executed
| Suite | Head SHA | Result | Evidence |
| unit | `a1b2c3d` | ✅ 142 passed, 0 failed | test-run 0193… |   ← looked up from test_runs, not from the agent
### Known limitations
- …
### Acceptance criteria
- [x] AC-1 … — evidence: `src/invoices/export.ts:40`, test `export.spec.ts`
- [ ] AC-3 … — partial: …

---
Generated by Aether Engineering. Merging requires Product Owner approval.
```

On each new push, the "Tests executed" table is regenerated from evidence for the new head SHA.

## 7. Review comments and approval semantics

- Reviewer findings are posted as a single GitHub review with inline comments. The event is `REQUEST_CHANGES` when blocking findings exist, and `COMMENT` otherwise.
- **The App never submits `APPROVE`.** Branch protection should require approval from a human (CODEOWNERS = PO). This makes GitHub itself enforce the human-merge rule even if Aether misbehaves.
- The Aether-internal review outcome (`APPROVED…`) is stored in `reviews`, bound to `head_sha`.

## 8. PR status synchronization (webhooks + reconciliation)

Aether runs on a local machine, so **GitHub cannot reach it directly.** There are two complementary mechanisms:

1. **Webhooks via a tunnel (optional, recommended):** a Cloudflare Tunnel or smee.io (dev) forwards **only** `/webhooks/github`. The endpoint verifies HMAC signatures, deduplicates by `X-GitHub-Delivery`, and processes asynchronously.
2. **Reconciliation poller (always on):** every 60s, for each open PR known to Aether, a conditional request (`If-None-Match` ETag) fetches the PR state, head SHA and check status. Unchanged polls with ETags do not consume rate limit. The poller makes the system correct even without webhooks, and webhooks only reduce latency.

| GitHub event | Aether reaction |
|---|---|
| `pull_request.synchronize` (new head SHA) | Mark previous reviews/QA/approvals for the old SHA `stale`; if the task was `REVIEW_APPROVED`/`QA_*`/`AWAITING_HUMAN_APPROVAL` → back to `IN_REVIEW` (new review run) |
| Push to a task branch **not** made by Aether | Treat as external change: flag on the task, stale all evidence, require re-review (PO may be editing; this is allowed but audited) |
| `pull_request.closed` merged=true | Verify `merge_commit` + that a valid merge approval exists for the merged head SHA → `MERGED` → `DONE` (or flag `MERGED_WITHOUT_AETHER_APPROVAL` audit event if the human merged on GitHub directly) |
| `pull_request.closed` merged=false | Task → `CANCELLED` or `REJECTED` (depending on who closed) with PO notification |
| `check_suite.completed` | Store CI evidence; failing CI blocks `REVIEW_APPROVED → QA` |
| `installation_repositories.removed` | Disable repo, pause tasks, notify |

## 9. Rate limits and resilience

- Use one GitHub client wrapper with: primary rate-limit tracking (`x-ratelimit-remaining`), secondary rate-limit backoff (`retry-after`), exponential backoff with jitter for 5xx, and a circuit breaker per installation.
- All mutating GitHub calls are idempotent at the Aether level:
  - PR creation checks for an existing PR for the head branch first.
  - Review posting is keyed by `review.id`, and the GitHub review id is stored.
