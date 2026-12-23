# M6d Dashboard Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close M6 by proving the remaining acceptance criteria: no secrets in any API response (AC 4), inert hostile Markdown under an enforced CSP (AC 5), no serious or critical axe violations on the core screens (AC 6), every brief §12 screen inventoried and backed by the real API (AC 1), and live run events shown within 2 s (AC 2).

**Architecture:** One secret scanner lives in `@aether/contracts`, next to the redactor's patterns. Three things use it:
- the control-plane redactor;
- an integration sweep of every public GET route after the M5 quality flow;
- the Playwright e2e, which captures every `/api` response.

The Playwright smoke is split into focused specs that share a support module:
- live timing, by claiming the queued PM run with the runtime service token and posting events;
- hostile Markdown in a real browser under the nginx CSP;
- axe-core in real Chromium on every screen the stack can reach without the runtime.

A jsdom inventory test renders every routed screen and runs axe on each, so screens that need runtime data are covered too.

**Tech Stack:** NestJS, Vitest + supertest (integration), React + MSW + axe-core (jsdom), Playwright + axe-core (Chromium), nginx.

**Spec:** `docs/blueprint/15-milestones.md` M6 (scope line = the brief §12 screen list; AC 1, 2, 4, 5, 6); `docs/blueprint/13-security-model.md` TH7 (redaction), TH9 (dashboard XSS/CSP); `docs/blueprint/14-testing-strategy.md` (a11y).

## Global Constraints

- "Never fabricate execution or testing evidence." An AC is ticked only with the test that proves it, and only once that test has run green (locally or in CI).
- "Never expose secrets or unrestricted internal credentials in the frontend."
- No migrations, and no new runtime dependencies in the dashboard production bundle. Test-only dev deps are allowed.
- Agent text is always plain text (`AgentText`). Markdown goes only through `components/Markdown.tsx`.
- Landing page stays `/overview`. The e2e must keep passing against the CI stack (no agent-runtime, no executor).
- Eval fixtures and test fixtures must not contain provider-format keys. Synthetic secret samples for scanner tests are built at runtime by string concatenation (for example `'sk-' + 'ant-' + 'x'.repeat(24)`), never written literally.
- Write files with LF line endings. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Secret-like values that legitimately appear.** For example `inputDigest` sha256 hex, the OpenAPI document, base64url ids and cursors. The scanner must not flag a 64-char hex digest or a UUID; the unit test pins that.
2. **A new GET route added later with an unknown path parameter.** The sweep must fail with "no sample for {param}" rather than silently skipping it; the sweep test asserts the fail-closed behaviour on a fake path.
3. **Binary artifact content in the sweep.** `/artifacts/{id}/content` is octet-stream and is scanned as UTF-8 text, not skipped.
4. **A link in Markdown with mixed-case or whitespace-obfuscated schemes** (`JaVaScRiPt:`, `java\tscript:`, `&#106;avascript:`, `vbscript:`, `data:text/html`). Each must end without an executable href; this is the unit corpus.
5. **An event that arrives while the run page is still connecting.** The timing e2e starts its clock only after the stream reports it is connected, and each event's text is unique, so a stale row can't satisfy the wait.

---

### Task 1: One secret scanner, shared by the redactor

**Files:**
- Create: `packages/contracts/src/secret-scan.ts`
- Modify: `packages/contracts/src/index.ts` (export), `apps/control-plane/src/common/redaction.ts` (import the patterns)
- Test: `packages/contracts/test/secret-scan.test.ts`

**Interfaces:**
- Produces:
  - `SECRET_PATTERNS: readonly { name: string; source: string }[]`, a regex source without flags. It holds the seven patterns now in `redaction.ts`, plus:
    - `argon2-hash` (`\$argon2(?:id|i|d)\$`);
    - `otpauth-uri` (`otpauth://`);
    - `bearer-header` (`\bBearer\s+[A-Za-z0-9._~+/-]{20,}`).
  - `findSecrets(text: string, known?: Iterable<string>): string[]` returns one entry per hit, `"<pattern name>"` or `"known:<first 4 chars>…"`, and never the value itself. Known values shorter than 8 characters are ignored. A known value also matches in its JSON-escaped form.
  - `findSecretsIn(value: unknown, known?: Iterable<string>): string[]` returns `JSON.stringify(value)` scanned, with hits prefixed by the JSON path of the first string that contains them (`"$.items[2].token: known:abcd…"`).
- `redaction.ts` keeps its exported API (`registerSecret`, `scrub`, `REDACTED`, `REDACT_PATHS`, `_resetKnownSecrets`). Its `PATTERNS` become `SECRET_PATTERNS.map((p) => new RegExp(p.source, 'g'))`, with the `$argon2`/`otpauth`/Bearer patterns scrubbed too. Add `registeredSecrets(): string[]` for tests.

- [ ] **Step 1: Write the failing tests** in `secret-scan.test.ts`:
  - `it('flags every credential shape')`: one runtime-built sample per pattern name. Expect `findSecrets(sample)` to contain that name.
  - `it('ignores digests, uuids and ids')`: `findSecrets('a'.repeat(64) + ' ' + crypto.randomUUID() + ' ' + randomBytes(32).toString('base64url'))` toEqual `[]`.
  - `it('flags known values, also JSON-escaped, never echoing them')`: a known `"line1\nline2-secret"` found inside `JSON.stringify({ k: known })`. The result must not contain the value.
  - `it('reports the JSON path')`: `findSecretsIn({ a: [{ b: 'x' + known }] }, [known])` toEqual `['$.a[0].b: known:line…']`.
  - `it('ignores short known values')`.
- [ ] **Step 2: Run** `pnpm --filter @aether/contracts exec vitest run test/secret-scan.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `secret-scan.ts`, export it from `index.ts`, and switch `redaction.ts` to it.
- [ ] **Step 4: Run** the contracts tests and the control-plane unit project (`pnpm --filter @aether/control-plane exec vitest run --project unit`). Expected: PASS; the existing redaction unit tests stay green.
- [ ] **Step 5: Commit** `feat(contracts): shared secret scanner; redactor uses it`.

### Task 2: AC 4 — sweep every public GET response after the quality flow

**Files:**
- Create: `apps/control-plane/test/integration/secret-sweep.ts` (the sweep helper)
- Modify: `apps/control-plane/test/integration/e2e-quality-flow.test.ts` (a second `it` in the same file, sharing its harness and the data the first `it` left behind)

**Interfaces:**
- Consumes: `findSecretsIn` and `findSecrets` (Task 1); `registeredSecrets()` (Task 1); `OWNER`, `login` (harness).
- Produces: `sweepGetRoutes(opts: { http: SuperAgentLike; openapi: OpenApiDoc; samples: Record<string, string>; known: string[]; skip?: string[] }): Promise<{ checked: string[]; hits: string[] }>`.
  - It visits every `get` operation in `openapi.paths` whose path starts with `/api/v1/` and is not in `skip`.
  - Each `{param}` is replaced from `samples[param]`. If the param has no sample, it throws `Error('no sample for {param} in {path}')`.
  - Non-2xx responses (other than 404) are recorded as hits (`"<path>: status <n>"`), so a broken route can't hide.
  - JSON bodies are scanned with `findSecretsIn`, other bodies with `findSecrets` over their UTF-8 text.
  - `skip` holds `/api/v1/stream/**`, which is SSE, already covered by `run-stream.test.ts` and scanned in the e2e.

- [ ] **Step 1: Write the failing test** `it('no API response carries a secret or token value (M6 AC 4)')`. It runs after the flow `it`, reusing the logged-in PO.
  - `samples` are filled from the DB. Each sample is the newest row of its table:
    - `id` → resolved per resource. The helper takes `samples` keyed `"<resource>.id"` (for example `projects.id`, `runs.id`, `tasks.id`, `pull-requests.id`, `approvals.id`, `qa-reports.id`, `test-runs.id`, `artifacts.id`, `dead-letters.id`, `security-findings.id`, `requirements.id`), where the resource is the path segment before `{id}`.
    - Other params by name: `key`, `toolCallId`, `taskId`, `projectId`, and so on.
  - Insert one dead letter and one tool-call event pair if the flow left none, so every route returns 200.
  - `known` = `registeredSecrets()` ∪ the owner password ∪ every `users.password_hash`, `totp` secret column, session token and agent-token hash in the DB (read with the owner pool) ∪ every capability token the flow's `claim()` calls returned. Collect those through a wrapper around `runtime-sim.claim` in this file.
  - Assert `checked.length` ≥ the number of GET `/api/v1/` paths minus skips, and `hits` toEqual `[]`.
  - Also `it('the sweep fails closed on an unknown path parameter')`: `sweepGetRoutes` over `{ paths: { '/api/v1/x/{nope}': { get: {} } } }` rejects with `/no sample for nope/`.
- [ ] **Step 2: Run** `pnpm exec vitest run --project integration test/integration/e2e-quality-flow.test.ts` from `apps/control-plane`. Expected: FAIL (helper missing). After the helper exists, any real hit is a finding: fix the route that leaks; don't loosen the scanner.
- [ ] **Step 3: Implement** `secret-sweep.ts`.
- [ ] **Step 4: Run** the same command. Expected: 3 tests PASS. A local ECONNRESET is environmental (memory ruling): rerun the file alone.
- [ ] **Step 5: Commit** `test(m6): sweep every API response for secrets after the quality flow (AC 4)`.

### Task 3: AC 5 — hostile Markdown corpus, API security headers, no inline script in the build

**Files:**
- Modify: `apps/dashboard/test/markdown.test.tsx`; `apps/control-plane/src/bootstrap.ts` (headers middleware)
- Create: `apps/dashboard/test/build-csp.test.ts`; `apps/control-plane/test/integration/security-headers.test.ts`

**Interfaces:**
- Produces:
  - every control-plane HTTP response carries `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`;
  - JSON responses also carry `Cache-Control: no-store`, except when a handler has already set its own.
  - The headers are set in a plain Express middleware registered first in `bootstrap.ts`.

- [ ] **Step 1: Write the failing tests:**
  - **`markdown.test.tsx` corpus.** Add `it.each(HOSTILE)('renders %s inert')` over:
    - `[x](JaVaScRiPt:alert(1))`;
    - `[x](java\tscript:alert(1))`;
    - `[x](&#106;avascript:alert(1))`;
    - `[x](vbscript:msgbox(1))`;
    - `[x](data:text/html;base64,PHNjcmlwdD4=)`;
    - `<svg onload=alert(1)>`;
    - `<iframe src=//evil>`;
    - `<a href="javascript:alert(1)">a</a>`;
    - `![i](javascript:alert(1))`;
    - `<form action=//evil><button>go</button></form>`;
    - `<details open ontoggle=alert(1)>`;
    - `[x](//evil.example)`, a protocol-relative link.

    Each case asserts:
    - no element has an `on*` attribute;
    - no `script, iframe, svg, form, object, embed, img[src^="javascript"]`;
    - every `href`/`src` matches `/^(https?:|mailto:|#|\/(?!\/))/i`, or is absent.
  - **`build-csp.test.ts`.** `it('index.html has no inline script or style')`: read `apps/dashboard/index.html`. Expect every `<script>` to have a `src` and the file to have no `<style>` and no `style=` attribute.
  - **`security-headers.test.ts`.** `it('API responses carry nosniff, a deny-all CSP and no-store')`: `GET /api/v1/auth/session` (401) and `GET /healthz` both carry the three headers.
- [ ] **Step 2: Run** `pnpm --filter @aether/dashboard exec vitest run test/markdown.test.tsx test/build-csp.test.ts`, and the integration file. Expected: the header test FAILs. Markdown cases that already pass are recorded in the ledger as "already inert". Any case that fails is fixed in `Markdown.tsx`'s sanitiser options.
- [ ] **Step 3: Implement** the middleware (and any sanitiser change).
- [ ] **Step 4: Run** both again. Expected: PASS. Then run the full dashboard suite.
- [ ] **Step 5: Commit** `feat(m6): hostile Markdown corpus, API security headers (AC 5)`.

### Task 4: AC 1 + AC 6 (jsdom) — screen inventory with axe on every screen; no mocks in the production build

**Files:**
- Create:
  - `apps/dashboard/src/app/inventory.ts`, the brief §12 list as data;
  - `apps/dashboard/test/inventory.test.tsx`;
  - `apps/dashboard/test/no-mocks.test.ts`.
- Modify: `apps/dashboard/test/fixtures.ts` / `handlers.ts` only where a screen lacks a fixture.

**Interfaces:**
- Produces: `SCREENS: readonly { screen: string; path: string; heading: RegExp | string; api: string[] }[]` in `inventory.ts`, one entry per brief §12 screen:
  - org overview `/overview`;
  - projects `/projects`;
  - repositories `/projects/:id/repositories`;
  - agents `/agents`, plus definitions/prompts/versions/eval results at `/agents/:key`;
  - task board `/projects/:id/board`;
  - task detail timeline `/tasks/:id`;
  - live run view `/runs/:id`;
  - agent communication history (the project's communications tab);
  - PR view with evidence chain `/pull-requests/:id`;
  - review findings (the PR's reviews section);
  - QA reports `/qa-reports/:id`;
  - approval centre `/approvals`, plus `/approvals/:id`;
  - execution logs (`/runs/:id` events + `/test-runs/:id`);
  - cost monitoring `/costs`;
  - settings `/settings`;
  - DLQ management `/dead-letters`.

  Read the real tab names and headings from `routes.tsx` and the pages while filling it. `api` lists the `/api/v1/...` paths the screen reads, and each must exist in `openapi.json`. This module is imported by tests only, so no production code reads it. Ruling: it lives in `src/app` so the inventory sits next to the routes.
- [ ] **Step 1: Write the failing tests:**
  - `inventory.test.tsx`, `it.each(SCREENS)('$screen renders from the API and has no serious or critical axe violations')`:
    - `renderApp(path with fixture ids)`;
    - await the heading;
    - `expect(await seriousAxe(container)).toEqual([])`.
  - Add `seriousAxe` to `test/axe.ts`. It is `axeViolations` filtered to impact `serious` or `critical`.
  - `it('every inventory API path is in the OpenAPI document')`: each `api` entry is a key of `openapi.json` `paths`.
  - `no-mocks.test.ts`, `it('production sources import no mocks or fixtures')`:
    - walk `src/**/*.{ts,tsx}`;
    - no import specifier matches `/^msw|\/test\/|fixtures/`;
    - no `MOCK`/`mock` identifiers in `src/api`.
  - `it('the production bundle carries no MSW')`, skipped when `dist/` is absent. When present, no file in `dist/assets` contains `mockServiceWorker` or `msw`.
- [ ] **Step 2: Run** `pnpm --filter @aether/dashboard exec vitest run test/inventory.test.tsx test/no-mocks.test.ts`. Expected: FAIL (inventory missing). After that, an axe violation is a finding: fix the markup (labels, landmarks, heading order). Don't disable the rule.
- [ ] **Step 3: Implement** `inventory.ts` and any fixtures and markup fixes.
- [ ] **Step 4: Run** the full dashboard suite and `pnpm --filter @aether/dashboard build`, then rerun `no-mocks.test.ts` so the bundle check runs. Expected: PASS.
- [ ] **Step 5: Commit** `test(dashboard): brief §12 screen inventory with axe on every screen (AC 1, AC 6)`.

### Task 5: Real-browser e2e — live timing (AC 2), hostile Markdown under CSP (AC 5), axe (AC 6), response capture (AC 4)

**Files:**
- Create:
  - `apps/dashboard/e2e/support.ts`;
  - `apps/dashboard/e2e/live-run.spec.ts`;
  - `apps/dashboard/e2e/hostile-markdown.spec.ts`;
  - `apps/dashboard/e2e/a11y.spec.ts`.
- Modify:
  - `apps/dashboard/e2e/smoke.spec.ts`, to use support;
  - `apps/dashboard/playwright.config.ts` (`workers: 1`, `fullyParallel: false`);
  - `.github/workflows/ci.yml` e2e-smoke: `pnpm --filter @aether/contracts build` before Playwright, and `CONTROL_PLANE_URL: http://127.0.0.1:3000`.

**Interfaces:**
- Consumes: `findSecretsIn`, `findSecrets` (Task 1); `SCREENS` is not imported (the e2e visits only reachable screens).
- Produces, in `support.ts`:
  - `guard(page): { assertClean(): Promise<void> }`, which installs the console, pageerror and CSP-violation listeners from the current smoke test and also collects every `/api/` response body. On `assertClean` it expects no console errors, no CSP violations, and `findSecretsIn` hits over all bodies toEqual `[]`. The known values are every non-empty file in `infra/compose/secrets/` plus `AETHER_OWNER_PASSWORD`.
  - `login(page)`;
  - `newProject(page, key): Promise<string>`, which returns the project id from the URL;
  - `submitRequirements(page, markdown)`;
  - `runtimeToken(): string`, read from `infra/compose/secrets/runtime_service_token`.
- [ ] **Step 1: Write the specs:**
  - **`live-run.spec.ts`**, `test('live run view shows LLM calls, tool calls and narration within 2 s (M6 AC 2)')`. It skips without credentials.
    - Create a project, submit `sample-shop.md`, and read the PM run id from the Runs tab link.
    - `POST {CONTROL_PLANE_URL}/internal/v1/runs/{id}/claim` with `Authorization: Bearer runtimeToken()` and `{ workerId: 'e2e' }`, giving the `capabilityToken`.
    - Open `/runs/{id}` and wait for its connected state. Read the indicator text from `RunPage.tsx`; add an accessible status if none exists.
    - For each of an `llm_call` (model `e2e-model-<key>`), a `tool_call_started` (tool `e2e_probe_<key>`) and a `message` (text `narration <key>`):
      - `t0 = Date.now()`;
      - POST `/internal/v1/runs/{id}/events` with the capability token and a contract-valid event (`at` = now, a fresh `eventId`);
      - `await expect(page.getByText(unique)).toBeVisible({ timeout: 2000 })`;
      - record `Date.now() - t0` and assert it is `< 2000`.
    - Log the three latencies with `test.info().annotations` so CI shows the measured evidence.
    - End by POSTing `/fail` with a `TRANSIENT_INFRA` error. Read the semantics in `runs.service.ts` and pick the call that leaves the run terminal or re-queued without side effects; ledger the choice.
    - `guard.assertClean()`.
  - **`hostile-markdown.spec.ts`**, `test('hostile Markdown executes nothing under the enforced CSP (M6 AC 5)')`.
    - `addInitScript` defines `window.__pwned = []` and wraps `alert`, `confirm` and `prompt` to push to it.
    - Create a project whose requirements are the Task 3 corpus joined, plus `<script>window.__pwned.push('script')</script>` and `<img src=x onerror="window.__pwned.push('img')">`.
    - Save the draft and view it rendered, in the editor preview and in the requirements tab.
    - Expect `window.__pwned` toEqual `[]`, the response CSP header to contain `script-src 'self'` and `object-src 'none'`, and no `javascript:` href in `.markdown a`.
    - `guard.assertClean()`.
  - **`a11y.spec.ts`**, `test('no serious or critical axe violations on the core screens (M6 AC 6)')`.
    - Inject axe with `await page.evaluate(axeSource)`. The source is read from `require.resolve('axe-core/axe.min.js')`. CDP evaluation is not subject to the page CSP. Ruling: no new `@axe-core/playwright` dependency.
    - Visit `/overview`, `/projects`, a new project's tabs (requirements, board, runs, repositories, communications), `/approvals`, `/agents`, `/agents/project-manager`, `/costs`, `/dead-letters`, `/settings`, the PM run page, and the login page (before login).
    - On each, `axe.run(document)` with color-contrast enabled. Expect violations with impact serious/critical toEqual `[]`. The failure message lists the id and targets.
  - **`smoke.spec.ts`**: replace its inline listeners with `guard`, keep every assertion, and call `assertClean()`.
- [ ] **Step 2: Typecheck** `pnpm --filter @aether/dashboard exec tsc -p tsconfig.json --noEmit`. Include `e2e` if the tsconfig does; otherwise check with `pnpm exec playwright test --list`. Expected: 4 tests listed, no errors. These specs need the CI stack. Ruling: they run in CI's e2e-smoke job, which is the RED/GREEN evidence. Locally, the `aether` dev stack is not touched.
- [ ] **Step 3: Push the branch and read the e2e-smoke result.** Any real failure (an axe colour-contrast violation, latency ≥ 2 s, a leak) is fixed at its cause in the dashboard CSS, markup or server, then pushed again. Don't raise the 2000 ms budget or disable rules.
- [ ] **Step 4: Commit** `test(e2e): live 2 s timing, hostile Markdown under CSP, axe, response secret scan (M6 AC 2, 4, 5, 6)`.

### Task 6: Docs — tick M6 and record IN-119

**Files:** Modify `docs/blueprint/15-milestones.md`, `docs/blueprint/IMPLEMENTATION-NOTES.md`, `README.md`.

- [ ] **Step 1:** Tick M6 AC 1, 2, 4, 5 and 6, each with its test names (as AC 3 and 7 are written), **only after** CI ran them green. Mark the M6 heading done if all seven are ticked.
- [ ] **Step 2:** Add an IN-119 row covering:
  - the shared scanner and the redactor;
  - the sweep and its fail-closed param table;
  - the API security headers;
  - the inventory module;
  - the e2e specs (the timing method: claim + post, measured from POST to visible);
  - axe through CDP evaluation;
  - the core-screen list.
- [ ] **Step 3:** Add an M6d paragraph to the README.
- [ ] **Step 4: Run** `pnpm lint && pnpm typecheck && pnpm codegen:check && pnpm test`. Expected: exit 0.
- [ ] **Step 5: Commit** `docs(m6d): tick M6 AC 1, 2, 4, 5, 6; IN-119`.
