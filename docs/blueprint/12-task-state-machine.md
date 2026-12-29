# 12 — Task State Machine

The machine applies to tasks of `kind = 'task'`. Epics and stories use a derived status (`PLANNED → IN_PROGRESS → DONE`), computed from their children, plus their own plan-approval state.

## 1. Diagram

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> PLANNING
    PLANNING --> READY
    READY --> ASSIGNED
    ASSIGNED --> IN_PROGRESS
    IN_PROGRESS --> IMPLEMENTATION_COMPLETE
    IMPLEMENTATION_COMPLETE --> PR_OPEN
    PR_OPEN --> IN_REVIEW
    IN_REVIEW --> REVIEW_APPROVED
    IN_REVIEW --> CHANGES_REQUESTED
    IN_REVIEW --> REJECTED
    CHANGES_REQUESTED --> IN_PROGRESS
    REVIEW_APPROVED --> QA_IN_PROGRESS
    QA_IN_PROGRESS --> QA_PASSED
    QA_IN_PROGRESS --> QA_FAILED
    QA_FAILED --> IN_PROGRESS
    QA_PASSED --> AWAITING_HUMAN_APPROVAL
    AWAITING_HUMAN_APPROVAL --> MERGED
    AWAITING_HUMAN_APPROVAL --> CHANGES_REQUESTED: PO rejects
    MERGED --> DONE
    DONE --> [*]

    REVIEW_APPROVED --> IN_REVIEW: new head SHA
    QA_IN_PROGRESS --> IN_REVIEW: new head SHA
    QA_PASSED --> IN_REVIEW: new head SHA
    AWAITING_HUMAN_APPROVAL --> IN_REVIEW: new head SHA

    note right of BLOCKED
      Any non-terminal state → BLOCKED
      BLOCKED → status_before_block (on unblock)
      Any non-terminal state → CANCELLED (human)
      Any active state → FAILED (retries exhausted)
    end note
```

**Terminal states:** `DONE`, `REJECTED`, `CANCELLED`. `FAILED` is terminal for automation, but the PO can re-open it to `READY` through an approval.

## 2. Transition table

Actor classes:
- `PO`: human owner.
- `PM`, `TL`: management agents.
- `DEV`: the task's assigned author agent.
- `REV`: code-reviewer.
- `QA`: qa-engineer.
- `SEC`: security-engineer.
- `SYS`: platform components (workflow policy, scheduler, github-sync, reaper).

| # | From → To | Actor | Guards (all must pass; evaluated from DB state) | Evidence recorded | Effects |
|---|---|---|---|---|---|
| T1 | CREATED → PLANNING | SYS, PM, TL | task has parent story with approved plan, or created by PO | plan approval id | — |
| T2 | PLANNING → READY | TL, PO | ≥1 acceptance criterion; `required_role` set; repository set & enabled; all `depends_on` tasks in {MERGED, DONE}; no pending scope-change approval | criteria ids | Scheduler notified |
| T3 | READY → ASSIGNED | SYS (scheduler) | agent for role enabled; project not paused; budget available; concurrency slot | assignment id | Workspace provisioning job |
| T4 | ASSIGNED → IN_PROGRESS | SYS (on run claim) | workspace READY; run claimed by assigned author agent | run id, workspace id | — |
| T5 | IN_PROGRESS → IMPLEMENTATION_COMPLETE | DEV | actor = assigned author; branch has ≥1 commit ahead of base; worktree clean; **a test run with exit 0 on current head SHA exists** (all suites marked `required` in profile); ImplementationReport validated | commit sha, test run ids, report id | — |
| T6 | IMPLEMENTATION_COMPLETE → PR_OPEN | SYS (github-sync) | PR exists on GitHub for task branch → base, head SHA = local head | PR id, head sha | Review run (+ security run if sensitive paths) |
| T7 | PR_OPEN → IN_REVIEW | SYS | review run claimed by agent ≠ author | run id | — |
| T8 | IN_REVIEW → REVIEW_APPROVED | SYS (from REV result) | review outcome ∈ {APPROVED, APPROVED_WITH_COMMENTS}; `review.head_sha = PR.head_sha`; reviewer ≠ author; no open CRITICAL/HIGH blocking findings; if security review required: SEC verdict ∈ {PASS, PASS_WITH_FINDINGS} at same SHA; CI checks not failing | review id(s) | QA run |
| T9 | IN_REVIEW → CHANGES_REQUESTED | SYS (from REV/SEC result) | outcome CHANGES_REQUESTED or SEC BLOCK | review id, finding ids | `review_cycles++`; dev run with findings |
| T9C | IN_REVIEW → CHANGES_REQUESTED | SYS (from REV/SEC result) | T8's guards hold, but the reviews at the head leave open findings of MEDIUM or above (APPROVED_WITH_COMMENTS, PASS_WITH_FINDINGS; LOW and NIT go on to the merge approval, IN-142) and `comment_rounds < 2` (IN-140, PO decision 2026-12-28) | review id, finding ids | `comment_rounds++` (never escalates); dev run with the open findings; T8 is refused while T9C applies |
| T10 | IN_REVIEW → REJECTED | SYS (from REV) + **PO confirmation** | outcome REJECTED; PO confirms (approval) — otherwise treated as CHANGES_REQUESTED + TL escalation | review id, approval id | PR closed; TL notified to re-plan; workspace torn down (doc 11 §3, M3d) |
| T11 | CHANGES_REQUESTED → IN_PROGRESS | SYS | `review_cycles < 3`, else → BLOCKED(ESCALATED) | — | dev run (same author) |
| T12 | REVIEW_APPROVED → QA_IN_PROGRESS | SYS | QA run claimed | run id | — |
| T13 | QA_IN_PROGRESS → QA_PASSED | SYS (from QA result) | verdict PASSED; `qa.head_sha = PR.head_sha`; every acceptance criterion has a scenario with a **verified** test run (exit 0, same SHA, valid executor signature, not dirty) | qa report id, test run ids | Merge approval request (bound to head SHA) |
| T14 | QA_IN_PROGRESS → QA_FAILED | SYS (from QA result) | verdict FAILED with ≥1 bug report | qa report id, bug ids | `qa_cycles++` |
| T15 | QA_FAILED → IN_PROGRESS | SYS | `qa_cycles < 3`, else → BLOCKED(ESCALATED) | — | dev run with bug reports |
| T16 | QA_PASSED → AWAITING_HUMAN_APPROVAL | SYS | approval record created, status pending | approval id | Notify PO |
| T17 | AWAITING_HUMAN_APPROVAL → MERGED | SYS (github-sync) | GitHub reports PR merged; merged head SHA = approval `bound_sha`; approval status approved by a human user | approval id, merge sha | Workspace teardown; memory: task summary |
| T18 | AWAITING_HUMAN_APPROVAL → CHANGES_REQUESTED | PO | approval rejected with note | approval id | Dev run with PO note |
| T19 | MERGED → DONE | SYS | post-merge checks: default-branch CI not failing (if configured); release linkage recorded | — | Dependents re-evaluated for READY |
| T20 | {REVIEW_APPROVED, QA_*, QA_PASSED, AWAITING_HUMAN_APPROVAL} → IN_REVIEW | SYS (github-sync) | PR head SHA changed | new head sha | Old reviews/QA/approvals marked stale/superseded |
| T21 | any non-terminal → BLOCKED | any agent (escalate), SYS, PO | reason required | escalation id | `status_before_block` stored; running runs paused; PM + PO notified |
| T22 | BLOCKED → `status_before_block` | PO, PM (if reason ≠ ESCALATED) | blocking reason resolved (note); for ESCALATED: PO approval | approval id (ESCALATED) | Counters optionally reset by PO |
| T23 | any non-terminal → CANCELLED | PO (or PM with PO approval) | — | approval id if PM | Cancel runs, close PR (optional), teardown workspace |
| T24 | {ASSIGNED, IN_PROGRESS, IN_REVIEW, QA_IN_PROGRESS} → FAILED | SYS | run attempts for the step exhausted AND PO chose "fail" on the escalation (otherwise BLOCKED) | dead-letter / run ids | Notify |

## 3. Invariants (property-tested)

1. **No self-approval:** for every task reaching `REVIEW_APPROVED`, the review's agent ≠ the PR author agent.
2. **SHA consistency:** at `MERGED`, the merged SHA equals the SHA bound to the approved review, the QA report and the human approval.
3. **Human gate:** there is no path to `MERGED` without an `approvals` row with `kind='merge'`, `status='approved'` and `decided_by` set to a human user.
4. **Evidence:** `IMPLEMENTATION_COMPLETE` and `QA_PASSED` cannot be entered without executor-signed test runs for the current head.
5. **Single author:** at most one active author assignment per task, and only the author can request T5.
6. **Monotonic audit:** every row in `task_transitions` has a matching `audit.events` row written in the same transaction.

## 4. Concurrency and atomicity

- A transition is one DB transaction:
  1. lock the task row
  2. compare `version`
  3. evaluate guards
  4. insert `task_transitions`
  5. update `tasks`
  6. insert `audit.events`
  7. insert `outbox_events`
- Webhook-driven and agent-driven transitions can race (e.g. a new push arrives while a review completes). The version check makes the losing side retry. Re-evaluation then sees the new head SHA and the stale review is rejected by the T8 guard.

## 5. Merge mechanics (v1)

1. When the task reaches `AWAITING_HUMAN_APPROVAL`, the approval centre shows the PR, diff stats, the review, QA and security evidence, risk flags and cost.
2. The PO clicks **Approve** in Aether (TOTP step-up). The approval is bound to the head SHA.
3. The GitHub integration merges the PR at the approved SHA as soon as the PO approves (IN-143, PO request 2026-12-29), with a merge commit; GitHub refuses if the head moved. Where the repository's ruleset still requires a GitHub review the merge is refused and recorded (`pull_request.merge_refused`), and the PO merges on GitHub as before (the dashboard deep-links to the PR). A ruleset that no longer requires a review needs the PO's branch-protection override (doc 10, IN-75).
4. Aether observes the merge (T17). If a merge happens **without** a matching Aether approval (e.g. the PO merged directly), the task still moves to `MERGED`, and the audit log records `merge.unapproved_by_platform` for visibility.

A one-click "Approve & merge" from the dashboard using the PO's own GitHub user-to-server token is proposed for v2 (U-06).
