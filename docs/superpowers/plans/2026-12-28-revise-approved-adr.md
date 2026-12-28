# Revise an approved ADR Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The PO can revise an approved ADR; the TL proposes a replacement and the task text changes; approval applies both.

**Architecture:** A new TL purpose `adr_revision` with output `AdrRevision@1`; a planning-module policy starts it from
`POST /api/v1/approvals/{id}/revise`, turns its output into one pending `architecture` approval, and applies it on approval.

**Tech Stack:** NestJS + drizzle (control plane), JSON Schema contracts with TS/Pydantic codegen, React dashboard, vitest.

**Spec:** docs/superpowers/specs/2026-12-28-revise-approved-adr-design.md

## Global Constraints

- Owner only; note 1-2000 characters (the dashboard's NOTE_MAX).
- Changeable task statuses: CREATED, PLANNING, READY. Tasks of kind `task` only.
- Published agent versions are immutable: tech-lead becomes 1.1.0.
- Every change is audited; agents never apply changes themselves.

## Review Focus

1. A second "revise" while one is running or pending → 409, no second run.
2. A task that started between the proposal and the approval → skipped, not changed, listed in the audit.
3. A revision approval must not trigger the first-architecture hooks (no full architecture rerun on its rejection).
4. An output naming a task outside the input list, or twice → invalid, retried.
5. Revising a superseded ADR (already revised) → 409.

---

### Task 1: Contract and agent

**Files:** `packages/contracts/schemas/outputs.schema.json` (`$defs.AdrRevision`, registered as `outputs/AdrRevision@1`
like the others), fixture `packages/contracts/fixtures/outputs/AdrRevision.sample-shop.json`, regenerated bundles;
`agents/definitions/tech-lead.yaml` (1.1.0, purpose `adr_revision`); `agents/prompts/tech-lead.md` (a "Revising an
approved ADR" section); `services/agent-runtime/src/aether_runtime/memory/context.py` (`adr_revision` query: ADR title
+ feedback, cut by the client's QUERY_MAX).

- [ ] Failing tests: contracts fixture test accepts the sample and rejects an empty `acceptanceCriteria`; runtime
      `memory_query("adr_revision", ...)` returns title + feedback.
- [ ] Implement, run `pnpm --filter @aether/contracts codegen`, contracts tests and runtime tests green.
- [ ] Commit.

### Task 2: Control-plane policy

**Files:** create `apps/control-plane/src/planning/adr-revision.policy.ts` (service + hooks) and route in
`planning.module.ts` (`AdrRevisionController`, `@Controller('api/v1/approvals')`, `POST :id/revise`, owner);
`plan-runs.service.ts` gains `startAdrRevision`; `architecture.policy.ts` `onAdrDecided` returns early for
`details.revision`; `workflow/facts-loader.ts` counts `adr_revision` runs; `readiness.service.ts` promotes after an
`adr_revision` run completes; test `apps/control-plane/test/integration/adr-revision.test.ts`.

- [ ] Failing integration tests: (a) revise → one TL run with the ADR, note and only not-started tasks; second revise
      → 409; (b) completion → proposed doc + pending approval with before/after; READY blocked meanwhile; (c) approve →
      old superseded, new active with supersedes_id, task text and criteria changed, started task skipped; (d) reject →
      new archived, old active, no architecture run; (e) unknown taskId output → BREAKDOWN-style retry; (f) revise on
      a superseded or pending ADR → 409.
- [ ] Implement until green; full control-plane unit + integration suite green.
- [ ] Commit.

### Task 3: Dashboard

**Files:** `apps/dashboard/src/features/approvals/ReviseForm.tsx`, `RevisionReview.tsx`, `ApprovalPage.tsx`;
regenerated `src/api/schema.d.ts`; tests beside the existing approvals tests.

- [ ] Failing tests: an approved active ADR shows the form; a note is required; submit posts once and shows the run
      started; a revision approval lists task changes before → after.
- [ ] Implement; dashboard tests, lint, typecheck green. Commit.

### Task 4: Docs

- [ ] IMPLEMENTATION-NOTES IN-128 row; README approvals paragraph mentions revising. Commit.
