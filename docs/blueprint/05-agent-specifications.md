# 05 — Agent Specifications

## 1. Specification template

Every agent is defined in `agents/definitions/<key>.yaml`. The control plane loads these files into `agent_versions`, and the definition is immutable once a version is published.

```yaml
key: backend-developer
version: 1.0.0
display_name: Backend Developer
role_class: developer           # used by state-machine actor rules
identity:
  git_author_name: "Aether Backend Developer"
  github_marker: "aether:backend-developer"   # stamped in PR bodies/comments
prompt: prompts/backend-developer.md
model_policy: { primary: coding, fallback: reasoning-high }
limits: { max_steps: 80, max_cost_usd: 8, wall_clock_s: 5400 }
input_schema:  inputs/ImplementationTask@1
output_schema: outputs/ImplementationReport@1
tools: [memory.search, task.get, ws.read, ws.write, ws.exec, ws.git_status, ws.git_diff,
        ws.git_commit, qa.run_suite, git.push, github.pr.create, github.pr.update,
        handoff.create, escalate.raise]
activation:
  - on: task.assigned
    when: { task.required_role: backend }
concurrency: { max_per_project: 2 }
```

An agent's effective tool set for a run is the **intersection** of its definition and the policy for the current task state. For example, `git.push` is not granted while a task is `IN_REVIEW`.

## 2. Tool catalogue

| Tool | Executed by | Side effect | Notes |
|---|---|---|---|
| `memory.search` | control-plane | none | Scope forced to the run's project + task |
| `memory.propose` | control-plane | creates memory doc in `PROPOSED` | ADR-class entries need PO approval |
| `task.get` / `task.list` | control-plane | none | Project-scoped |
| `plan.submit` | control-plane | creates epics/stories/tasks in `CREATED`/`PLANNING` | PM, TL only; bound to approved requirements |
| `task.request_transition` | control-plane | transition (if guards pass) | Never bypasses guards |
| `handoff.create` | control-plane | handoff note in task memory | Structured |
| `escalate.raise` | control-plane | task → BLOCKED + notification | All agents |
| `ws.read` (`files.read/list/search`) | executor | none | Workspace-scoped; read-only workspaces for non-dev roles |
| `ws.write` (`files.write/apply_patch`) | executor | edits worktree | Path policy: no `.git`, no paths outside the worktree, no symlink escape |
| `ws.exec` | executor | runs command in sandbox | Command policy + timeout + no network unless install phase |
| `ws.git_status` / `ws.git_diff` | executor | none | Host-side git |
| `ws.git_commit` | executor | local commit on task branch | Adds trailers (task, run, agent) |
| `git.push` | control-plane → executor | pushes task branch | Branch-name policy, never protected, never force |
| `github.pr.create` / `update` | control-plane | PR on GitHub | Body rendered from template + report |
| `github.pr.get_diff` / `get_files` / `get_checks` | control-plane | none | Fetches the actual diff from GitHub at a specific head SHA |
| `github.review.post` | control-plane | review comments on PR | Events `COMMENT` / `REQUEST_CHANGES` only; never `APPROVE` |
| `review.submit` | control-plane | `reviews` + `review_findings` | Outcome bound to head SHA |
| `qa.run_suite` | executor | `test_runs` with captured evidence | Commands come from the repo execution profile, not from the agent |
| `qa.submit_report` / `bug.report` | control-plane | `qa_reports`, `bug_reports` | Must reference `test_run` IDs |
| `security.scan` | executor | `security_findings` raw scanner output | gitleaks, semgrep, osv-scanner (configurable) |
| `security.submit_report` | control-plane | security report | |
| `release.prepare` | control-plane | release candidate + notes draft | |
| `release.readiness` | control-plane | readiness report | Never deploys |

## 3. Permission matrix

`●` granted, `R` read-only variant, `–` not granted.

| Tool | PM | TL | BE | FE | AI | DevOps | Rev | QA | Sec | Rel |
|---|---|---|---|---|---|---|---|---|---|---|
| memory.search | ● | ● | ● | ● | ● | ● | ● | ● | ● | ● |
| memory.propose | ● | ● | – | – | ● | – | – | – | ● | – |
| task.get/list | ● | ● | ● | ● | ● | ● | ● | ● | ● | ● |
| plan.submit | ● | ● | – | – | – | – | – | – | – | – |
| task.request_transition | ● | ● | ● | ● | ● | ● | ● | ● | ● | ● |
| handoff.create / escalate.raise | ● | ● | ● | ● | ● | ● | ● | ● | ● | ● |
| ws.read | – | R | ● | ● | ● | ● | R | R | R | – |
| ws.write | – | – | ● | ● | ● | ● | – | – | – | – |
| ws.exec | – | – | ● | ● | ● | ● | – | ● | ● | – |
| ws.git_commit | – | – | ● | ● | ● | ● | – | – | – | – |
| git.push / github.pr.create/update | – | – | ● | ● | ● | ● | – | – | – | – |
| github.pr.get_diff/files/checks | ● | ● | ● | ● | ● | ● | ● | ● | ● | ● |
| github.review.post / review.submit | – | – | – | – | – | – | ● | – | ● (security comments only) | – |
| qa.run_suite | – | – | ● | ● | ● | ● | – | ● | – | – |
| qa.submit_report / bug.report | – | – | – | – | – | – | – | ● | – | – |
| security.scan / submit_report | – | – | – | – | – | – | – | – | ● | – |
| release.prepare / readiness | – | – | – | – | – | – | – | – | – | ● |

`task.request_transition` is further restricted per state by the actor rules in [12-task-state-machine.md](12-task-state-machine.md).

## 4. Activation rules (only required agents run)

| Trigger (domain event) | Condition | Agent activated |
|---|---|---|
| `requirements.submitted` | — | Project Manager (requirements analysis → `ProjectPlan`) |
| `plan.approved` | — | Tech Lead (architecture proposal + story → task breakdown) |
| `story.approved` | — | Tech Lead (implementation tasks with `required_role`) |
| `task.ready` | `required_role` ∈ {backend, frontend, ai, devops} | Matching developer agent |
| `pr.opened` / `pr.synchronized` | task in `PR_OPEN` / `CHANGES_REQUESTED` resolved | Code Reviewer |
| `pr.opened` | diff touches security-sensitive paths (auth, crypto, permissions, deps manifests, Dockerfiles, CI) or label `security` | Security Engineer (in parallel with the reviewer; blocks approval on CRITICAL/HIGH) |
| `review.approved` | — | QA Engineer |
| `qa.failed` | — | Original developer (with the bug report) |
| `task.blocked` / `run.escalated` / daily schedule | — | Project Manager (triage, progress report) |
| `release.requested` (PO) or milestone complete | — | Release Manager |

## 5. Agent cards

### 5.1 Project Manager (`project-manager`)
- **Mission:** turn approved requirements into a prioritised, dependency-ordered plan, then keep it moving.
- **Inputs:** requirement documents, project memory, task board state, run/escalation events.
- **Outputs:** `ProjectPlan` (epics, stories, acceptance criteria, priorities, dependencies, milestones); `ProgressReport`; `TriageDecision` (for blocked tasks).
- **Permissions:** planning tools only. No workspace write, no GitHub writes.
- **Must not:** override architecture, approve code, deploy, or mark tasks done (`DONE` is reachable only through the merge event).
- **Model tier:** `reasoning-high`. **Limits:** 40 steps, $3.

### 5.2 Tech Lead (`tech-lead`)
- **Mission:** own the architecture and break stories into well-specified implementation tasks.
- **Inputs:** `ProjectPlan`, read-only workspace on the default branch, project memory (ADRs).
- **Outputs:** `ArchitectureProposal` (components, API contracts, data models, ADR drafts); `TaskBreakdown` (tasks with `required_role`, files likely affected, contract references, test expectations); `ConflictResolution`.
- **Permissions:** read-only workspace, `plan.submit`, `memory.propose` (ADRs → PO approval).
- **Must not:** implement tasks, review PRs it designed as the sole reviewer, or ship major architectural changes without approval.
- **Model tier:** `reasoning-high`. **Limits:** 60 steps, $6.

### 5.3 Backend Developer (`backend-developer`)
- **Mission:** implement backend tasks with tests on a dedicated branch and open a complete PR.
- **Inputs:** `ImplementationTask` (task, criteria, contracts, related ADRs, prior review/QA feedback).
- **Outputs:** `ImplementationReport` (summary, files changed, decisions, test run IDs, limitations, criteria mapping) + PR.
- **Permissions:** full workspace on its task's worktree; push its task branch; create/update its PR.
- **Must not:** push to protected branches, touch `.github/workflows` (the GitHub App lacks the `workflows` permission, so such a push is rejected), modify unrelated modules without a Tech Lead handoff, or claim tests it did not run.
- **Model tier:** `coding`. **Limits:** 80 steps, $8.

### 5.4 Frontend Developer (`frontend-developer`)
Same contract as the Backend Developer, specialised for UI: component tests, accessibility checks (axe in tests where the repo supports it), API integration against contracts. Uses a `polyglot`/`node` sandbox profile. Must not change backend contracts; it requests changes from the Tech Lead through a handoff.

### 5.5 AI Engineer (`ai-engineer`)
Same developer contract, plus outputs `EvalReport` (dataset, metrics, latency, cost) when the task involves LLM features. Required to add evaluation datasets and human-approval hooks for any autonomous AI behaviour it introduces. Must not embed API keys and must use the project's configured secret mechanism.

### 5.6 DevOps Engineer (`devops-engineer`)
Same developer contract for Dockerfiles, Compose, CI and monitoring config. **Every DevOps PR is automatically classified `REQUIRES_APPROVAL` + security review**. Changes under `.github/workflows` cannot be pushed by the App (no `workflows` permission). The agent prepares them as a patch artifact and the PO applies them (see U-10).

### 5.7 Code Reviewer (`code-reviewer`)
- **Mission:** independent, evidence-based review of the **actual diff** at a specific head SHA.
- **Inputs:** PR metadata, diff from GitHub (`github.pr.get_diff`), acceptance criteria, ADRs, CI checks, test runs. The developer's report is supplied for context, labelled as an *unverified claim*.
- **Outputs:** `ReviewReport { outcome ∈ APPROVED | APPROVED_WITH_COMMENTS | CHANGES_REQUESTED | REJECTED, headSha, findings[] (severity, file, line, category, rationale, suggestion), criteriaAssessment[] }`.
- **Guard (platform-enforced):** reviewer agent identity ≠ author identity for the PR; any CRITICAL finding forces `CHANGES_REQUESTED` or `REJECTED`; `headSha` must equal the PR's current head.
- **Permissions:** read-only. Posts comments as `COMMENT`/`REQUEST_CHANGES` only.
- **Model tier:** `reasoning-high`. **Limits:** 50 steps, $5.

### 5.8 QA Engineer (`qa-engineer`)
- **Mission:** validate acceptance criteria against running code.
- **Outputs:** `QAReport { verdict ∈ PASSED | FAILED, scenarios[] (criterion → steps → expected → actual → testRunId), regressions[], bugReports[] }`.
- **Evidence rule:** each `PASSED` scenario must reference a `test_run` whose `head_sha` equals the PR head and whose `exit_code = 0`. The control plane verifies this. The QA agent may add test files only in a separate QA branch/handoff (see U-13); by default it runs the existing suites plus scenario scripts in the sandbox.
- **Permissions:** read-only workspace + `ws.exec` + `qa.run_suite`.

### 5.9 Security Engineer (`security-engineer`)
- **Mission:** find and explain vulnerabilities; block unsafe changes.
- **Outputs:** `SecurityReport { verdict ∈ PASS | PASS_WITH_FINDINGS | BLOCK, findings[] (CWE, severity, evidence, remediation), scannerRuns[] }`.
- **Rules:** scanner output is evidence; LLM analysis adds triage and context. A `BLOCK` or any unresolved CRITICAL/HIGH finding blocks `REVIEW_APPROVED`.
- **Permissions:** read-only workspace, `security.scan`, security comments on the PR.

### 5.10 Release Manager (`release-manager`)
- **Mission:** assemble releases from merged, approved work.
- **Outputs:** `ReleaseReadinessReport`, `ReleaseNotes`, `DeploymentPlan` (steps, rollback, verification).
- **Permissions:** read PRs/tasks, `release.prepare`, `release.readiness`. Can create a **draft** GitHub release (U-14).
- **Must not:** deploy or tag production releases without an approval record.
