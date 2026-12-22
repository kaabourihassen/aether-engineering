# M4c — GitHub Sync and Reviews Implementation Plan

> Reviewed and approved 2026-12-22 under the PO's standing authorization (self-review: AC 4, 5, 7 covered; T17 success and AC 7's review/QA halves wait for M5 records).

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Aether's view of each pull request follows GitHub — through webhooks when a tunnel exists and through a 60 s ETag poller always — and the task reacts: a new head makes reviewed work stale (T20), a merge moves an approved task to `MERGED` (T17) or is flagged, a close blocks the task, CI results are stored and failing CI blocks review approval, and reviews can be posted to GitHub without ever approving.

**Architecture:**
- **One GitHub sync queue (I-7):** a BullMQ queue `github-sync` with two job kinds, `{kind: 'ensure', taskId}` (M4b's PR ensure, moved out of the outbox claim transaction) and `{kind: 'sync', pullRequestId}`. `GithubSyncWorker` runs them when background jobs are on; the `github.pr.ensure` effect only enqueues.
- **`PullRequestSyncService.apply(prId, snapshot)`** is the single place a GitHub view of a PR lands, whoever observed it (poller, `pull_request` or `push` webhook). It updates the `pull_requests` row, records a head it did not push as an external commit, and runs the task's reaction in one transaction.
- **Facts:** the evidence head of a task with an open PR becomes the PR's head (doc 12 T20 "PR head SHA changed"); `merge` facts come from the merged row and the task's merge approval; `ciFailingOnHead` from stored check suites.
- **Reviews:** `PullRequestReviewsService.post` submits one GitHub review with inline comments, `COMMENT` or `REQUEST_CHANGES` only. Its consumer (the Code Reviewer agent) arrives in M5.

**Tech Stack:** NestJS + Drizzle + BullMQ, the M4a `GithubClient` (ETag support already in `GithubRequestOptions.etag`), `FakeGithub`.

**Spec:** `docs/blueprint/10-github-integration.md` §7, §8, §9; 12 §2 (T8, T12, T17, T19, T20, T21), §3 invariants 2 and 3, §4, §5; 08 (`pull_requests`); 13 (secrets); 15 M4 AC 4, 5 and 7; the M4 sub-plan table in `docs/superpowers/plans/2026-12-22-m4a-github-app-foundation.md`; M4b final review finding I-7 (PR #14).

## Global Constraints

- "The App never submits `APPROVE`." Review events are `REQUEST_CHANGES` when blocking findings exist, `COMMENT` otherwise.
- Invariant 3: "there is no path to `MERGED` without an `approvals` row with `kind='merge'`, `status='approved'` and `decided_by` set to a human user."
- Poller: "every 60s, for each open PR known to Aether, a conditional request (`If-None-Match` ETag) fetches the PR state, head SHA and check status."
- Installation tokens never in the DB, outbox payloads, audit data, run events, job data, logs or HTTP responses; the token scan covers every table of every schema.
- GitHub calls go through `GithubClient` with tokens from `TokenBroker`, limited to the repository: `pull_requests: read` + `checks: read` for sync, `pull_requests: write` for reviews.
- Every migration is additive. The state machine's transition table is the only writer of `tasks.status` (`WorkflowService.transition`).

## Decisions this plan makes (record as IN-82..IN-86)

- **IN-82 GitHub sync queue:** `QUEUES.githubSync = 'github-sync'`, token `GITHUB_SYNC_QUEUE`. Job ids `ensure:<taskId>` and `sync:<pullRequestId>` (a duplicate add while one waits is a no-op), 10 attempts, exponential backoff 5 s, `removeOnComplete: true`. The `github.pr.ensure` effect handler only adds the ensure job, so the outbox relay's transaction never waits on GitHub or the executor. `PullRequestsService.ensure` is unchanged apart from being called by the worker.
- **IN-83 Sync and reactions:**
  - `apply(prId, s: PrSnapshot)` with `PrSnapshot = {state: 'open'|'closed'; merged: boolean; mergedSha: string|null; mergedBy: string|null; headSha: string; draft: boolean; closedBy: string|null}`.
  - It updates `head_sha`, `state` (`merged` when merged), `draft`, `merged_*` and `last_synced_at`. A head not in `pr_commits` is inserted with `run_id NULL` and audited `github.external_push {pullRequestId, sha}`.
  - Reactions, by task status, when something changed:
    - head changed and status in REVIEWED → T20 (SYS `github-sync`), whose `reviews.supersede` effect marks the task's pending or approved `merge` approvals with another `bound_sha` `superseded`;
    - merged and status `AWAITING_HUMAN_APPROVAL` and T17's guard passes → T17 then T19;
    - merged otherwise, or T17 refused → audit `merge.unapproved_by_platform {mergedSha, mergedBy}` and block (T21) `MERGED_WITHOUT_AETHER_APPROVAL: merged on GitHub by <login> at <sha7>`; the task never reaches `MERGED` without the approval (invariant 3 wins over doc 12 §5.4's "still moves to MERGED");
    - closed unmerged → block `PR_CLOSED: closed on GitHub by <login|someone>`; the PO cancels (T23) or reopens.
  - Terminal or already-BLOCKED tasks get no reaction. A reaction losing a version race (412) is retried once after re-reading.
- **IN-84 Poller and webhooks:**
  - Every `GITHUB_SYNC_INTERVAL_MS` (default 60000), with background jobs on, a sync job is added for each `pull_requests` row with `state = 'open'` on an enabled repository.
  - A sync job GETs `/repos/{o}/{r}/pulls/{n}` with `If-None-Match: <etag>` (`pull_requests.etag`). A 304 only bumps `last_synced_at`; a 200 stores the ETag and calls `apply`. It then GETs `/repos/{o}/{r}/commits/{head}/check-suites` with its own ETag (`checks_etag`) and upserts `pr_check_suites`.
  - Webhooks, in `GithubEventsWorker`:
    - `pull_request` (`synchronize`, `closed`, `reopened`, `edited`, `ready_for_review`, `converted_to_draft`) for a known PR → `apply` from the payload;
    - `push` to the head branch of a known open PR → a sync job;
    - `check_suite.completed` → upsert the suite for every known PR whose head is `check_suite.head_sha`;
    - unknown PRs and repositories → `ignored`.
  - `installation_repositories.removed` and `installation.suspend`/`deleted` additionally block every non-terminal task on the affected repositories: `REPO_ACCESS_REMOVED` or `INSTALLATION_SUSPENDED`. This closes M4a's "pausing their tasks waits for M4c".
- **IN-85 CI evidence:**
  - Migration `0014_github_sync.sql`: `pull_requests.etag text`, `pull_requests.checks_etag text`, `pull_requests.github_updated_at timestamptz` (GitHub's `updated_at`, for ordering), and the table `pr_check_suites (id uuid pk, pull_request_id uuid fk, head_sha text, github_suite_id bigint, app_slug text, status text, conclusion text null, updated_at timestamptz, UNIQUE (pull_request_id, github_suite_id))`.
  - The new fact `EvidenceFacts.ciFailingOnHead` is true when any suite on the evidence head has a conclusion in `failure`, `timed_out`, `cancelled` or `action_required`.
  - The new guard `ciNotFailing` ('CI checks are failing on the head SHA') joins T8 and T12.
- **IN-86 Review posting:** `PullRequestReviewsService.post(pullRequestId, {headSha, blocking, body, comments: {path, line, body}[]})` POSTs `/repos/{o}/{r}/pulls/{n}/reviews` with `commit_id = headSha`, `event = blocking ? 'REQUEST_CHANGES' : 'COMMENT'`, `pull_requests: write`.
  - There is no parameter that can produce `APPROVE`. The client also refuses an outgoing request body whose `event` is `APPROVE`.
  - A `headSha` other than the row's head throws 409 `STALE_HEAD`. The body goes through `escapeMd`. The method returns the GitHub review id; storing reviews is M5's.

## Review Focus

1. A webhook and a poll observing the same change at once, or deliveries out of order (a `synchronize` after `closed`): one reaction, never a backwards state (`apply` ignores a snapshot older than `github_updated_at`).
2. A merge observed for a task that is not `AWAITING_HUMAN_APPROVAL` (PO merged directly, or a PR still `IN_REVIEW`): never `MERGED`, the audit row and the block happen exactly once even when the poll and the webhook both report it.
3. An ETag poll answering 304 for hours: no rate-limit spend beyond the conditional request, no row churn besides `last_synced_at`; a 404 (PR or repository gone) blocks the task (`PR_GONE`) instead of retrying forever.
4. A push the platform itself made (`pr_commits` has the SHA) arriving as a `push` webhook: not an external push, no audit noise.
5. A token anywhere after a full run: job data in Redis, `pr_check_suites`, `webhook_deliveries` payloads (GitHub sends none, but the scan proves it), logs.

---

### Task 1: The GitHub sync queue (I-7)

**Files:** Modify `src/queue/queue.module.ts`, `src/github/pull-requests.service.ts` (the effect handler), `src/github/pull-requests.module.ts`; create `src/github/github-sync.worker.ts`, `test/support/drain-queue.ts`; test `test/integration/pull-requests.test.ts`.

**Interfaces:**
- Produces: `GITHUB_SYNC_QUEUE`; `type GithubSyncJob = {kind: 'ensure'; taskId: string} | {kind: 'sync'; pullRequestId: string}`; `GithubSyncQueue.add(job: GithubSyncJob): Promise<void>` (src/github/github-sync.queue.ts); `GithubSyncWorker.process(job: GithubSyncJob): Promise<void>`; test helper `drainGithubSync(t: TestApp): Promise<number>` (takes waiting/delayed jobs, removes them and calls `process` for each; returns the count).

- [ ] **Step 1: Failing tests:**
  - `the github.pr.ensure effect only enqueues: the relay tick neither pushes nor calls GitHub, and draining the queue opens the PR`: after `relay()`, assert `pushes()` is empty, `fake.requests` has no pulls call and a job `ensure:<taskId>` waits. After `drainGithubSync(t)`, the task is `PR_OPEN`.
  - `two relays of the same effect leave one waiting job`.
  - Every existing test in the file calls `drainGithubSync(t)` after `relay()`.
- [ ] **Step 2: Run** `pnpm exec vitest run --project integration test/integration/pull-requests.test.ts`. Expected: FAIL (the relay still pushes).
- [ ] **Step 3: Implement** per IN-82. The worker is a BullMQ `Worker` started only when `BACKGROUND_JOBS` is on, like `GithubEventsWorker`. A job's failure is logged scrubbed and rethrown so BullMQ retries it.
- [ ] **Step 4: Run** the file, `development.test.ts` and `workflow.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): a GitHub sync queue; PR ensure leaves the outbox transaction`.

### Task 2: PR sync and task reactions

**Files:** Create `migrations/0014_github_sync.sql`, `src/github/pull-request-sync.service.ts`; modify `src/database/schema.ts`, `src/workflow/facts-loader.ts` (head from the open PR, `merge`, `ciFailingOnHead`), `src/workflow/task-state-machine.ts` (`ciFailingOnHead` fact, `ciNotFailing` guard on T8 and T12), the `reviews.supersede` effect consumer; tests `test/integration/github-sync.test.ts` (new), `test/unit/task-state-machine.test.ts`.

**Interfaces:**
- Consumes: Task 1's `GithubSyncJob`.
- Produces: `PrSnapshot`; `PullRequestSyncService.apply(pullRequestId: string, s: PrSnapshot): Promise<'unchanged' | 'updated'>`; `PullRequestSyncService.blockTasksOfRepositories(repositoryIds: string[], reason: string): Promise<number>`; the `pr_check_suites` table.

- [ ] **Step 1: Failing tests.** The setup reaches `PR_OPEN` through M4b's ensure. Later states (REVIEW_APPROVED, AWAITING_HUMAN_APPROVAL) are set with an owner-pool UPDATE, because their review and QA runs come in M5. Merge approvals are inserted with `bound_sha` and a human `decided_by`.
  - Unit, `task-state-machine.test.ts`: `T8 and T12 refuse while CI is failing on the head`.
  - `a new head on a REVIEW_APPROVED task → T20 to IN_REVIEW and the merge approval bound to the old SHA is superseded (M4 AC 7)`.
  - `a head the platform did not push is an external commit: pr_commits row with run_id null and audit github.external_push; a head the platform pushed is not`.
  - `merged while AWAITING_HUMAN_APPROVAL with a human merge approval bound to the merged SHA but no review record → T17 refused (reviews arrive in M5), never MERGED; BLOCKED 'MERGED_WITHOUT_AETHER_APPROVAL: … (merged SHA differs from the reviewed SHA)'`. T17's success path stays covered by the state-machine unit tests until M5 records reviews.
  - `merged while IN_REVIEW → never MERGED; BLOCKED 'MERGED_WITHOUT_AETHER_APPROVAL: merged on GitHub by octo at abc1234' and one merge.unapproved_by_platform audit row, also after a second apply`.
  - `closed unmerged → BLOCKED 'PR_CLOSED: closed on GitHub by octo'`.
  - `apply of the same snapshot twice → 'unchanged', no second transition`.
  - `blockTasksOfRepositories blocks non-terminal tasks only`.
- [ ] **Step 2: Run** the new file and the unit file. Expected: FAIL.
- [ ] **Step 3: Implement** per IN-83 and IN-85. `loadEvidence`:
  - `headSha` = the open PR's `head_sha` when one exists, else the workspace head.
  - `prExistsOnHead` = an open PR row whose head equals the workspace head.
  - `testRunsGreenOnHead` stays keyed to the evidence head.
  - `merge` = `{mergedSha, approvalBoundSha, approvedByHuman}` from a merged row and the latest `merge` approval of the task.
- [ ] **Step 4: Run** the new file, `pull-requests.test.ts`, `workflow.test.ts`, the unit suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): pull request sync, staleness (T20), merge and close reactions, CI evidence`.

### Task 3: The poller (ETags) and check suites

**Files:** Modify `src/github/github-sync.worker.ts` (the `sync` job), create `src/github/pr-poller.ts`; modify `src/config/config.ts` (`GITHUB_SYNC_INTERVAL_MS`, default 60000), `test/support/fake-github.ts` (ETag on GET pulls/{n} and check-suites, `304` on a matching `If-None-Match`; `GET /repos/{o}/{r}/commits/{sha}/check-suites`); test `test/integration/github-sync.test.ts`.

**Interfaces:**
- Consumes: Task 2's `apply`, Task 1's queue.
- Produces: `PrPoller.tick(): Promise<number>` (jobs added); `GithubSyncWorker.process({kind: 'sync'})`.

- [ ] **Step 1: Failing tests:**
  - `a PR merged on GitHub with webhooks off is reflected after one poll tick: row merged, merged_sha set (M4 AC 5)`. Merge the fake PR, call `tick()` and `drainGithubSync`, then assert the row and the task reaction.
  - `an unchanged PR answers 304: the second poll sends If-None-Match and changes only last_synced_at`.
  - `check suites on the head are stored; a failing suite makes ciFailingOnHead true`.
  - `the poller skips closed PRs and disabled repositories`.
  - `a 404 for the PR blocks the task 'PR_GONE: …' once`.
  - `sync tokens are pull_requests:read + checks:read limited to the repository`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** per IN-84. The poller interval timer follows `ProtectionReverifier`. `GithubClient` already sends `If-None-Match` from `opts.etag` and returns status 304 with `etag`.
- [ ] **Step 4: Run** the file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): 60 s ETag poller for open pull requests and their check suites`.

### Task 4: Webhook events

**Files:** Modify `src/github/github-events.worker.ts`, `src/github/installations.service.ts` (or wherever M4a disables repositories on removal) to call `blockTasksOfRepositories`; test `test/integration/github.test.ts` (webhooks section) or `github-sync.test.ts`.

**Interfaces:**
- Consumes: Task 2's `apply`, `blockTasksOfRepositories`; Task 1's queue.

- [ ] **Step 1: Failing tests** (signed deliveries through `POST /webhooks/github`, then `GithubEventsWorker.process`):
  - `pull_request.synchronize for a known PR applies the new head (T20 on a reviewed task)`;
  - `pull_request.closed merged=true is applied like a poll`;
  - `a synchronize delivered after closed does not reopen the row` (Review Focus 1);
  - `push to a known PR's head branch adds one sync job; a push of a SHA in pr_commits records no external push`;
  - `check_suite.completed is stored for the PR whose head it names`;
  - `events for unknown PRs are ignored`;
  - `installation_repositories.removed blocks the repository's active tasks with REPO_ACCESS_REMOVED`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** per IN-84. Map payload fields as follows:
  - `pull_request.state`, `.merged`, `.merge_commit_sha`, `.merged_by.login`, `.head.sha`, `.draft`;
  - for `closed`, `sender.login` is `closedBy`.
  - Order is guarded by `pull_request.updated_at` against `pull_requests.github_updated_at`: an older snapshot is ignored. `PrSnapshot` gains `githubUpdatedAt: string | null`; polls set it too.
- [ ] **Step 4: Run** `github.test.ts` and `github-sync.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): pull_request, push and check_suite webhooks; removed access blocks tasks`.

### Task 5: Review posting, the token scan, docs and verification

**Files:** Create `src/github/pull-request-reviews.service.ts`, `test/support/token-scan.ts`; modify `test/support/fake-github.ts` (`POST /repos/{o}/{r}/pulls/{n}/reviews` recording reviews; 422 on `APPROVE`, to prove we never send it); docs `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-82..IN-86), `docs/blueprint/15-milestones.md` (AC 4, 5, 7 notes), `docs/github-app.md` (sync, tunnel optional, merge semantics), `README.md`; tests `test/integration/github-sync.test.ts`, `pull-requests.test.ts`, `github.test.ts`.

**Interfaces:**
- Produces: `PullRequestReviewsService.post(pullRequestId: string, r: {headSha: string; blocking: boolean; body: string; comments: {path: string; line: number; body: string}[]}): Promise<number>`; `scanForTokens(pool: Pool, tokens: string[], logs: string): Promise<string[]>` (returns the tables or 'logs' holding `ghs_` or any of `tokens`; it walks `information_schema.columns` of every non-system schema and casts each row to text).

- [ ] **Step 1: Failing tests:**
  - `a blocking review is posted as REQUEST_CHANGES with inline comments on the head commit; a non-blocking one as COMMENT`;
  - `no request to GitHub ever carries event APPROVE` (scan `fake.requests` after the whole file);
  - `posting on a stale head → 409 STALE_HEAD, nothing sent`;
  - `the token scan finds nothing in any table, in the github-sync Redis job data, or in the logs after the file (M4 AC 4)`. Run it at the end of `pull-requests.test.ts`, `github-sync.test.ts` and `github.test.ts` with every token `fake.minted` holds.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** per IN-86. Write the docs.
- [ ] **Step 4: Run** `pnpm codegen`, then every check: ruff check and format, mypy, pytest, `pnpm lint`, `pnpm typecheck`, `pnpm codegen:check`, `pnpm test`, the full integration suite. Expected: all green.
- [ ] **Step 5: Commit** `feat(github): review posting without APPROVE, the token scan and M4c docs`.

M4 AC 4, 5 and 7 are proven against FakeGithub. AC 7's review and QA halves wait for M5's review and QA records: M4c supersedes the merge approvals and moves the task. The live check waits for a registered App.
