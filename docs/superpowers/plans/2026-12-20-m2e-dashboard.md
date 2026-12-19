# M2e: Dashboard and Langfuse Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the Product Owner a minimal, safe web UI to operate M2: projects, requirements, plans (with resume), the task board, the approval centre (plans and ADRs), and run live views. Each run's model, prompt version, tokens, cost estimate and duration must be visible both in the UI and in Langfuse. This closes M2 AC 7.

**Architecture:**
- **Dashboard:** a new `apps/dashboard` (Vite + React + TypeScript SPA), served by nginx at `127.0.0.1:8080` with a strict CSP. `/api` is proxied to the control plane, so the session cookie stays same-origin and `SameSite=Strict`.
- **Typed client:** an OpenAPI 3.1 document is generated from `@ApiContract` decorators that carry the routes' zod schemas. `openapi-typescript` turns it into the client's types. The integration suite validates every response against its schema, so the client cannot drift from the API.
- **Live data:** runs stream over SSE. The board and approvals refresh by polling.
- **Langfuse:** the runtime emits one usage-only `generation` span per LLM call. An optional compose overlay runs self-hosted Langfuse v3, and a second collector pipeline exports runtime spans to it.

**Tech Stack:**
- Control plane: NestJS 12, zod 4 (`z.toJSONSchema`).
- Dashboard: React, React Router, TanStack Query, `openapi-typescript` + `openapi-fetch`, `marked` + DOMPurify.
- Tests: Vitest + Testing Library + MSW + `vitest-axe`, and Playwright for a live smoke test only.
- Infrastructure: nginx, OpenTelemetry Python SDK, Langfuse v3.

**Spec:**
- `docs/blueprint/15-milestones.md` (M2 scope and AC 7; principle 2: "minimal UI needed to operate and verify").
- Doc 09 §2 (public API and SSE), doc 13 TH9 (dashboard attacks), doc 14 (dashboard testing).
- Doc 02 §2 (OpenAPI → `openapi-typescript`), doc 01 (ports), doc 16 D-14 and U-04 (Langfuse).
- Deferred UI items from M2d: IN-35 (derived epic/story status), IN-38 (resume), the ADR review.

## Global Constraints

- "Strict CSP (no inline scripts), sanitised Markdown (DOMPurify, no raw HTML), `HttpOnly`/`SameSite=Strict` cookies, CSRF tokens, localhost binding" (doc 13 TH9).
- "Never expose secrets or unrestricted internal credentials in the frontend." The dashboard image contains no secrets, and no `/internal/v1` route is reachable through its proxy.
- Ports: dashboard `127.0.0.1:8080` and Langfuse `127.0.0.1:3001` (doc 01). Langfuse runs in a separate, optional compose overlay (U-04).
- Public API under `/api/v1`, with session cookie plus `x-csrf-token` on mutating requests. Errors are problem+json (doc 09).
- "OpenAPI 3.1 generated from NestJS decorators → dashboard client via `openapi-typescript`" (doc 02). Codegen drift fails `pnpm codegen:check`.
- Dashboard tests: "Vitest + Testing Library, Playwright, axe" (doc 14).
- Redaction before export to Langfuse (doc 13): spans carry usage metadata only, never prompt or completion text.
- Versions: add the newest release of each new dependency (`pnpm add`, `uv add`) and commit the lockfile. Never hand-write a version. TS ~6.0 and Vitest 5 as in the repo. Docker image tags are pinned to an exact version.
- Existing conventions apply: ESM with `.js` relative imports in the control plane; hand-written SQL migrations; no edits to applied migrations; `pnpm lint`, `pnpm typecheck` and the Python checks clean before every commit.

## Decisions this plan makes (record as IN-39..IN-43)

- **IN-39 OpenAPI from `@ApiContract` decorators:**
  - Each public handler carries `@ApiContract({ summary, params?, query?, body?, response, status? })` with zod schemas.
  - The controllers keep validating requests with the same schemas.
  - `GET /api/v1/openapi.json` serves the document, and `apps/control-plane/openapi.json` is generated and committed.
  - When `API_VALIDATE_RESPONSES=true` (the test config), an interceptor validates each response against its schema, and a mismatch is a 500. This turns the integration suite into the contract test.
  - Chosen over `@nestjs/swagger` DTO classes, because the controllers already validate with zod.
- **IN-40 Realtime:**
  - Only `GET /api/v1/stream/runs/{id}` (SSE), polled from Postgres every 500 ms with a `run_events.seq` cursor (new bigserial column).
  - `Last-Event-ID` resumes the stream, and it closes after a terminal status.
  - Board, approvals and plans refetch every 5 s.
  - The org and project streams (doc 09) arrive with the M6 dashboard.
- **IN-41 Langfuse:**
  - One `generation` span per LLM call carries the model, agent version, `prompt_sha256` (prompt version), tokens, cost and latency.
  - No prompt or completion text is exported until trace redaction exists.
  - Self-hosted Langfuse v3 runs in `infra/compose/docker-compose.observability.yml`.
  - The collector loads `config.langfuse.yaml` only under that overlay. It filters to `service.name = aether-agent-runtime`.
- **IN-42 Dashboard scope (M2e):**
  - Pages: login (with TOTP), projects, project (requirements, plans, board, runs), task, approvals, run.
  - No user, agent or settings management yet (M6).
  - No component library: plain CSS.
- **IN-43 UI read models:**
  - `GET /projects/{id}/plans`: plan progress and `canResume`.
  - `GET /approvals/{id}` adds `subject`: the plan body, or the ADR or overview document.
  - Board items carry `derivedStatus` for epics and stories.
  - `GET /runs` filters by `projectId`, `taskId`, `agentKey` and `status`.
  - `GET /runs/{id}` adds `llmCalls`.

## Review Focus

1. **Agent-written content containing HTML or JavaScript** must render inert everywhere it is shown: requirements, ADRs and the architecture overview as Markdown, and task titles, run messages and approval summaries as text. Covered by Task 4 (Markdown) and Task 8 (run messages).
2. **The session expiring, or a 401, while the PO is mid-task** returns them to login, and after login to the same page. A 403 (for example, a maintainer pressing Approve) shows the reason, with no redirect loop. Covered by Task 4.
3. **Deciding an approval that was already decided or superseded** (a 409, a double click, a second tab) shows the current state. It does not crash, and it never sends a second decision. Covered by Task 7.
4. **A run's live view across a dropped connection** resumes from the last event, with no duplicates or gaps. It stops when the run finishes, and a run with thousands of events stays responsive (the list is capped). Covered by Task 3 (server) and Task 8 (client).
5. **The control plane being down or slow** (nginx 502, network error) shows a visible "control plane unreachable" banner and retries. It must never show a blank page or a stale success. Covered by Task 4.

---

## File Structure

- **Control plane:**
  - `apps/control-plane/src/openapi/`: `api-contract.decorator.ts`, `openapi.builder.ts`, `response-validation.interceptor.ts`, `openapi.controller.ts`, `openapi.module.ts`.
  - `apps/control-plane/scripts/openapi.mjs`: writes `openapi.json`, with `--check`.
  - Each existing controller gains `@ApiContract`.
  - New and changed read models: `src/planning/plans.read.ts` (plan progress), `src/realtime/` (run SSE), and changes in the runs, approvals and tasks services.
  - `migrations/0007_run_event_seq.sql`.
- **Dashboard:** `apps/dashboard/`.
  - `src/api/`: the generated `schema.d.ts`, `client.ts` and `errors.ts`.
  - `src/app/`: `App.tsx`, `routes.tsx`, `auth.tsx`, `Layout.tsx`, `Unreachable.tsx`.
  - `src/components/`: `Markdown.tsx`, `StatusBadge.tsx`, `Money.tsx`, `ConfirmButton.tsx`.
  - `src/features/{projects,requirements,plans,tasks,approvals,runs}/`.
  - `test/` (MSW handlers and setup), `e2e/smoke.spec.ts`, `nginx.conf`, `Dockerfile`.
- **Runtime:** `services/agent-runtime/src/aether_runtime/telemetry.py` (`record_generation`), and `agents/base.py` calls it.
- **Infrastructure:**
  - `infra/compose/docker-compose.observability.yml`.
  - `infra/otel-collector/config.langfuse.yaml`.
  - The dashboard service in `infra/compose/docker-compose.yml`.
  - `scripts/init-secrets.mjs` gains the Langfuse secrets.
  - The CI job `e2e-smoke`.

---

### Task 1: API contracts and OpenAPI generation

**Files:**
- Create: `apps/control-plane/src/openapi/{api-contract.decorator,openapi.builder,response-validation.interceptor,openapi.controller,openapi.module}.ts`, `apps/control-plane/scripts/openapi.mjs`, `apps/control-plane/openapi.json`
- Modify: every public controller (agents, settings/model-prices, approvals, audit, auth, health, planning, projects, runs, tasks), `src/config/config.ts` (`API_VALIDATE_RESPONSES`, default `false`), `test/integration/harness.ts` (test config sets it `true`), `src/app.module.ts`, root `package.json` (`codegen` and `codegen:check` also run `pnpm --filter @aether/control-plane openapi[:check]`).
- Test: `test/unit/openapi.test.ts`, `test/integration/openapi.test.ts`

**Interfaces:**
- Produces:
  - `ApiContract(c: { summary: string; params?: ZodObject; query?: ZodType; body?: ZodType; response: ZodType | null; status?: number }): MethodDecorator`. A `response` of `null` means no content.
  - `buildOpenApi(app: INestApplication): OpenAPIV3_1.Document`, with `components.schemas.Problem` as the error body.
  - Response schemas exported from each controller file as `<Name>Response` (for example `ProjectResponse` and `RunDetailResponse`). Tasks 2–3 add theirs.
  - `apps/control-plane/openapi.json`, consumed by Task 4.

- [ ] **Step 1: Write the failing tests**
  - Unit, `openapi.test.ts`:
    - `it('documents every public route')`. Boot the module with Nest's `DiscoveryService`, list every handler under `api/v1` whose auth mode is not `service`, and expect every one to carry `@ApiContract` metadata. The failure message lists the missing `METHOD path` entries.
    - `it('maps zod to OpenAPI 3.1')`. Build the document from a test controller with `@ApiContract({ summary: 's', query: z.object({ q: z.string().optional() }), response: z.object({ id: z.string().uuid() }) })`. Expect `openapi === '3.1.0'`, the path to use `{id}` syntax, the query parameter `q` to be `required: false`, the response schema to have `format: 'uuid'`, and every operation to have a `default` response that refs `Problem`.
  - Integration, `openapi.test.ts`:
    - `it('serves the document the build committed')`. `GET /api/v1/openapi.json` is 200 without a session, and deep-equals `openapi.json` on disk.
    - `it('fails a response that breaks its contract')`. Register a test route whose handler returns `{ id: 1 }` against `z.object({ id: z.string() })`, with validation on. Expect a 500, and an `api.response_contract_violation` log line with the route and zod issues.
- [ ] **Step 2: Run and see them fail**
  - Run: `pnpm vitest run --project unit test/unit/openapi.test.ts`.
  - Expected: FAIL, the module `../../src/openapi/...` is not found.
- [ ] **Step 3: Implement the decorator, builder, interceptor, controller and script, then annotate every controller**
  - Use `z.toJSONSchema(schema, { target: 'draft-2020-12', io })`: `io: 'input'` for params, query and body, `'output'` for responses.
  - Response schemas describe the JSON as serialised: dates are `z.string().datetime()` and numeric columns are numbers. Use `toRunDto` and similar for the shape.
  - The interceptor uses `schema.safeParse` on the handler's return value. It skips `StreamableFile`, SSE and 204 responses.
- [ ] **Step 4: Generate and check**
  - Run `pnpm --filter @aether/control-plane openapi`, then `pnpm codegen:check`. Expected: no drift.
  - Run the whole integration suite with validation on: `pnpm --filter @aether/control-plane test:integration`. Expected: all green.
  - Any response mismatch is fixed in the response schema when the payload is right, or in the code when the payload leaks something. For example, `toRunDto` must never include `requestHash` or `idempotencyKey`, and user rows never include password or TOTP fields. Each such fix gets a ledger ruling.
- [ ] **Step 5: Commit** `feat(api): OpenAPI 3.1 from route contracts; responses validated in tests`

### Task 2: Read models the dashboard needs

**Files:**
- Create: `apps/control-plane/src/planning/plans.read.ts`
- Modify:
  - `src/planning/planning.module.ts`: `GET api/v1/projects/:id/plans`.
  - `src/approvals/approvals.service.ts` and its controller: `subject` on the detail.
  - `src/tasks/tasks.service.ts` and its controller: `derivedStatus` on board items, in one query, not one per item.
  - `src/runs/runs.service.ts` and `runs.controller.ts`: list filters and `llmCalls`.
- Test: `test/integration/read-models.test.ts`

**Interfaces:**
- Consumes: `ApiContract` (Task 1); `TasksService.derivedStatus` semantics (doc 12: `PLANNED → IN_PROGRESS → DONE`); `storiesInOrder`, `keyPrefix` and `UNFINISHED_RUN` from `plan-runs.service.ts`.
- Produces:
  - `PlanSummary`:
    ```
    { id, requirementDocumentId, revision, status, approvalId, createdAt, epics, stories, storiesBrokenDown,
      architecture: 'none'|'running'|'awaiting_adrs'|'accepted'|'failed', tlRunning: boolean, pendingAdrs: number,
      lastFailure: { action: 'architecture.failed'|'breakdown.failed', at: string, storyId?: string } | null,
      canResume: boolean }
    ```
    `canResume` is true exactly when `resume` (IN-38) would not return a 409: the plan is approved, no tech-lead run is unfinished, no ADR is pending, and either the latest architecture run did not succeed or a story has no tasks.
  - `ApprovalDetail = Approval & { subject: { type: 'project_plan'; plan: ProjectPlan; status: string } | { type: 'memory_document'; kind: string; title: string; status: string; bodyMd: string } | null }`.
  - `BoardItem = Task & { derivedStatus: 'PLANNED'|'IN_PROGRESS'|'DONE' | null }`, where the value is null for `kind='task'`.
  - `GET /api/v1/runs?projectId&taskId&agentKey&status&limit`.
  - `RunDetail = Run & { promptVersion: { agentVersion, promptSha256 }, llmCalls: { model, inputTokens, outputTokens, cachedTokens, costUsd: number, latencyMs, stopReason, occurredAt }[] }`.

- [ ] **Step 1: Write the failing tests** in `read-models.test.ts`, reusing `planning-sim.ts` and `runtime-sim.ts`:
  - `it('lists plans with progress and canResume')`:
    - A pending plan gives `[{ status: 'pending', architecture: 'none', canResume: false }]`.
    - After approval it gives `architecture: 'running', tlRunning: true, canResume: false`.
    - After 3 failed architecture runs it gives `architecture: 'failed', lastFailure: { action: 'architecture.failed' }, canResume: true`.
    - Then `POST …/resume` returns 200.
  - `it('returns an approval with its subject')`:
    - A plan approval gives `subject.type === 'project_plan'` with `plan.epics.length === 2`.
    - An ADR approval gives `subject: { type: 'memory_document', kind: 'adr', status: 'proposed' }`, with `bodyMd` starting `# ADR:`.
  - `it('derives epic and story status on the board')`:
    - After S1's breakdown, S1 is `IN_PROGRESS`, S2 is `PLANNED` and E1 is `IN_PROGRESS`.
    - Tasks have `derivedStatus: null`.
  - `it('filters runs and shows LLM accounting')`:
    - `GET /runs?projectId=<p>&agentKey=tech-lead` returns only that project's TL runs, and `?status=FAILED` filters.
    - For a run with two `llm_call` events posted through `/internal/v1/runs/{id}/events`: `llmCalls.length === 2`, the models match, `costUsd` is a number, and `promptVersion.promptSha256` matches `/^[0-9a-f]{64}$/`.
- [ ] **Step 2: Run and see them fail**
  - Run: `pnpm vitest run --project integration test/integration/read-models.test.ts`.
  - Expected: 404 on `/plans`, missing `subject`, missing `derivedStatus`, and an unknown query param `projectId` (400).
- [ ] **Step 3: Implement**, with an `@ApiContract` on each route. `PlanSummary` is computed in `plans.read.ts` (`listPlans(projectId): Promise<PlanSummary[]>`), which reuses `countRuns` and `keyPrefix`.
- [ ] **Step 4: Run and see them pass**, then run the full integration suite.
- [ ] **Step 5: Commit** `feat(api): plan progress, approval subjects, derived status, run accounting for the UI`

### Task 3: Run live stream (SSE)

**Files:**
- Create: `apps/control-plane/migrations/0007_run_event_seq.sql`, `src/realtime/{run-stream.controller,run-stream.service,realtime.module}.ts`
- Modify: `src/database/schema.ts` (`runEvents.seq`), `src/app.module.ts`
- Test: `test/integration/run-stream.test.ts`

**Interfaces:**
- Produces:
  - `GET /api/v1/stream/runs/{id}` (session) returns `text/event-stream`.
  - Events:
    - `run.event`, with `id: <seq>` and data `{ seq, step, type, payload, occurredAt }`.
    - `run.status`, with data `{ status, directive, inputTokens, outputTokens, costUsd, durationMs, llmCalls }`, sent on connect and whenever the run's `version` changes.
    - `run.end` after a terminal status, then the server closes the stream.
    - `: keepalive` comments every 15 s.
  - `Last-Event-ID: <seq>` resumes after that seq.

- [ ] **Step 1: Migration.** `ALTER TABLE run_events ADD COLUMN seq bigserial; CREATE UNIQUE INDEX run_events_run_seq ON run_events (run_id, seq);`. One writer per run (the runtime's leased worker) keeps seq in commit order within a run; record this in IN-40.
- [ ] **Step 2: Write the failing tests.** Boot with `t.app.listen(0)` and read the stream with `fetch` plus the session cookie and an `AbortController`. Add a `readSse(res, until)` helper to `test/integration/sse.ts`.
  - `it('streams events in order, then status changes, then ends')`:
    - Post 3 events through the internal events route, then complete the run.
    - Expect, in order: `run.status RUNNING`, `run.event` seq a < b < c, `run.status SUCCEEDED`, `run.end`, then the stream closes.
  - `it('resumes after Last-Event-ID without duplicates')`: reconnect with `Last-Event-ID: <seq of event 2>`; only event 3 is replayed.
  - `it('requires a session and hides unknown runs')`: no cookie returns 401; a random uuid returns 404 (problem+json, sent before the stream starts).
- [ ] **Step 3: Implement** a Nest `@Sse` handler over an RxJS observable. Its poll loop (500 ms) selects `run_events WHERE run_id = $1 AND seq > $cursor ORDER BY seq LIMIT 500`, plus the run's `version`. The loop stops on client close or `run.end`, and each loop releases its DB connection between polls. The nginx proxy needs `X-Accel-Buffering: no`, so set that header.
- [ ] **Step 4: Run and see them pass**, then run the full integration suite. Expected: green.
- [ ] **Step 5: Commit** `feat(realtime): run live stream over SSE with resume`

### Task 4: Dashboard scaffold, typed client, auth, safe Markdown

**Files:**
- Create:
  - `apps/dashboard/{package.json,index.html,vite.config.ts,tsconfig.json,vitest.config.ts}`.
  - `src/main.tsx`, `src/app/{App,routes,auth,Layout,Unreachable}.tsx`, `src/api/{client,errors}.ts`, generated `src/api/schema.d.ts`.
  - `src/components/Markdown.tsx`, `src/styles.css`.
  - `test/{setup,server,handlers}.ts`, `test/app.test.tsx`, `test/markdown.test.tsx`.
- Modify:
  - `eslint.config.mjs`: a `**/*.tsx` block with `eslint-plugin-react-hooks`, and browser globals for `apps/dashboard/src/**`.
  - Root `package.json`: `codegen` and `codegen:check` include `openapi-typescript apps/control-plane/openapi.json -o apps/dashboard/src/api/schema.d.ts`.
  - `.gitignore` gets nothing new (the generated types are committed).

**Interfaces:**
- Consumes: `openapi.json` (Task 1).
- Produces:
  - `api`, an `openapi-fetch` client with `baseUrl: '/'` and `credentials: 'same-origin'`. Middleware adds `x-csrf-token` from `useAuth().csrfToken` to POST, PATCH and DELETE requests. It turns problem+json into `ApiError { status, code, title, detail, errors? }` and a network failure or 502/503/504 into `Unreachable`.
  - `useAuth(): { user, csrfToken, login(email, password, totpCode?), logout() }`.
  - `<RequireAuth>`.
  - `<Markdown source: string />`.
  - `queryClient` (TanStack Query) with `retry` on `Unreachable` only.
  - Route paths: `/login`, `/projects`, `/projects/:projectId` (with tabs `requirements`, `plans`, `board` and `runs`), `/tasks/:taskId`, `/approvals`, `/approvals/:approvalId`, `/runs/:runId`.

- [ ] **Step 1: Write the failing tests.** Use MSW handlers built from typed fixtures (`components['schemas'][...]`), so fixture drift fails the typecheck.
  - `it('logs in and returns to the page that asked')`: visit `/approvals` with `/auth/me` returning 401. Expect the login form. Submit; `POST /auth/login` returns the user and `csrfToken`. Expect the URL to be `/approvals`.
  - `it('asks for a TOTP code when the server requires one')`: login answers 401 with `code: 'MFA_REQUIRED'`. A code field appears, and the resubmission includes `totpCode`.
  - `it('sends the CSRF token on mutations only')`: a POST carries `x-csrf-token: <token>` and a GET does not.
  - `it('shows the reason on 403 without leaving the page')`: a 403 problem shows its `detail` in an alert, with no redirect.
  - `it('shows the unreachable banner and recovers')`: `/auth/me` answers 502, then 200. The banner (role `status`, text "control plane unreachable") shows, then disappears after the retry.
  - `markdown.test.tsx`, `it('renders agent Markdown inert')`: the source `# T\n<img src=x onerror=alert(1)>\n[x](javascript:alert(1))\n<script>alert(1)</script>` renders an `h1`. No `img`, `script` or `[onerror]` element, and no `href` starting `javascript:`. Raw HTML appears as escaped text.
  - `it('has no axe violations on the login page')`, using `vitest-axe`.
- [ ] **Step 2: Run and see them fail**
  - Run: `pnpm --filter @aether/dashboard test`.
  - Expected: FAIL, modules missing.
- [ ] **Step 3: Implement** the scaffold, client, auth provider, layout (nav: Projects, Approvals; user menu with logout), banner and Markdown component.
  - Markdown: `marked` with a renderer that escapes HTML tokens, then `DOMPurify.sanitize(html, { ALLOWED_URI_REGEXP: /^(https?:|mailto:|#|\/)/i })`, inserted with `dangerouslySetInnerHTML`. This is the only place that uses it, and lint forbids it elsewhere (`react/no-danger` with this file as the exception).
  - Plain CSS: a neutral palette, a system font stack, and a focus-visible outline. No inline `style` attributes (CSP `style-src 'self'`).
- [ ] **Step 4: Run and see them pass**, plus `pnpm lint`, `pnpm typecheck`, `pnpm codegen:check` and `pnpm --filter @aether/dashboard build`.
- [ ] **Step 5: Commit** `feat(dashboard): scaffold, typed API client, auth, safe Markdown`

### Task 5: Projects, requirements and plans

**Files:**
- Create: `apps/dashboard/src/features/projects/{ProjectsPage,ProjectPage,NewProjectForm}.tsx`, `features/requirements/{RequirementsTab,RequirementEditor}.tsx`, `features/plans/PlansTab.tsx`
- Test: `apps/dashboard/test/projects.test.tsx`, `test/plans.test.tsx`

**Interfaces:**
- Consumes: `api`, `<Markdown>` (Task 4); `PlanSummary` (Task 2); `POST /projects/{id}/requirements/{rev}/submit`; `POST /projects/{id}/plans/{planId}/resume`.

- [ ] **Step 1: Write the failing tests**
  - `it('creates a project and opens it')`: fill in key and name, then submit. The POST body is `{ key, name }`, and the browser goes to `/projects/<id>`. A 400 shows the `errors[].message` next to its field.
  - `it('writes, previews and submits requirements')`: the editor shows a live `<Markdown>` preview. Save makes a draft, Submit runs the submit call. A 400 for missing `REQ-<n>` shows the server's message, and the editor's hint names the `REQ-<n>` convention.
  - `it('shows plan progress and resumes a stopped plan')`:
    - A plan with `canResume: true, lastFailure.action: 'architecture.failed'` shows "Architecture failed" and an enabled Resume button. Clicking it posts to `/resume` and refetches.
    - A plan with `canResume: false` shows no enabled button. A 409 on resume shows the problem's detail.
  - `it('has no axe violations on the project page')`.
- [ ] **Step 2: Run and see them fail.** Expected: modules missing.
- [ ] **Step 3: Implement.** Lists refetch every 5 s (`refetchInterval: 5000`) while the tab is visible.
- [ ] **Step 4: Run and see them pass**, plus lint and typecheck.
- [ ] **Step 5: Commit** `feat(dashboard): projects, requirements and plan progress with resume`

### Task 6: Task board and task detail

**Files:**
- Create: `apps/dashboard/src/features/tasks/{BoardTab,TaskCard,StoryTree,TaskPage}.tsx`, `src/components/StatusBadge.tsx`
- Test: `apps/dashboard/test/board.test.tsx`

**Interfaces:**
- Consumes: `BoardItem` (Task 2); `GET /tasks/{id}` (`{ task, criteria, dependsOn, dependents }`); `GET /tasks/{id}/transitions`.
- Board layout:
  - Columns in this fixed order: CREATED, PLANNING, READY, ASSIGNED, IN_PROGRESS, IN_REVIEW, AWAITING_HUMAN_APPROVAL, DONE, plus a collapsed "Other" column for every remaining status. A card shows key, title, `requiredRole` and priority.
  - Beside the board, a story tree: epic → story with a `derivedStatus` badge and counts per status.

- [ ] **Step 1: Write the failing tests**
  - `it('places tasks by status and epics/stories by derived status')`: with 3 tasks (READY, PLANNING, PLANNING) and S1 `IN_PROGRESS`, the READY column has 1 card, the PLANNING column has 2, the tree shows `S1 · In progress`, and epics and stories never appear as cards.
  - `it('renders a hostile title as text')`: the title `<img src=x onerror=alert(1)>` appears verbatim, and the document contains no `img`.
  - `it('opens a task with criteria, dependencies and history')`: the detail lists `AC-1`/`AC-2`, the dependency links go to `/tasks/<id>`, and the transitions are shown with actor and time.
  - `it('keeps the board usable with 300 tasks')`: render 300 items. All columns render, and a column with more than 50 cards shows the first 50 plus a "show N more" button.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** The board refetches every 5 s.
- [ ] **Step 4: Run and see them pass**, plus lint and typecheck.
- [ ] **Step 5: Commit** `feat(dashboard): task board with derived story status, task detail`

### Task 7: Approval centre

**Files:**
- Create: `apps/dashboard/src/features/approvals/{ApprovalsPage,ApprovalPage,PlanReview,DocumentReview,DecisionForm}.tsx`, `src/components/ConfirmButton.tsx`
- Test: `apps/dashboard/test/approvals.test.tsx`

**Interfaces:**
- Consumes:
  - `ApprovalDetail` (Task 2).
  - `POST /approvals/{id}/approve` and `POST /approvals/{id}/reject` with `{ note?, totpCode? }`.
  - The step-up kinds come from the server's `MFA_REQUIRED` response; the UI holds no list of its own.
- Produces:
  - `<PlanReview plan />`: epics → stories (user story, criteria, dependsOn), a traceability table (REQ → stories), milestones, open questions and risks.
  - `<DocumentReview doc />`: Markdown.
  - `<DecisionForm onDecide />`: approve, or reject with a note required (at most 2000 characters).

- [ ] **Step 1: Write the failing tests**
  - `it('lists pending approvals with project and kind')`.
  - `it('reviews a plan and approves it once')`: the plan renders its stories and traceability. Double-clicking Approve sends exactly one POST (the button is disabled while pending). On 200 it navigates back to the list.
  - `it('requires a note to reject')`: Reject without a note shows a validation message and sends nothing. With a note, the POST body is `{ note }`.
  - `it('shows the current state when the approval was already decided')`: approve answers 409 `INVALID_TRANSITION` with "Approval is already superseded". The page refetches, shows "Superseded" and disables the decision buttons.
  - `it('asks for a TOTP code on MFA_REQUIRED and retries with it')`.
  - `it('renders an ADR inert')`: an ADR `bodyMd` containing `<script>` contains no script element.
  - `it('has no axe violations on the approval page')`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** The approvals list refetches every 5 s, and the nav shows a pending count.
- [ ] **Step 4: Run and see them pass**, plus lint and typecheck.
- [ ] **Step 5: Commit** `feat(dashboard): approval centre for plans and ADRs`

### Task 8: Runs list and run live view

**Files:**
- Create: `apps/dashboard/src/features/runs/{RunsTab,RunPage,RunUsage,RunEvents,useRunStream}.ts(x)`, `src/components/Money.tsx`
- Test: `apps/dashboard/test/runs.test.tsx`

**Interfaces:**
- Consumes: `RunDetail` and `GET /runs?projectId` (Task 2); the SSE events (Task 3); `POST /runs/{id}/cancel`.
- Produces:
  - `useRunStream(runId): { events: RunStreamEvent[]; status: RunStatusEvent | null; connected: boolean; ended: boolean }`. It uses an `EventSource` on `/api/v1/stream/runs/{id}`, keeps at most the last 1000 events, deduplicates by `seq`, and closes on `run.end`.
  - `<RunUsage run />` shows:
    - Model or models (from `llmCalls`).
    - Prompt version: `agentVersion` and the first 12 characters of `promptSha256`.
    - Tokens: input, output and cached, with thousands separators.
    - Cost estimate in USD to 4 decimals, labelled "estimate".
    - Duration: `durationMs` shown as `1m 05s`.
    - LLM calls, with a per-call table.

- [ ] **Step 1: Write the failing tests.** Use a fake `EventSource` class installed on `window` in the test setup.
  - `it('shows model, prompt version, tokens, cost and duration')`: for the fixture run `{ agentVersion: '1.0.0', promptSha256: 'ab12…', inputTokens: 12345, outputTokens: 678, costUsd: 0.0123, durationMs: 65000 }` with `llmCalls[0].model = 'claude-opus-5-5'`, expect the texts `claude-opus-5-5`, `1.0.0 · ab12`, `12,345`, `$0.0123`, `1m 05s`. This is M2 AC 7 in the UI.
  - `it('streams events live and stops when the run ends')`: emit `run.status RUNNING`, then `run.event` seq 1 and 2, then `run.status SUCCEEDED` and `run.end`. The list shows 2 events, the badge shows Succeeded, and `EventSource.close` was called.
  - `it('drops duplicate events after a reconnect')`: emit seq 1, 2, a reconnect, then 2 and 3. The list shows 1, 2, 3 once each.
  - `it('caps the event list')`: 1500 events leave 1000 rendered and an "older events hidden" note.
  - `it('renders an assistant message as text')`: the message payload `<img src=x onerror=alert(1)>` produces no `img`.
  - `it('cancels a running run after confirmation')`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** The runs tab lists the project's runs (agent, purpose, status, cost, started), refetching every 5 s.
- [ ] **Step 4: Run and see them pass**, plus lint and typecheck.
- [ ] **Step 5: Commit** `feat(dashboard): run list and live run view with usage`

### Task 9: Langfuse (generation spans, optional stack)

**Files:**
- Modify: `services/agent-runtime/src/aether_runtime/telemetry.py` (`record_generation`), `agents/base.py` (`record_llm_call` calls it), `scripts/init-secrets.mjs`, `README.md`, `.github/workflows/ci.yml` (validate both collector configs in the `images` job)
- Create: `infra/compose/docker-compose.observability.yml`, `infra/otel-collector/config.langfuse.yaml`
- Test: `services/agent-runtime/tests/test_telemetry.py`

**Interfaces:**
- Produces: `record_generation(*, run_id: str, agent_key: str, agent_version: str, prompt_sha256: str, purpose: str, resp: ModelResponse, cost_usd: float) -> None`. It emits one span named `llm.generation`, ending now and starting `latency_ms` earlier, as a child of the current `agent_run` span. Its attributes:
  - `gen_ai.system = 'anthropic'`, `gen_ai.request.model`, `gen_ai.response.model`
  - `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`
  - `langfuse.observation.type = 'generation'`, `langfuse.observation.model.name`
  - `langfuse.observation.usage_details` as JSON `{input, output, cache_read_input_tokens, cache_creation_input_tokens}`
  - `langfuse.observation.cost_details` as JSON `{total}`
  - `langfuse.observation.metadata.agent_key`, `.agent_version`, `.prompt_sha256`, `.purpose`, `.run_id`
  - `aether.run_id`
  - No attribute carries prompt or completion text.

- [ ] **Step 1: Write the failing tests**
  - `test_generation_span_carries_usage_and_prompt_version`: with an `InMemorySpanExporter` on a test `TracerProvider`, a `RunContext.record_llm_call(resp)` yields exactly one `llm.generation` span. Its attributes include the model, token counts, `prompt_sha256` and a `cost_details` total equal to the metered cost.
  - `test_generation_span_has_no_text`: no attribute value contains the response's `text`.
  - `test_no_tracer_no_error`: without an SDK provider (no-op tracer), `record_llm_call` still works.
- [ ] **Step 2: Run and see them fail**
  - Run: `uv run pytest services/agent-runtime/tests/test_telemetry.py`.
  - Expected: FAIL, `record_generation` is not defined.
- [ ] **Step 3: Implement**, then the compose overlay and collector config:
  - Overlay: Langfuse v3 `langfuse-web` and `langfuse-worker`, plus their own Postgres, ClickHouse, Redis and MinIO, all on an `observability` network.
    - Each image is pinned to an exact tag current at implementation time.
    - Web is published on `127.0.0.1:3001`.
    - Headless init through `LANGFUSE_INIT_ORG_ID`, `LANGFUSE_INIT_PROJECT_ID`, `LANGFUSE_INIT_PROJECT_PUBLIC_KEY`, `LANGFUSE_INIT_PROJECT_SECRET_KEY`, `LANGFUSE_INIT_USER_EMAIL` and `LANGFUSE_INIT_USER_PASSWORD`, read from secret files.
    - The overlay replaces the collector's config mount with `config.langfuse.yaml`.
  - Collector config: the Jaeger pipeline as today, plus a `traces/langfuse` pipeline. It filters spans to `resource.attributes["service.name"] == "aether-agent-runtime"`, uses the existing redact processor, and exports with `otlphttp/langfuse` to `http://langfuse-web:3000/api/public/otel`, sending `Authorization: Basic ${env:LANGFUSE_OTLP_AUTH}`.
  - `init-secrets.mjs` generates `langfuse_public_key` (`pk-lf-…`), `langfuse_secret_key` (`sk-lf-…`), `langfuse_nextauth_secret`, `langfuse_salt`, `langfuse_encryption_key` (64 hex characters), the ClickHouse, MinIO and Postgres passwords, and `langfuse_admin_password`.
  - Verify the attribute mapping above against Langfuse's OpenTelemetry docs at implementation, and record any rename as a ruling.
- [ ] **Step 4: Verify**
  - `uv run pytest services/agent-runtime` passes, plus ruff and mypy.
  - `docker run --rm -v <repo>/infra/otel-collector:/cfg otel/opentelemetry-collector-contrib:0.167.0 validate --config=/cfg/config.langfuse.yaml` exits 0 (CI runs it for both configs).
  - Live check, run here and never faked:
    1. Run `docker compose -f infra/compose/docker-compose.yml -f infra/compose/docker-compose.observability.yml up -d`.
    2. Run one echo or LLM run.
    3. Query Langfuse's public API (`GET /api/public/observations?type=GENERATION`) with the project keys, and record the model, tokens and cost seen in the ledger.
  - If the laptop can't run the stack, write "not run" in the ledger and the PR. The AC 7 checkbox then stays partly open.
- [ ] **Step 5: Commit** `feat(observability): Langfuse generation spans and optional self-hosted stack`

### Task 10: Packaging, live smoke, docs

**Files:**
- Create: `apps/dashboard/{Dockerfile,nginx.conf,playwright.config.ts}`, `apps/dashboard/e2e/smoke.spec.ts`
- Modify: `infra/compose/docker-compose.yml` (service `dashboard`, image `aether/dashboard:dev`, `127.0.0.1:${AETHER_DASHBOARD_PORT:-8080}:8080`, `depends_on: control-plane`), `.github/workflows/ci.yml` (job `e2e-smoke`), `Makefile` (`smoke-ui`), `README.md`, `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-39..IN-43), `docs/blueprint/15-milestones.md` (AC 7)

**Interfaces:**
- `nginx.conf`:
  - Serves `dist/` with an SPA fallback.
  - `location /api/` proxies to `http://control-plane:3000` with `proxy_buffering off` and a long `proxy_read_timeout` for `/api/v1/stream/`.
  - `location /internal/` returns 404.
  - Headers on every response:
    ```
    Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;
      connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'
    X-Content-Type-Options: nosniff
    Referrer-Policy: no-referrer
    ```
  - Runs as non-root on port 8080.
- `smoke.spec.ts` targets `BASE_URL`, default `http://127.0.0.1:8080`, using an owner created by the CI step.

- [ ] **Step 1: Write the smoke test.** The page collects `console` errors and CSP violation reports (`securitypolicyviolation` listener).
  1. Log in.
  2. Create a project.
  3. Create and submit requirements with the sample fixture. The runtime is not started, so the runs tab shows the project manager's run as QUEUED.
  4. Open Approvals (empty state) and the project's runs tab.
  5. `GET /internal/v1/runs/x/claim` through the dashboard origin returns 404.
  6. Expect zero CSP violations and zero console errors.
- [ ] **Step 2: Run against a stack without the dashboard and see it fail**
  - Run: `docker compose … up -d --wait postgres redis migrate control-plane`, then `pnpm --filter @aether/dashboard exec playwright test`.
  - Expected: FAIL, connection refused on 8080.
- [ ] **Step 3: Implement** the Dockerfile (pnpm build stage → `nginxinc/nginx-unprivileged` pinned), the compose service, the CI job and `make smoke-ui`.
  - The CI job: build images; `up -d --wait` postgres, redis, migrate, control-plane and dashboard; create the owner through `node dist/cli.js create-owner` with the password on stdin; `npx playwright install --with-deps chromium`; run the smoke test.
- [ ] **Step 4: Run the smoke test locally against `make up`.** Expected: PASS, with 0 CSP violations. Then run the full checks: `pnpm lint && pnpm typecheck && pnpm codegen:check && pnpm test && pnpm --filter @aether/control-plane test:integration`, plus the Python checks. Stop `embeddings` during integration.
- [ ] **Step 5: Docs**
  - IN-39..IN-43 rows.
  - Tick M2 AC 7 with the evidence (`runs.test.tsx`, `read-models.test.ts`, `test_telemetry.py`, and the Langfuse live check or "not run").
  - README "Dashboard" section: `make up`, open `http://127.0.0.1:8080`, `make owner`, and the Langfuse overlay command with its resource note.
- [ ] **Step 6: Commit** `feat(dashboard): nginx image with strict CSP, compose service, live smoke; docs`
