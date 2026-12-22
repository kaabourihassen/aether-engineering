# M5d Approval Centre (SHA-bound merge approvals) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A task that passed QA asks the PO for a merge approval bound to its head SHA. The PO approves only with a fresh TOTP code, and only while that SHA is still the PR's head. A rejection sends the PO's note back to the same developer. GitHub's merge of the approved SHA ends the task (T17, T19). There is no path to `MERGED` without that human approval (M5 AC 6, AC 7). The PO can also triage a security finding (false positive or accepted risk), which is the only way a scanner finding is closed.

**Architecture:**
- **Control plane, request:** `MergeApprovalPolicy` (new, in `src/quality/`) consumes T13's `approvals.request_merge` effect. In one transaction it creates the `merge` approval bound to the PR head, with the evidence (review, QA, security, cost, risk flags), then runs T16.
- **Control plane, decision:** `ApprovalsService.decide` refuses a stale merge approval. An `approvalDecided` hook runs T18 on a rejection.
- **Control plane, merge:** T17 is the existing `PullRequestSyncService.onMerged`.
- **Control plane, triage:** `SecurityFindingsController` triages findings. A human triage carries forward to later scans of the same finding.

**Tech Stack:** NestJS, Drizzle and Postgres, fast-check.

**Spec:** `docs/blueprint/`:
- 15-milestones M5 (AC 6, AC 7);
- 12 T13, T16, T17, T18, T19, T20, §3 invariants 2 and 3, §5 merge mechanics;
- 10 §3 (step-up);
- 08 `approvals`, `security_findings`;
- 05 §5.9 (only a person closes a scanner finding).

## Global Constraints

- **Human gate:** there is no path to `MERGED` without an `approvals` row with `kind='merge'`, `status='approved'`, `decided_by` a human user, and `bound_sha` equal to the merged SHA (doc 12 §3).
- **Step-up:** merge decisions need TOTP: an enrolled user and a fresh code (`verifyStepUp`, doc 10 §3). An unenrolled PO gets 401 `MFA_REQUIRED`.
- **v1 merge mechanics (doc 12 §5):** the PO approves in Aether, then merges on GitHub. Aether never merges. A GitHub merge without a matching approval blocks the task: the M4 ruling `MERGED_WITHOUT_AETHER_APPROVAL` stands.
- Jobs decided inside a transaction leave through the outbox (IN-93). A refused move throws, so the savepoint rolls back.
- Never fabricate evidence: the approval's details are read from records, never written by an agent.

## Review Focus

1. **A merge approval for a head that is no longer the PR's head:** it must be impossible to approve, it must never satisfy T17, and the task must not be stranded waiting for it.
2. **Approval paths that are not a PO with a TOTP code:** an agent token, the runtime, a non-owner session, a missing code, a wrong code or an unenrolled user must never produce an approved merge approval.
3. **Replays and concurrency:** a replayed `approvals.request_merge` effect, or a restore (T22) into QA_PASSED, must create exactly one pending approval per head.
4. **Triage:** it must be refused for anyone but the owner, and needs TOTP for CRITICAL/HIGH. It must never reopen or close another repository's finding, and must not apply to a different rule or file.
5. **A rejection:** the developer must get the PO's note, and the next head must need a new review, QA and approval.

---

### Task 1: The merge approval request (T13 effect → T16)

**Files:**
- Create: `apps/control-plane/src/quality/merge-approval.policy.ts`. Register it in `quality.module.ts`; it needs `ApprovalsModule`'s `ApprovalsService`.
- Test: `apps/control-plane/test/integration/merge-approval.test.ts`, with a `qaPassed()` helper that drives a task through review and QA with the harness.

**Interfaces:**
- `onEffect('approvals.request_merge', {taskId})`. In one transaction:
  - lock the task; it must be QA_PASSED with an open PR;
  - if a pending merge approval bound to the PR head exists, run only T16;
  - otherwise `approvals.request(tx, {kind: 'merge', subjectType: 'task', subjectId, boundSha: pr.headSha, summary, details})`, then T16 with `approvalId`.
- `details`: `{pullRequest: {id, number, url, headSha}, review: {id, outcome}, qa: {id, verdict}, security: {id, outcome, openFindings} | null, costUsd, riskFlags: string[]}`.
  - `riskFlags`: the PR's `security_reasons`, `ci-failing`, and `open-security-findings` when open findings remain.
- A T22 restore into QA_PASSED re-enqueues the effect.

- [ ] Step 1: write the failing tests:
  - QA passing → one pending merge approval bound to the head, with the details above, and the task AWAITING_HUMAN_APPROVAL;
  - a replayed effect → still one approval;
  - a T22 restore into QA_PASSED → T16 with the same pending approval.
- [ ] Step 2: run; expected FAIL. Step 3: implement. Step 4: run with `reviews`, `qa` and `security`; expected PASS.
- [ ] Step 5: commit `feat(quality): a task that passed QA asks the PO for a merge approval bound to its head`.

### Task 2: Deciding a merge approval (TOTP, SHA-bound, T18, T17)

**Files:**
- Modify: `src/approvals/approvals.service.ts` (`decide`).
- Modify: `src/quality/merge-approval.policy.ts` (an `onApprovalDecided` hook).
- Modify: `src/development/development.policy.ts` (input `mergeRejection`).
- Test: `merge-approval.test.ts`.

**Interfaces:**
- **Approve, in the decide transaction:** the approval's `boundSha` must equal the open PR's head and the task must be AWAITING_HUMAN_APPROVAL. Otherwise the approval is superseded and the call fails 409 `STALE_APPROVAL`.
- **Reject:** T18 runs with the PO as actor, the reason being the note (required, 400 without one). The same developer's run gets `mergeRejection: {note, headSha}`. A completion on that head fails `NO_CHANGES_SINCE_REVIEW`.

- [ ] Step 1: write the failing tests (M5 AC 6):
  - approving without TOTP enrolled → 401 MFA_REQUIRED;
  - without a code → 401; with a wrong code → 401; with a valid code → approved with `mfa_verified`;
  - approved, then a new head (T20) → approval superseded, task IN_REVIEW; a merge of the new head on GitHub → BLOCKED `MERGED_WITHOUT_AETHER_APPROVAL`, never MERGED;
  - approving after the head moved but before T20 ran → 409 STALE_APPROVAL;
  - approved, then GitHub merges that SHA → MERGED, then DONE, with the approval id on the transition;
  - rejected with a note → CHANGES_REQUESTED → IN_PROGRESS, and the developer input carries the note.
- [ ] Step 2: run; expected FAIL. Step 3: implement. Step 4: run `merge-approval`, `approvals`, `github-sync`, `development`; expected PASS.
- [ ] Step 5: commit `feat(approvals): merge approvals need TOTP and the PR's current head; a rejection goes back to the developer`.

### Task 3: Human triage of security findings

**Files:**
- Create: `src/quality/security-findings.controller.ts`: `PATCH /api/v1/security-findings/{id}`, owner only, body `{status: 'false_positive'|'accepted_risk'|'open', note, totpCode?}`.
- Modify: `src/quality/security.policy.ts`: carry the triage forward.
- Modify: `src/openapi/responses.ts`.
- Test: `security.test.ts`.

**Interfaces:**
- **The PATCH:** a note is required. TOTP is required when the severity is CRITICAL or HIGH. The finding records `{triagedBy, triagedAt, note}` in `details.humanTriage`, and the action is audited as `security_finding.triaged`.
- **Carry-forward:** a later scanner finding with the same repository, scanner, `ruleId` and file as a human-triaged finding (latest triage wins) is stored with that status and `details.humanTriage.from`.

- [ ] Step 1: write the failing tests:
  - an agent token, a non-owner, no note → 401/403/400;
  - a HIGH without TOTP → 401;
  - the PO marks the seeded HIGH a false positive → the next head's scan of the same rule and file is stored false_positive and no longer blocks T8;
  - another rule in the same file still blocks.
- [ ] Step 2: run; expected FAIL. Step 3: implement. Step 4: run `security`; expected PASS.
- [ ] Step 5: commit `feat(security): the PO triages security findings, and the triage carries to later scans`.

### Task 4: No path to MERGED without a human approval (property test + e2e attempt)

**Files:**
- Modify: `test/unit/task-state-machine.property.test.ts`.
- Test: `merge-approval.test.ts`.

- [ ] Step 1: write the tests.
  - **Property:** for random facts and every actor, MERGED is decided only when the merge evidence says `approvedByHuman` and `mergedSha === approvalBoundSha`. Every other combination refuses T17.
  - **e2e attempt** on a QA-passed task:
    - `POST /tasks/{id}/transitions` to MERGED as PO → 409;
    - an agent's capability token on the decision routes → 401/403;
    - a merge on GitHub with the approval pending, or rejected, or superseded → BLOCKED, never MERGED;
    - a direct `UPDATE approvals SET status='approved'` with no decided_by → T17 refused;
    - only the PO-with-TOTP approval followed by the GitHub merge at that SHA reaches MERGED.
- [ ] Step 2: run. Where a test passes at once because the guard already exists, ledger it (the tests pin existing behaviour).
- [ ] Step 3: commit `test: no path to MERGED without a PO-approved, SHA-bound merge approval`.

### Task 5: Docs and verification

- [ ] Add IN-107 to IN-110 to `IMPLEMENTATION-NOTES.md`. Tick M5 AC 6 and AC 7. Add a README line.
- [ ] Run every check: lint, typecheck, codegen:check, test, Python, and the integration suite. Expected: all pass.
- [ ] Commit `docs: M5d approval centre`.
