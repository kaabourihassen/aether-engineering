# 13 — Security & Permissions Model

## 1. Assets

| Asset | Where it lives | Impact if compromised |
|---|---|---|
| GitHub App private key | control-plane Docker secret | Full App access to all installed repos |
| Installation tokens (ephemeral) | control-plane memory; executor memory during push | Write to repo for ≤ 1h |
| LLM API keys | agent-runtime Docker secret | Cost abuse, data exposure to provider account |
| Source code of connected repos | mirrors/worktrees, LLM context, artifacts | IP leak |
| PO session / TOTP | browser, `user_sessions` | Approve merges, change settings |
| Audit log | `audit.events` | Loss of accountability |
| Capability-token signing key | control-plane secret | Forge agent permissions |

## 2. Threat model (STRIDE-style, prioritised)

| # | Threat | Vector | Primary controls |
|---|---|---|---|
| TH1 | **Prompt injection → malicious action** | Instructions hidden in repo files, issues, PR comments, dependency READMEs, tool output | Structural limits: capability tokens, tool gateway policy, no protected-branch push, no workflows permission, no APPROVE, human merge gate, network-less sandbox. The constitution treats content as data. Security agent flags injection attempts |
| TH2 | **Data exfiltration from sandbox** | Malicious dependency / test code phones home | `network: none` except the install and lock phases; both limited to the registry allowlist through a logged proxy; the lock phase runs only four fixed lockfile-update commands, each only for a tool the profile already installs with, so it adds no network a repository did not have (worktree config such as `.pnpmfile.cjs` or a build backend runs in both phases; such files trigger the security review) (IN-126); no credentials in sandbox |
| TH3 | **Sandbox escape** | Kernel/container exploit | Non-root, `cap_drop ALL`, `no-new-privileges`, seccomp/AppArmor, read-only rootfs, pids/mem/cpu limits, no Docker socket; gVisor option (U-05); executor create-spec validation |
| TH4 | **Docker API abuse** | Compromised executor | Socket proxy filtering; executor has no LLM and accepts no code; the executor's API inputs are typed, and runtime-facing endpoints cannot create containers with arbitrary specs |
| TH5 | **Self-approval / separation-of-duties bypass** | Agent claims approval or forges a reviewer result | Reviewer identity comes from the run record, not the payload; author ≠ reviewer guard; bot never posts APPROVE; GitHub branch protection requires human review |
| TH6 | **Forged evidence** | Agent reports "tests passed" | Evidence only from executor-signed test runs bound to head SHA; PR "Tests executed" table generated from DB |
| TH7 | **Credential leakage** | Secrets in commits, logs, LLM context, artifacts | gitleaks on staged diffs (blocks commit); log/trace/artifact redaction (token patterns, high-entropy strings, known secret values); secrets never in env of sandbox or runtime prompt; Langfuse masking |
| TH8 | **Webhook spoofing / replay** | Forged GitHub events | HMAC-SHA256 verification, delivery-id dedup, events only *trigger* reconciliation: state is re-read from the GitHub API before acting on merges |
| TH9 | **Dashboard attacks** | XSS (rendering agent/LLM/markdown output), CSRF, session theft | Strict CSP (no inline scripts), sanitised Markdown (DOMPurify, no raw HTML), `HttpOnly`/`SameSite=Strict` cookies, CSRF tokens, localhost binding, TOTP for approvals |
| TH10 | **Runaway cost / loops** | Agent loops, retry storms | Per-run step/token/cost limits, per-task and per-project budgets, retry caps + escalation, circuit breakers |
| TH11 | **Supply chain of the platform** | Compromised base images / packages | Pinned image digests, lockfiles, Renovate with human review, SBOM (syft) + vulnerability scan (grype/trivy) in CI |
| TH12 | **Audit tampering** | DB admin / compromised app | Append-only trigger, INSERT-only grants, hash chain verified nightly; optional periodic export of chain head to an external location |
| TH13 | **Cross-project leakage** | Agent retrieves another project's memory or workspace | Scope enforced from token claims (never from request body); workspace id bound in token; per-project caches |

## 3. Principals and authentication

| Principal | Authenticates with | Lifetime |
|---|---|---|
| Human user (PO) | Password (argon2id) + TOTP; session cookie | 12h idle / 7d absolute; step-up TOTP valid 10 min for approvals |
| agent-runtime service | Service token (random 256-bit, hashed in DB) from Docker secret | Until rotated |
| executor service | Service token | Until rotated |
| Agent run | Capability token (Ed25519 JWT) issued at claim, renewed by heartbeat | ≤ 15 min, revocable |
| GitHub → Aether | Webhook HMAC secret | Until rotated |
| Aether → GitHub | App JWT → installation token | 10 min / ≤ 1h |

## 4. Authorization model

Authorization is evaluated in three layers. All three must allow the call:

1. **Identity layer:** the token is valid and not revoked, and the run is in `CLAIMED`/`RUNNING`.
2. **Capability layer:** the tool is in the token's `tools`, the resource IDs (project, task, workspace, repo) match the token claims, and the agent definition grants the tool.
3. **Policy layer:** contextual rules evaluated by `PolicyModule`:
   - the task state allows the tool (e.g. no `git.push` while `IN_REVIEW`)
   - the branch and path rules hold
   - the action class is AUTONOMOUS, or a valid approval exists (REQUIRES_APPROVAL), or the call is rejected (PROHIBITED)
   - budget remains.

Every decision, allow or deny, is recorded in `tool_calls.policy_decision`. Denials are also written to `audit.events` (`policy.denied`).

**Human roles:**
- `owner`: everything, including approvals, settings and agent activation.
- `maintainer`: manage projects and tasks, but cannot approve merges or deployments.
- `viewer`: read-only.

## 5. Action classification

| Class | Rule | Examples |
|---|---|---|
| AUTONOMOUS | Allowed by policy without a human | Edit files in own worktree; run sandboxed commands; commit/push own task branch; open/update own PR; post review comments; create tasks within an approved plan |
| REQUIRES_APPROVAL | Allowed only with a valid, unexpired, SHA-/subject-bound approval by an `owner` | Requirements/plan/architecture/ADR acceptance; scope changes; adding egress domains; DB migrations flagged destructive; DevOps/infra PR merge; any merge to a protected branch; release; deployment; resuming an escalated task; accepting HIGH+ risk findings |
| PROHIBITED | No tool exists, or the gateway always rejects | Push to protected/default branch; force push; branch deletion other than own merged branch; GitHub APPROVE review; changing repo settings/branch protection; modifying `.github/workflows` via the App; reading secrets; modifying audit; disabling an agent's limits from within a run; executing on host |

An agent's confidence score, self-assessment or claimed urgency is **never** an input to authorization.

## 6. Secret management

- Secrets are files under `infra/compose/secrets/` (git-ignored), mounted as Docker secrets, and read through `*_FILE` env vars. Startup fails if a secret is missing or has group/world-readable permissions on Linux.
- Encryption at rest for DB-stored secrets (TOTP seeds): AES-256-GCM with a key-encryption key from a Docker secret.
- Distribution:

| Secret | control-plane | runtime | executor | sandbox | dashboard |
|---|---|---|---|---|---|
| GitHub App key, webhook secret | ● | – | – | – | – |
| Token signing key | ● | – (public key only) | – (public key only) | – | – |
| LLM keys | – | ● | – | – | – |
| DB credentials | ● (app role) | ● (checkpoint role only) | – | – | – |
| Executor HMAC key | – (verify key) | – | ● | – | – |

- Rotation runbooks are delivered in M7 for each secret.
- Optional upgrade path: SOPS-encrypted secret files or a local Vault. Not needed for single-host v1.

## 7. Data handling and privacy

- Repository code is sent to the configured LLM provider. The PO must accept this per project, recorded as an approval (`kind='sensitive_operation'`, `subject='llm_data_sharing'`). Projects can be pinned to a local model alias.
- Redaction runs before persistence on run events, tool outputs, artifacts and Langfuse traces.
- Retention (defaults, configurable; U-16):
  - run events and tool payloads: 90 days
  - artifacts: 90 days
  - audit: indefinite
  - LLM traces: 30 days.
