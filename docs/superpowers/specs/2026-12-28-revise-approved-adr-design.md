# Revise an approved ADR (IN-128)

## Why

The PO approved ADR-002 "Fastify for apps/api and apps/mock-ads" for Ledgerwatch. That was a mistake: the requirements fix
Express. An approved ADR is final today. Nothing can replace it, and 11 tasks the Tech Lead wrote from it (3 more say
Node 22, not 24) cannot be corrected. The PO needs a way to revise an approved decision that stays inside the platform's
rules: the agent proposes, the PO approves, and the audit log records every change.

## Goals

- On an approved, still-active ADR, the PO (owner) writes a note and asks for a revision.
- The Tech Lead writes one replacement ADR and the changes it needs in the tasks that have not started.
- The PO approves or rejects the replacement, seeing the ADR and each task's before → after.
- Approved: the old ADR becomes `superseded`, the new one `active`, and the task changes apply to tasks that still have
  not started. Tasks that started in the meantime are left alone and listed in the audit entry.
- Rejected: nothing changes; the old ADR stays active, and the PO can ask again with another note.
- While a revision runs or awaits the PO, no task becomes READY (as for any pending architecture decision).

## Non-goals

- Changing tasks that have started (ASSIGNED or later): their work is on a branch. The PO cancels or reworks those.
- Adding or removing tasks, or changing dependencies. A revision rewrites the text of existing tasks only.
- Revising the architecture overview or the plan.

## Approaches

1. **A dedicated TL purpose, `adr_revision`** (chosen). The TL is given the old ADR, the PO's note and the tasks that
   have not started, and returns `AdrRevision`: one ADR and a list of task changes. A single run (~$1), and a single
   approval that shows the PO exactly what changes.
2. Reuse the `architecture` purpose with feedback. It regenerates the whole proposal, every ADR comes back for
   approval, and it cannot change tasks. Rejected: ten approvals to fix one decision, and the tasks stay wrong.
3. Supersede the ADR, then rerun the breakdown of the stories affected. Breakdowns refuse a story that has tasks, and
   deleting tasks loses their identity and links. Rejected.

## Design

**API.** `POST /api/v1/approvals/{id}/revise` `{ note }` (owner, 1-2000 characters). The approval must be an approved
`architecture` approval of a `memory_document` whose document is an `active` ADR. 409 `REVISION_IN_PROGRESS` when an
unfinished revision run or a pending revision approval already exists for that document; 409 `POLICY_DENIED` when the
TL is disabled. Answers 202 `{ runId }`. Audit `adr.revision_requested`.

**Run input** (`tech-lead`, purpose `adr_revision`, idempotency `adr_revision:<docId>:<n>`): `context`, `adr`
`{ documentId, title, bodyMd }`, `feedback` (the note), and `tasks`: every project task of kind `task` in CREATED,
PLANNING or READY, as `{ id, key, title, objective, acceptanceCriteria: string[] }`, in key order.

**Output `AdrRevision@1`**: `{ adr: { title, context, decision, alternatives[], consequences[] },
taskChanges: [{ taskId, title, objective, acceptanceCriteria[] (1+), reason }] }`. Each `taskId` must be one of the
input tasks, at most once. An invalid output is retried up to `PLAN_MAX_ATTEMPTS`, then audited
`adr.revision_failed` (the PO can ask again).

**On completion.** A proposed ADR document (title `ADR: <title>`) and a pending `architecture` approval whose details
are `{ revision: { supersedesDocumentId, approvalId (the old one), runId, feedback, adr, taskChanges[] with each
task's key and its current title, objective and criteria as "before" } }`. No `planId`/`runId` at the top level, so
the first-architecture hooks ignore it.

**On decision.** Approved: the new document's `supersedes_id` is the old one, old → `superseded`, new → `active`; each
task change applies if the task is still CREATED, PLANNING or READY: title, description (objective),
`spec.objective`, criteria replaced (`AC-1..n`), version + 1; audit `task.amended` per task and `adr.revised` with
applied and skipped ids. Rejected: the new document → `archived`. Readiness is re-evaluated either way.

**Readiness.** "Architecture is being revised" now counts unfinished `adr_revision` runs as well as `architecture`
runs.

**Agent.** `tech-lead` 1.1.0: purpose `adr_revision: outputs/AdrRevision@1`, and a prompt section on revising.
The runtime's memory query for the purpose is the ADR title and the note.

**Dashboard.** An approved ADR whose document is active shows "Revise this decision" (a note and a button). A revision
approval shows the PO's note and a before → after list of the task changes above the decision form.

## Left to the builder

Names of helpers and files; where the route lives (the planning module, which owns the TL runs).
