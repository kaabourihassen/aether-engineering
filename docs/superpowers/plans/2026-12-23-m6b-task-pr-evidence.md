# M6b Task Timeline, Communication History and PR Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The PO can follow a task from creation to merge approval on one timeline, read what agents handed off and escalated, and inspect a pull request's evidence chain (review, security, QA, test runs, CI, approval) at its current head, with the review findings, QA reports and security findings behind it.

**Architecture:** Read-only routes over records that already exist (no migration): a `TimelineService` in the tasks module merges transitions, runs, handoffs/escalations, PR events, reviews, QA reports and approvals; a `QualityReadService` in the quality module serves PR list/detail (evidence chain), reviews with findings, QA reports, test runs and security findings. The dashboard gains a timeline on the task page, PR / QA report / test run pages, and three project tabs (Pull requests, Security, Communication).

**Tech Stack:** NestJS + Drizzle + zod DTOs (`src/openapi/responses.ts`, `ApiContract`), Vitest integration harness (`pr-harness.ts`), React + TanStack Query + MSW tests, `pnpm codegen`.

**Spec:** `docs/blueprint/15-milestones.md` M6 scope (task detail timeline, agent communication history, PR view with evidence chain, review findings, QA reports); `docs/blueprint/09-api-specification.md` §2 (Tasks & workflow, Pull requests/reviews/quality); `docs/blueprint/12-task-state-machine.md` (T13/T16 evidence); IN-116 (the M6 split).

## Global Constraints

- Every route is `@Auth('session')`, readable by every role (owner, maintainer, viewer); agent bearer tokens get 401.
- Responses are strict zod DTOs; never return `executor_signature`, artifact `storage_path`, PR `github_node_id`/`body_sha256`/`etag`/`checks_etag`/`github_updated_at`, or run `input`/`output` payloads in the new views.
- Agent-written text (summaries, rationales, handoff details, escalation questions, bug bodies) is shown in the dashboard as plain text (`white-space: pre-wrap`), never rendered Markdown or HTML.
- Unknown task/PR/QA report/test run/project id → 404 `NOT_FOUND`; a non-UUID id → 400.
- No migration; reads only. Nothing in M6b writes, so nothing new is audited.
- Files LF; commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- A PR whose head moved after its review/QA: the evidence chain must count only records at the current head (stale or old-head reviews/QA show as missing, never as satisfied). Test in Task 2.
- `agent_runs.handoffs`/`escalations` holding malformed or legacy entries (a string, an object missing `summary`): the timeline and communications skip them and still answer 200. Test in Task 1.
- Agent text containing `<script>`/`<img onerror>`/Markdown: shown literally on the timeline, PR and QA pages. Test in Task 4.
- A task with no pull request (`GET /tasks/{id}/pull-request` 404) or no QA reports: the task page shows "None." instead of an error alert. Test in Task 4.
- Several timeline events with the same timestamp (a transition and its run in one transaction): order is stable (at, then kind rank, then id). Test in Task 1.

---

### Task 1: Task timeline and communication history API

**Files:**
- Create: `apps/control-plane/src/tasks/timeline.service.ts`, `apps/control-plane/src/tasks/timeline.controller.ts`
- Modify: `apps/control-plane/src/tasks/tasks.module.ts` (register), `apps/control-plane/src/openapi/responses.ts`
- Create: `apps/control-plane/test/integration/quality-sim.ts` (move `qaPassed`/`awaitingApproval` out of `merge-approval.test.ts`, parametrised by the harness `h`; `merge-approval.test.ts` imports them)
- Test: `apps/control-plane/test/integration/task-timeline.test.ts`

**Interfaces:**
- Produces: `GET /api/v1/tasks/:id/timeline` → `TimelineResponse = { items: TimelineItem[] }`, where `TimelineItem = { id: string, at: ts, kind: 'transition'|'run'|'handoff'|'escalation'|'pull_request'|'commit'|'review'|'qa_report'|'approval_requested'|'approval_decided', actor: json|null, summary: string, details: json }`.
- Produces: `GET /api/v1/projects/:id/communications?kind=handoff|escalation` → `CommunicationsResponse = { items: CommunicationItem[] }`, `CommunicationItem = { id: string, at: ts, kind: 'handoff'|'escalation', runId, agentKey, taskId: id|null, taskKey: string|null, details: json }`, newest first, at most 200.
- Produces: `qaPassed(h)` and `awaitingApproval(h)` in `quality-sim.ts` returning `{ task, repo, workspace, runId, pr, reviewRun, qaRun }` (+ `approval`).

Item rules (`id` is `<kind>:<source id>[:<index>]`):
- `transition`: at `occurred_at`; actor = transition actor; summary `"<FROM> → <TO>"`; details `{ from, to, reason, evidence, runId }`.
- `run`: at `queued_at`; actor = `created_by`; summary `"<agentKey> · <purpose>"`; details `{ runId, agentKey, purpose, status, attempt, costUsd (number), finishedAt }`.
- `handoff` / `escalation`: one per valid array entry, at `finished_at ?? updated_at`; actor `{ type: 'agent', agentKey }`; handoff details `{ runId, toRole, taskId?, summary, details }`, summary = entry summary; escalation details `{ runId, severity, audience, question, context, options }`, summary = question. An entry is valid when it is an object whose required fields (contract `Handoff`: toRole, summary, details strings; `Escalation`: severity, audience, question, context) are strings; invalid entries are skipped.
- `pull_request`: `opened` at `created_at` and, when merged, `merged` at `merged_at`; summary `"PR #<n> opened"` / `"PR #<n> merged"`; details `{ pullRequestId, number, url, event, headSha, mergedSha }`.
- `commit`: from `pr_commits`, at `pushed_at`; summary `"Pushed <sha7>"`; details `{ pullRequestId, sha, runId }`.
- `review`: at `created_at`; summary `"<kind> review: <outcome>"`; details `{ reviewId, pullRequestId, kind, outcome, headSha, stale, summary }`.
- `qa_report`: at `created_at`; summary `"QA <verdict>"`; details `{ qaReportId, pullRequestId, verdict, headSha, stale, allCriteriaVerified }`.
- `approval_requested` (at `created_at`) and `approval_decided` (at `decided_at`, when set) for approvals with `subject_type='task' AND subject_id=task`; details `{ approvalId, kind, status, boundSha, decisionNote, mfaVerified }`; summary = approval summary / `"<kind> <status>"`.
- Order ascending by `at`, then kind rank in the order listed in the `kind` enum, then `id`. No cap (bounded by the cycle limits); ledger as a ruling.

- [ ] **Step 1: Move `qaPassed`/`awaitingApproval` into `quality-sim.ts`**; run `pnpm exec vitest run --project integration --no-file-parallelism test/integration/merge-approval.test.ts` (apps/control-plane). Expected: PASS unchanged.
- [ ] **Step 2: Write the failing tests** in `task-timeline.test.ts`:
  - `"the timeline of a task awaiting merge approval shows its whole history in order"`: `awaitingApproval(h)`, GET timeline → 200; kinds include, in this relative order, `transition` (CREATED → PLANNING first), `run` with `details.purpose==='implementation'`, `commit` with `details.sha===H`, `pull_request` with `details.event==='opened'`, `review` with `details.outcome==='APPROVED'`, `qa_report` with `details.verdict==='PASSED'`, `approval_requested` with `details.kind==='merge'`; `items` sorted by `at` (non-decreasing); every item has `id` unique.
  - `"handoffs and escalations appear on the timeline and in the project's communications; malformed entries are skipped"`: on the implementation run, `UPDATE agent_runs SET handoffs = '[{"toRole":"qa","summary":"ready for QA","details":"run npm test"}, "junk", {"toRole":"qa"}]', escalations = '[{"severity":"blocking","audience":"product-owner","question":"Which currency?","context":"EUR or USD","options":["EUR","USD"]}]'`; timeline has exactly one `handoff` (summary `ready for QA`) and one `escalation` (summary `Which currency?`, `details.options` `['EUR','USD']`); `GET /projects/:pid/communications` has both with `taskKey` = the task key and `agentKey`, newest first; `?kind=escalation` returns only the escalation; `?kind=nope` → 400.
  - `"same-instant events keep a stable order"`: insert two transitions with the same `occurred_at` via SQL plus a run whose `queued_at` equals it; two GETs return identical `items` ids, transitions before the run.
  - `"unknown task or project → 404; not a uuid → 400; an agent token → 401"`.
- [ ] **Step 3: Run** `pnpm exec vitest run --project integration --no-file-parallelism test/integration/task-timeline.test.ts`. Expected: FAIL (404 route not found).
- [ ] **Step 4: Implement** `TimelineService.forTask(taskId): Promise<TimelineItem[]>` and `TimelineService.communications(projectId, kind?): Promise<CommunicationItem[]>` (one query per source, merged and sorted in memory; communications reads runs `WHERE project_id = $1 AND (jsonb_array_length(handoffs) > 0 OR jsonb_array_length(escalations) > 0)` ordered newest first, joined to tasks for the key, flattened and cut to 200), `TimelineController` with `ApiContract` DTOs `TimelineResponse`, `CommunicationsResponse`; query `kind` validated with zod (400 VALIDATION_FAILED).
- [ ] **Step 5: Run** the test file and `test/integration/openapi.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(tasks): task timeline and agent communication history (M6b)`.

### Task 2: Pull request list, detail with evidence chain, and reviews API

**Files:**
- Create: `apps/control-plane/src/quality/quality-read.service.ts`, `apps/control-plane/src/quality/quality-read.controller.ts`
- Modify: `apps/control-plane/src/quality/quality.module.ts`, `apps/control-plane/src/openapi/responses.ts`
- Test: `apps/control-plane/test/integration/pr-evidence.test.ts`

**Interfaces:**
- Consumes: `qaPassed(h)`, `awaitingApproval(h)` from Task 1.
- Produces `GET /api/v1/projects/:id/pull-requests` → `{ items: PullRequestListItem[] }` newest first, at most 100: the public PR fields (`PullRequestResponse`) plus `task: { id, key, title, status }` and `status: { review: ReviewOutcome|null, security: ReviewOutcome|'not_required'|null, qa: 'PASSED'|'FAILED'|null }` — each the latest non-stale record **at the PR's current head**; security is `'not_required'` when `security_sha` is not the head and no security review exists at the head.
- Produces `GET /api/v1/pull-requests/:id` → `PullRequestDetailResponse = PullRequestResponse & { task: {id,key,title,status}, securityRequired: boolean, securityReasons: string[], evidence: EvidenceChain }`, with `EvidenceChain = { headSha, review: EvidenceReview|null, security: (EvidenceReview & { openBlockingFindings: int })|null, qa: { id, verdict, allCriteriaVerified, createdAt }|null, testRuns: { id, suite, exitCode: int|null, passed: int|null, failed: int|null, startedAt }[], checks: { appSlug, status, conclusion: string|null }[], approval: { id, status, decidedAt: ts|null, mfaVerified }|null, missing: ('review'|'security'|'qa'|'tests'|'ci'|'approval')[] }`, `EvidenceReview = { id, outcome, summary, createdAt, blockingFindings: int }`.
  - `securityRequired` = `security_sha === head_sha` or any security review of this PR exists (mirrors I-3 "once required, every later head").
  - `testRuns`: test runs with `head_sha = head` of the task's workspaces, newest first.
  - `approval`: the latest `merge` approval for the task with `bound_sha = head`.
  - `missing`: `review` unless review outcome ∈ {APPROVED, APPROVED_WITH_COMMENTS}; `security` when required and not (outcome ∈ {PASS, PASS_WITH_FINDINGS} and openBlockingFindings = 0); `qa` unless verdict PASSED; `tests` when no test run at the head has exitCode 0; `ci` when any check conclusion ∈ {failure, timed_out, action_required, startup_failure} or any check status ≠ `completed` (no checks → not missing: CI is optional per repo); `approval` unless status `approved`.
- Produces `GET /api/v1/pull-requests/:id/reviews` → `{ items: ReviewWithFindings[] }` newest first: `{ id, pullRequestId, runId, kind, headSha, outcome, summary, report: json, stale, createdAt, findings: ReviewFindingResponse[], securityFindings: SecurityFindingResponse[] }`; `ReviewFindingResponse = { id, severity, category, file|null, line|null, title, rationale, suggestion|null, blocking, status, resolvedInSha|null, resolutionNote|null }`; `securityFindings` are `security_findings WHERE review_id = review` (existing `SecurityFindingResponse`; move its `toResponse` into `quality-read.service.ts` as `securityFindingResponse()` and use it from both controllers).

- [ ] **Step 1: Write the failing tests** in `pr-evidence.test.ts`:
  - `"the PR detail shows the evidence chain at the head; only the approval is missing while it is pending"`: `awaitingApproval(h)`; GET `/pull-requests/:prId` → `evidence.review.outcome` APPROVED, `evidence.qa.verdict` PASSED, `evidence.testRuns.length ≥ 1` with an exitCode 0, `evidence.approval.status` pending, `securityRequired` false, `evidence.security` null, `missing` equals `['approval']`; the body has no `githubNodeId`, `etag`, `bodySha256`.
  - `"after a new head the old review and QA no longer count"`: `UPDATE pull_requests SET head_sha = 'd'.repeat(40)`; GET → `evidence.review` null, `evidence.qa` null, `evidence.approval` null, `missing` ⊇ `['review','qa','tests','approval']`.
  - `"a failing check and a required security review with an open HIGH show as missing"`: insert a `pr_check_suites` row at the head with conclusion `failure`, set `security_sha = head_sha`, insert a security review (`kind='security'`, outcome `BLOCK`) at the head and an open HIGH `security_findings` row on it; GET → `securityRequired` true, `evidence.security.openBlockingFindings` 1, `missing` ⊇ `['security','ci']`.
  - `"the project's pull requests list each PR with its status at the head; another project's are absent"`: two `qaPassed(h)` tasks (two projects); list of project A has one item with `task.key`, `status.review` APPROVED, `status.qa` PASSED, `status.security` `'not_required'`.
  - `"reviews come with their findings"`: insert a `review_findings` row (severity MEDIUM, blocking false) on the code review and the security review + finding from above; GET reviews → newest first, code review `findings[0].title` matches, security review `securityFindings[0].severity` HIGH.
  - `"unknown ids → 404, not a uuid → 400"` for the three routes.
- [ ] **Step 2: Run** `pnpm exec vitest run --project integration --no-file-parallelism test/integration/pr-evidence.test.ts`. Expected: FAIL (route not found).
- [ ] **Step 3: Implement** `QualityReadService.listPullRequests(projectId)`, `.pullRequest(id)`, `.reviews(prId)` and the controller routes with DTOs `PullRequestListResponse`, `PullRequestDetailResponse`, `ReviewListResponse`; the PR public field projection is shared with `PullRequestsController.ofTask` (export a `publicPullRequest(row)` from `quality-read.service.ts` or the github module — whichever avoids a module cycle; quality already imports PullRequestsModule, so put it in `src/github/pull-requests.service.ts`).
- [ ] **Step 4: Run** the test file, `security.test.ts` (the moved `toResponse`) and `openapi.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(quality): PR list, evidence chain and reviews read API (M6b)`.

### Task 3: QA reports, test runs and project security findings API

**Files:**
- Modify: `apps/control-plane/src/quality/quality-read.service.ts`, `quality-read.controller.ts`, `apps/control-plane/src/openapi/responses.ts`
- Test: `apps/control-plane/test/integration/qa-security-read.test.ts`

**Interfaces:**
- Produces `GET /api/v1/tasks/:id/qa-reports` → `{ items: QaReportSummary[] }` newest first: `{ id, taskId, pullRequestId, runId, headSha, verdict, allCriteriaVerified, stale, createdAt, bugs: int }`.
- Produces `GET /api/v1/qa-reports/:id` → `QaReportSummary & { report: json, bugReports: BugReportResponse[] }`; `BugReportResponse = { id, title, severity, body: json, testRunId|null, status, reproduced: boolean|null, reproductionTestRunId|null, createdAt }`.
- Produces `GET /api/v1/test-runs/:id` → `{ id, workspaceId, runId, taskId: id|null, headSha, suite, argv: string[], sandboxImage, exitCode|null, passed|null, failed|null, skipped|null, durationMs, startedAt, timedOut, dirty, scriptsChanged, freshInstall, createdAt, artifacts: { id, role: 'stdout'|'stderr'|'junit', kind, mediaType, sizeBytes, sha256, redacted }[] }` — no `executorSignature`, `record`, `storagePath`. Artifact download is M6c (execution logs); ledger the ruling.
- Produces `GET /api/v1/projects/:id/security-findings?status=open|fixed|false_positive|accepted_risk&severity=CRITICAL|HIGH|MEDIUM|LOW` → `{ items: (SecurityFindingResponse & { repositoryFullName: string })[] }` for the project's repositories, ordered CRITICAL, HIGH, MEDIUM, LOW then newest first, at most 200; bad filter → 400.

- [ ] **Step 1: Write the failing tests** in `qa-security-read.test.ts` (pr-harness + `qaPassed(h)`):
  - `"a task's QA reports list newest first with the bug count"`: insert a second, FAILED `qa_reports` row (older `created_at`) with one `bug_reports` row; list → 2 items, first PASSED `bugs` 0, second FAILED `bugs` 1.
  - `"a QA report comes with its bug reports"`: GET the FAILED one → `bugReports[0].title`, `report` equals the stored jsonb.
  - `"a test run shows its artifacts' metadata and nothing internal"`: insert an `artifacts` row (`kind 'log'`, `storage_path '/var/lib/aether/artifacts/x'`) and set it as `stdout_artifact_id`; GET → `artifacts` = `[{ role: 'stdout', ... sizeBytes, sha256 }]`, `taskId` = the task id; `JSON.stringify(body)` contains neither `storage`, `/var/lib/aether/artifacts`, `executorSignature` nor `sig`... (assert keys absent: `executorSignature`, `record`, `storagePath`).
  - `"the project's security findings, worst first, filtered by status and severity"`: insert LOW open, CRITICAL open, HIGH false_positive on the task's repository and one CRITICAL on another project's repository; GET → [CRITICAL, HIGH, LOW] with `repositoryFullName`; `?status=open` → [CRITICAL, LOW]; `?severity=HIGH` → [HIGH]; `?severity=nope` → 400.
  - `"unknown ids → 404"` for the four routes.
- [ ] **Step 2: Run** `pnpm exec vitest run --project integration --no-file-parallelism test/integration/qa-security-read.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `.qaReports(taskId)`, `.qaReport(id)`, `.testRun(id)` (taskId via the workspace), `.securityFindings(projectId, filters)` and the routes; DTOs `QaReportListResponse`, `QaReportDetailResponse`, `TestRunDetailResponse`, `ProjectSecurityFindingsResponse`.
- [ ] **Step 4: Run** the test file and `openapi.test.ts`, then `pnpm codegen` (repo root) and `pnpm --filter @aether/dashboard typecheck`. Expected: PASS; `openapi.json` and `apps/dashboard/src/api/schema.d.ts` regenerated.
- [ ] **Step 5: Commit** `feat(quality): QA reports, test runs and project security findings read API (M6b)` (include the regenerated files).

### Task 4: Dashboard — task timeline and the pull request page

**Files:**
- Create: `apps/dashboard/src/features/tasks/Timeline.tsx`, `apps/dashboard/src/features/pull-requests/PullRequestPage.tsx`, `apps/dashboard/src/features/pull-requests/EvidenceChain.tsx`, `apps/dashboard/src/components/AgentText.tsx`
- Modify: `apps/dashboard/src/features/tasks/TaskPage.tsx`, `apps/dashboard/src/app/routes.tsx`, `apps/dashboard/src/styles.css`, `apps/dashboard/test/fixtures.ts`, `apps/dashboard/test/handlers.ts` (if default handlers are needed)
- Test: `apps/dashboard/test/task-timeline.test.tsx`, `apps/dashboard/test/pull-request.test.tsx`

**Interfaces:**
- Consumes: the Task 1–3 routes through the regenerated `schema.d.ts`.
- Produces: `<AgentText text={string} />` — a `<p className="agent-text">` (CSS `white-space: pre-wrap`) rendering the text as a React text node; used for every agent-written string. Routes `pull-requests/:pullRequestId`, `qa-reports/:qaReportId`, `test-runs/:testRunId` (the last two pages come in Task 5; register only the PR route here).

UI rules:
- TaskPage: the "History" table is replaced by `<Timeline taskId>`: an ordered list (`<ol aria-label="Timeline">`), one `<li>` per item with time (`formatDateTime`), a kind label (Transition, Run, Handoff, Escalation, Pull request, Commit, Review, QA, Approval requested, Approval decided), `actorLabel(actor)` when present, the summary as `AgentText` for handoff/escalation/review items and as text otherwise; run items link to `/runs/:runId`, review/pull_request/commit items to `/pull-requests/:pullRequestId`, qa_report items to `/qa-reports/:id`, approval items to `/approvals/:id`; an escalation shows its options as a list.
- TaskPage new sections: "Pull request" (from `GET /tasks/{id}/pull-request`; a 404 shows "None." with no error alert) linking `PR #n` to `/pull-requests/:id`; "QA reports" table (verdict badge, head sha7, bugs, when; link to `/qa-reports/:id`; empty → "None.").
- PullRequestPage: heading `PR #<n> <title>`; facts (state, task link, branch → base, head sha7, opened, GitHub link `rel="noreferrer noopener"` only when `url` starts with `https://`); `<EvidenceChain>` as a list `aria-label="Evidence chain"` with one row each for Code review, Security review (or "Not required"), QA, Tests at head, CI, Merge approval, each marked "Satisfied" or "Missing" from `evidence.missing`; a "Reviews" section — per review a heading `<Kind> review — <outcome>` with stale/head note, `AgentText` summary, a findings table (`aria-label="Findings of review <sha7>"`: severity, title, file:line, blocking yes/no, status) combining `findings` and `securityFindings`; a "Show diff" button that fetches `/pull-requests/{id}/diff` and shows it in `<pre className="diff">` (with "truncated" note).

- [ ] **Step 1: Write the failing tests**:
  - `task-timeline.test.tsx`: `"the task page shows the timeline in order with links"` (MSW timeline fixture with a transition, run, review, qa_report, approval_requested → `within(getByRole('list',{name:'Timeline'})).getAllByRole('listitem')` texts in order; run item links `/runs/<id>`); `"agent text is shown literally"` (handoff summary `<img src=x onerror=alert(1)> **bold**` → `getByText` matches the raw string, `container.querySelector('img')` null); `"no pull request and no QA reports show None without an error"` (PR route 404 problem, QA list empty → two "None." in the sections, `queryByRole('alert')` null); `"an escalation shows its options"`; axe on the page has no serious/critical violations.
  - `pull-request.test.tsx`: `"the evidence chain marks what is missing"` (fixture `missing: ['approval']` → row "Merge approval" contains "Missing", "Code review" contains "Satisfied", Security row "Not required"); `"reviews list their findings, security findings included"`; `"show diff fetches and shows the diff"` (click → `<pre>` text includes `diff --git`); `"a non-https GitHub url is not linked"` (`url: 'javascript:alert(1)'` → no link named "GitHub"); axe.
- [ ] **Step 2: Run** `pnpm --filter @aether/dashboard exec vitest run test/task-timeline.test.tsx test/pull-request.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the components, route and CSS.
- [ ] **Step 4: Run** the two files, then the whole dashboard suite (`pnpm --filter @aether/dashboard test`). Expected: PASS (update any existing test that asserted the old "History" table, and ledger it).
- [ ] **Step 5: Commit** `feat(dashboard): task timeline and pull request evidence page (M6b)`.

### Task 5: Dashboard — QA report and test run pages, project tabs; docs

**Files:**
- Create: `apps/dashboard/src/features/qa/QaReportPage.tsx`, `apps/dashboard/src/features/qa/TestRunPage.tsx`, `apps/dashboard/src/features/pull-requests/PullRequestsTab.tsx`, `apps/dashboard/src/features/security/SecurityTab.tsx`, `apps/dashboard/src/features/communication/CommunicationTab.tsx`
- Modify: `apps/dashboard/src/features/projects/ProjectPage.tsx` (tabs), `apps/dashboard/src/app/routes.tsx`, `apps/dashboard/test/fixtures.ts`, `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-117), `README.md`
- Test: `apps/dashboard/test/qa-report.test.tsx`, `apps/dashboard/test/project-quality-tabs.test.tsx`

**Interfaces:**
- Consumes: Task 3 routes; `AgentText` from Task 4.
- ProjectPage TABS become: Requirements, Plans, Board, Runs, Pull requests (`pull-requests`), Security (`security`), Communication (`communication`).

UI rules:
- QaReportPage: heading `QA report — <verdict>`; facts (task link, PR link, head sha7, all criteria verified yes/no, stale); "Scenarios" table from `report.scenarios` when it is an array of objects (name, status, expected, actual as AgentText, test run link `/test-runs/:id` when `testRunId` is a string); "Bug reports" table (title as AgentText, severity, status, reproduced yes/no/—, test run link).
- TestRunPage: heading `Test run — <suite>`; facts (exit code, passed/failed/skipped, duration via `formatDuration`, head sha7, sandbox image, argv joined with spaces in `<code>`, timed out / dirty / scripts changed / fresh install); "Artifacts" table (role, media type, size via `formatInt` bytes, sha256 first 12, redacted). No download link (M6c).
- PullRequestsTab: table `aria-label="Pull requests"` (PR #n link, task key + title, state, review, security, QA status badges, updated); empty → "No pull requests yet."
- SecurityTab: status filter select (All, Open default, Fixed, False positive, Accepted risk) and severity select (All, CRITICAL, HIGH, MEDIUM, LOW) passed as query params; table `aria-label="Security findings"` (severity, title, repository, file:line, scanner or "manual", status, found); empty → "No security findings."
- CommunicationTab: kind filter (All, Handoffs, Escalations); list `aria-label="Communication"` newest first: when, agent, kind, task link (`taskKey`), and for a handoff `→ <toRole>` + AgentText summary + details in a `<details>`; for an escalation severity + audience + AgentText question + options.

- [ ] **Step 1: Write the failing tests**:
  - `qa-report.test.tsx`: `"the QA report shows scenarios and bug reports with test run links"`; `"the test run page shows artifacts metadata"`; `"a report without scenarios shows None"` (report `{}`); axe on both pages.
  - `project-quality-tabs.test.tsx`: `"the project has Pull requests, Security and Communication tabs"`; `"the pull requests tab lists PRs with their status"`; `"the security tab defaults to open findings and filters by severity"` (assert the request query via an MSW handler capturing `url.searchParams`: first `status=open`, after choosing HIGH `status=open&severity=HIGH`); `"the communication tab shows handoffs and escalations and filters by kind"`; axe on each tab.
- [ ] **Step 2: Run** `pnpm --filter @aether/dashboard exec vitest run test/qa-report.test.tsx test/project-quality-tabs.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the pages, tabs and routes.
- [ ] **Step 4: Run** the dashboard suite. Expected: PASS.
- [ ] **Step 5: Docs**: IN-117 (M6b read views: timeline item rules and ordering, communications, the evidence chain rules incl. `missing` and "CI optional when no checks", agent text plain, artifact download deferred to M6c, security triage UI deferred to M6c); README paragraph on the new screens.
- [ ] **Step 6: Commit** `feat(dashboard): QA report, test run and project quality tabs; docs M6b`.

## Final checks

- Run (repo root): `pnpm lint && pnpm typecheck && pnpm codegen:check && pnpm test`. Expected: all pass.
- Run (apps/control-plane): `pnpm exec vitest run --project integration --no-file-parallelism > <workspace>/integration.log 2>&1; tail -5`. Expected: all files pass.
- Playwright smoke unchanged (`apps/dashboard/e2e/smoke.spec.ts` still lands on Overview); CI runs it.
