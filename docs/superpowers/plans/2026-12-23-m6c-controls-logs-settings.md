# M6c — Run/project controls, execution logs, DLQ, settings, repositories Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the PO control of runs and whole projects (pause/resume/cancel, honoured within one heartbeat) and the remaining M6 operating screens: tool-call details, artifact download, the dead-letter queue, settings, repositories and security-finding triage.

**Architecture:** Control-plane endpoints in their owning modules (projects, runs, evidence/artifacts, a new `operations` module for dead letters + settings), one new executor admin route that serves an artifact by sha256, and dashboard screens on TanStack Query. A project pause sets `projects.status='paused'`, gives every active run of the project the `pause` directive (heartbeat delivers it) and moves its queued runs to `PAUSED`; claims of a paused project's runs are refused into `PAUSED`; project resume re-queues every paused run of the project.

**Tech Stack:** NestJS + Drizzle + zod, FastAPI (executor), React + TanStack Query + MSW/Vitest.

**Spec:** `docs/blueprint/15-milestones.md` (M6 scope + AC 2, AC 3), `docs/blueprint/09-api-specification.md` §2 (projects `:pause/:resume`, runs tool-calls, artifacts, dead-letters, settings), M6 split IN-116, M6b rulings (memory `m6-progress`).

## Global Constraints

- Express reserves `:` in paths: `/projects/{id}:pause` is implemented as `POST /projects/{id}/pause` (same as the runs directives).
- Every mutation is audited; every PO mutation needs a session (agent bearer tokens get 401) and CSRF.
- "never returns secrets; secret presence shown as booleans" (09 §2 settings).
- No artifact content is served with an active content type: `Content-Type: application/octet-stream` (or `text/plain; charset=utf-8` for `text/*`), `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`.
- The bytes served must hash to the artifact row's `sha256` (else 502 `ARTIFACT_INTEGRITY`).
- Agent text is plain text (`AgentText`), never HTML.
- No migrations are needed (projects.status, dead_letters.resolved_at/resolution, artifacts exist).
- `pnpm codegen` after every response-contract change; `pnpm codegen:check` must pass.

## Review Focus

1. A run claimed concurrently with a project pause: the claim must either see `paused` and refuse into `PAUSED`, or the pause must see `CLAIMED` and set the directive — never a run executing unpaused under a paused project. (Task 1 test: claim after pause → 409 `PROJECT_PAUSED`, run `PAUSED`.)
2. Resuming a single run while its project is paused must be refused (409 `PROJECT_PAUSED`), or the project pause is silently undone. (Task 1 test.)
3. Artifact download of hostile content (an HTML/JS stdout) must not render in the dashboard origin. (Task 2 test: headers.)
4. DLQ retry of a run that belongs to a task would race the workflow, which already reacted to the failure: refused with 409 `DLQ_RETRY_UNSAFE`. (Task 3 test.)
5. Settings must not leak a secret value even though config holds them. (Task 3 test greps the response for the test config's secret values.)

---

### Task 1: Project pause/resume and the paused-project claim guard

**Files:**
- Modify: `apps/control-plane/src/runs/run-state.ts` (allow `QUEUED → PAUSED`)
- Modify: `apps/control-plane/src/runs/runs.service.ts` (`pauseProject`, `resumeProject`, claim guard, run `resume` guard)
- Modify: `apps/control-plane/src/projects/projects.controller.ts`, `projects.module.ts`
- Test: `apps/control-plane/test/integration/project-controls.test.ts`; `test/unit/runs-and-tokens.test.ts` (transition)

**Interfaces:**
- Produces: `POST /api/v1/projects/:id/pause` and `/resume` (owner|maintainer) → `ProjectResponse` with `status`. `RunsService.pauseProject(projectId, userId): Promise<{ paused: number; directed: number }>` and `resumeProject(projectId, userId): Promise<{ resumed: number }>`.

- [ ] **Step 1: Failing tests** (`project-controls.test.ts`, runs created by `POST /runs` and then bound to a project with `UPDATE agent_runs SET project_id`):
  - `pause: active runs get the pause directive at their next heartbeat, queued runs become PAUSED, project is paused` — heartbeat of a claimed run returns `directive: 'pause'`; queued run `status: 'PAUSED'`; `GET /projects/:id` `status: 'paused'`; audit `project.paused` with `data.directed`/`data.paused` counts.
  - `a queued run of a paused project is refused at claim and parked PAUSED` — run created after pause; claim → 409 `PROJECT_PAUSED`; run `PAUSED`.
  - `resume: the project is active again and its paused runs are re-queued` — run statuses `QUEUED`, `resumeFromCheckpoint: true`, new dispatch outbox row; audit `project.resumed`.
  - `a run of a paused project cannot be resumed alone` — `POST /runs/:id/resume` → 409 `PROJECT_PAUSED`.
  - `pause of a paused or archived project is 409 PROJECT_NOT_ACTIVE; resume of an active project is 409 PROJECT_NOT_PAUSED; unknown 404; non-uuid 400; agent token 401`.
  - unit: `canTransition('QUEUED','PAUSED')` is true.
- [ ] **Step 2:** Run `pnpm exec vitest run --project integration --no-file-parallelism test/integration/project-controls.test.ts` — expect FAIL (404 route).
- [ ] **Step 3: Implement.** Lock the project row `FOR UPDATE` first, then its runs (`CLAIMED|RUNNING` → `directive='pause'`, version+1, audit `run.pause_requested` `{reason:'project_paused'}`; `QUEUED` → `setStatus(...,'PAUSED')`, audit `run.paused`). Claim: inside the run lock, read the project status (when `projectId` set); `paused` → `setStatus PAUSED`, commit, then throw 409 `PROJECT_PAUSED`. Run `resume`: refuse when the run's project is paused. Project resume: status `active`, each `PAUSED` run of the project → the existing resume path (`QUEUED`, enqueue, `directive:'continue'`). Project status update bumps `version` and `updatedAt`.
- [ ] **Step 4:** Rerun the test file + `test/integration/runs.test.ts` + `test/integration/scheduler.test.ts` — expect PASS. `pnpm codegen`.
- [ ] **Step 5: Commit** `feat(runs): project pause/resume with the paused-project claim guard (M6c)`.

### Task 2: Tool-call detail, artifact metadata and download

**Files:**
- Modify: `services/executor/src/aether_executor/api.py` (`GET /v1/admin/artifacts/{sha}`); Test: `services/executor/tests/test_api.py`
- Modify: `apps/control-plane/src/workspaces/executor.client.ts` (`artifact(sha): Promise<Buffer>`; 404 → `null`)
- Create: `apps/control-plane/src/evidence/artifacts.controller.ts`; Modify `evidence.module.ts`
- Modify: `apps/control-plane/src/runs/runs.controller.ts` + `runs.service.ts` (`toolCall(runId, toolCallId)`)
- Modify: `apps/control-plane/src/openapi/responses.ts` (`ToolCallResponse`, `ArtifactResponse`)
- Test: `apps/control-plane/test/integration/run-logs.test.ts` (the executor stubbed with a local `http.createServer` bound to `EXECUTOR_URL`)

**Interfaces:**
- Produces: `GET /api/v1/runs/:id/tool-calls/:toolCallId` → `{ toolCallId, tool, step, startedAt, inputDigest, finishedAt|null, ok|null, errorCode|null, durationMs|null, outputPreview|null }`. `GET /api/v1/artifacts/:id` → `{ id, projectId, runId, kind, mediaType, sizeBytes, sha256, redacted, createdAt }` (no `storagePath`). `GET /api/v1/artifacts/:id/content` → bytes.
- Executor: `GET /v1/admin/artifacts/{sha}` (service token) → `application/octet-stream` bytes; 404 problem `NOT_FOUND` for an unknown or malformed sha.

- [ ] **Step 1: Failing tests.**
  - executor: `test_admin_artifact_bytes_by_sha` — `ArtifactStore.put(b"hello")` then GET returns the bytes; `nothex` and unknown sha → 404; no token → 401.
  - control plane: `tool call detail pairs the started and finished events` (events ingested with a shared `toolCallId`); `a started-only call has null finish fields`; unknown tool call 404; tool call of another run 404.
  - `artifact metadata never exposes storagePath`; `content is served as an attachment with nosniff and a non-active type` (mediaType `text/html` → `text/plain; charset=utf-8`; `application/json` → `application/octet-stream`); `bytes whose hash differs from the row are 502 ARTIFACT_INTEGRITY`; `executor 404 → 404`; `executor down → 503`; agent token 401.
- [ ] **Step 2:** Run both test files — expect FAIL.
- [ ] **Step 3: Implement.** Tool call: select `run_events` of the run where `payload->>'toolCallId' = $1` and type in (`tool_call_started`,`tool_call_finished`). Content type: `text/*` → `text/plain; charset=utf-8`, else `application/octet-stream`; filename `${kind}-${id}`.
- [ ] **Step 4:** Rerun — PASS. `uv run pytest tests/test_api.py -q` (executor), `pnpm codegen`.
- [ ] **Step 5: Commit** `feat(evidence): tool-call detail and artifact download through the executor (M6c)`.

### Task 3: Dead letters, settings overview, project repositories list

**Files:**
- Create: `apps/control-plane/src/operations/{operations.module.ts,dead-letters.service.ts,dead-letters.controller.ts,settings.controller.ts}`; register in `app.module.ts`
- Modify: `apps/control-plane/src/repositories/repositories.{controller,service}.ts` (`listForProject`)
- Modify: `apps/control-plane/src/openapi/responses.ts` (`DeadLetterResponse`, `SettingsResponse`)
- Test: `apps/control-plane/test/integration/operations.test.ts`

**Interfaces:**
- Produces: `GET /api/v1/dead-letters?status=open|resolved|all` (default open; newest first; ≤200) → items `{ id, queue, jobId, error, attempts, createdAt, resolvedAt, resolution, run: { id, agentKey, projectId, taskId, status } | null }`. `POST /dead-letters/:id/retry` (owner) → the dead letter with `resolution: 'retried:<newRunId>'`; `POST /dead-letters/:id/resolve` (owner, body `{ note }` 1–2000) → `resolution: 'resolved: <note>'`. `GET /api/v1/settings` → `{ modelAliases, runLimits: { leaseSeconds, heartbeatIntervalSeconds, maxAttempts, maxInfraFailures, planMaxAttempts }, securityScanners, embeddingModel, github: { configured, appSlug|null }, secrets: { githubAppPrivateKey, githubWebhookSecret, evidenceSigningKey, tokenSigningKey } (booleans), modelPricesPath: '/api/v1/settings/model-prices' }`. `GET /api/v1/projects/:id/repositories` → `Items(RepositoryResponse)`.

- [ ] **Step 1: Failing tests.**
  - `lists open dead letters with their run` (seeded via `RunsService.fail` exhausting infra retries); `status=resolved` filter.
  - `retry of a task-less run queues a new attempt (parentRunId = the dead run, attempt+1) and resolves the letter`; audit `dead_letter.retried`.
  - `retry of a run that belongs to a task is 409 DLQ_RETRY_UNSAFE`; `retry of a resolved letter is 409 DLQ_ALREADY_RESOLVED`; `resolve needs a note (400)`; `maintainer gets 403` (owner only); 404/400/401.
  - `settings report presence booleans and never a secret value` — JSON of the response contains none of `t.config.evidenceSigningKey`, `serviceTokens.*`, `tokenSigningKeyPem`.
  - `project repositories list` returns the project's repos only; unknown project 404.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement.** Retry builds the new attempt like the reaper (`id=newId()`, `attempt+1`, `maxAttempts = max(maxAttempts, attempt+1)`, `resumeFromCheckpoint:true`, `idempotencyKey: ${rootRunId}:dlq:${letterId}`) then `enqueueRun`; extract the reaper's insert into `RunsService.newAttempt(tx, run, actor, idempotencyKey, maxAttempts?)` and use it in both places. Lock the letter `FOR UPDATE`.
- [ ] **Step 4:** Rerun + `reaper` coverage in `runs.test.ts` — PASS; `pnpm codegen`.
- [ ] **Step 5: Commit** `feat(operations): dead-letter queue, settings overview and project repositories list (M6c)`.

### Task 4: Dashboard — run and project controls, tool calls, artifact links

**Files:**
- Modify: `apps/dashboard/src/features/runs/RunPage.tsx` (Pause when active, Resume when `PAUSED`, Cancel as today), `RunEvents.tsx` (tool-call rows get a "Details" disclosure fetching `/runs/{id}/tool-calls/{toolCallId}`, rendered as text)
- Modify: `apps/dashboard/src/features/projects/ProjectPage.tsx` (status badge + Pause project / Resume project; pause behind `ConfirmButton`)
- Modify: `apps/dashboard/src/features/qa/TestRunPage.tsx` (each artifact links to `/api/v1/artifacts/{id}/content` with `download`)
- Modify: `apps/dashboard/src/api/types.ts`; `test/handlers.ts`, `test/fixtures.ts`
- Test: `apps/dashboard/test/run-controls.test.tsx`

- [ ] **Step 1: Failing tests:** `pauses a running run and offers resume once paused`; `a 409 from resume shows the problem detail`; `tool call details show the output preview as text` (preview `<img src=x onerror=alert(1)>` renders as text, no `img`); `pauses and resumes a project` (status badge flips); `test-run artifacts link to their download`; axe clean on the run page.
- [ ] **Step 2:** `pnpm --filter @aether/dashboard exec vitest run test/run-controls.test.tsx` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Rerun + whole dashboard suite — PASS.
- [ ] **Step 5: Commit** `feat(dashboard): run and project controls, tool-call details, artifact downloads (M6c)`.

### Task 5: Dashboard — repositories, dead letters, settings, security triage; docs

**Files:**
- Create: `apps/dashboard/src/features/repositories/RepositoriesTab.tsx` (project tab `repositories`: list, enabled badge, protection findings, Verify/Enable/Disable; a 409 `GUARD_FAILED` shows its reasons)
- Create: `apps/dashboard/src/features/operations/DeadLettersPage.tsx` (route `/dead-letters`, nav "Dead letters"; status filter; Retry and Resolve-with-note per open row)
- Create: `apps/dashboard/src/features/operations/SettingsPage.tsx` (route `/settings`, nav "Settings"; aliases, limits, scanners, GitHub, secret presence as "Set"/"Not set"; model price table + add-price form posting to `/settings/model-prices`)
- Modify: `apps/dashboard/src/features/security/SecurityTab.tsx` (per-finding "Triage" form: status, note, TOTP field when CRITICAL/HIGH → `PATCH /security-findings/{id}`)
- Modify: routes, `Layout.tsx`, `ProjectPage.tsx`; `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-118), `docs/blueprint/15-milestones.md` (tick AC 3 with test names; AC 2 note), README M6c paragraph
- Test: `apps/dashboard/test/operations.test.tsx`

- [ ] **Step 1: Failing tests:** `lists repositories and shows the guard reasons when enable is refused`; `retries and resolves dead letters` (resolve requires a note); `settings show secret presence, never values` and `adds a model price`; `triages a HIGH finding with a TOTP code` (TOTP field appears only for CRITICAL/HIGH); axe clean on settings and dead letters.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3:** Implement; docs.
- [ ] **Step 4:** Rerun + dashboard suite; root `pnpm lint && pnpm typecheck && pnpm codegen:check && pnpm test` — PASS.
- [ ] **Step 5: Commit** `feat(dashboard): repositories, dead letters, settings and security triage; docs M6c`.

## Rulings recorded at planning (self-approved under the autonomy authorization)

- AC 2's server and client halves exist since M2e (`run-stream.test.ts`, `useRunStream`); M6c adds tool-call details only. A live-capture timing check stays with M6d's e2e capture.
- Tool-call "full input/output": the runtime records only `inputDigest` and a ≤4000-char redacted `outputPreview`; the endpoint serves those. Capturing full I/O would change the runtime contract — deferred.
- `PATCH /settings` for aliases/limits is not built: they are deploy configuration (env) read at boot; changing them live is an architectural change needing PO approval. Model prices, the one PO-maintained setting, already have `/settings/model-prices`.
- Project resume re-queues every paused run of the project, including one the PO paused individually before the project pause — cost: such a run resumes; the PO can pause it again.
