# M4a — GitHub App Foundation Implementation Plan

> Reviewed and approved 2026-12-22 under the PO's standing authorization (clarified: the local form, the optional profile on the GitHub form, public-only fetch until M4b, the codegen step).

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Connect Aether to a GitHub App. The control plane signs App JWTs, mints narrow installation tokens that it holds only in memory, syncs installations, lets the PO connect a discovered repository and enable it only when its default branch is protected (or an override approval exists), and accepts signed webhooks once each.

**Architecture:**
- **`GithubModule` (control plane):** sole holder of the App private key and the webhook secret (Docker secrets). `AppAuth` signs RS256 JWTs with `jose`. `GithubClient` wraps `fetch` with rate-limit tracking, retries and a per-installation circuit breaker. `TokenBroker` mints installation tokens scoped to repository ids and permissions, cached in memory per (installation, repos, permissions) until 5 minutes before expiry.
- **Installations and repositories:** installations are synced from the App (`GET /app/installations`) on demand and from `installation` webhooks into `github_installations`. A connected GitHub repository is a `repositories` row with `source = 'github'`, disabled until `:enable` passes the branch-protection check or an approved override.
- **Webhooks:** `POST /webhooks/github` verifies `X-Hub-Signature-256` over the raw body (constant time), inserts into `webhook_deliveries` with `ON CONFLICT DO NOTHING`, enqueues `github-events {deliveryId}` and answers 202. A BullMQ worker in the control plane processes `installation` and `installation_repositories`; the other events are stored and marked `ignored` until M4c.
- **Without an App** (no `GITHUB_APP_ID`), everything else runs as before: the GitHub routes answer 503 `GITHUB_NOT_CONFIGURED`, and local repositories (IN-12, IN-44) keep working.

**Tech Stack:** NestJS 12 + Drizzle, `jose` (RS256), Node `fetch`, BullMQ 6, an in-process fake GitHub HTTP server for tests.

**Spec:** `docs/blueprint/10-github-integration.md` §1–4 and §9; 03 §2 (`GithubModule`, `RepositoriesModule`) and §4 (`github-events` queue); 08 (`github_installations`, `repositories`, `webhook_deliveries`); 09 (`/github/installations*`, `/repositories/{id}:enable|:disable|:verify`, PATCH, §5 webhooks, §6 error codes); 13 (secrets table, TH8, PROHIBITED row); 14 (GitHub integration row); 15 M4 AC 1 and 6.

## M4 sub-plans

| Sub-plan | Scope | M4 AC |
|---|---|---|
| **M4a GitHub App foundation** (this plan) | App config + registration guide (manifest), App JWT, `GithubClient` (rate limits, backoff, circuit breaker), token broker, installation sync, repository discovery + connect, enable/disable/verify with the branch-protection gate and override approval, daily re-verify, webhook ingress (HMAC, dedup, 202, async worker), installation events | 1, 6 |
| M4b Push and PRs | Platform branch names (`feature/AE-n-slug`), executor fetch/push with a token from an in-memory credential helper, branch policy, `.github/workflows` rejection surfaced as a policy finding, PR ensure (T6) with the rendered 9-section body and an evidence-based tests table, diff retrieval, `pull_requests` / `pr_commits`, a fake GitHub container for e2e | 2, 3 |
| M4c Sync and reviews | Reconciliation poller (ETags), `pull_request` / `push` / `check_suite` processing, head-SHA staleness (T20), merged/closed handling (T17 path), external pushes, review posting (never `APPROVE`), the token scan of every store | 4, 5, 7 |

Order: M4a → M4b → M4c.

## Global Constraints

- "The GitHub integration service must own privileged GitHub credentials." The App private key and webhook secret are read only by the control plane (`readSecret`, registered with the redactor); never sent to the runtime, executor (M4a), dashboard or Postgres.
- Installation tokens (`ghs_…`) live only in process memory; never in the DB, outbox payloads, audit data, run events, logs or HTTP responses.
- App permissions are exactly doc 10 §2: Metadata R, Contents RW, Pull requests RW, Checks R, Commit statuses R, Issues R (optional); **Workflows None, Administration None**.
- App JWT: RS256, `iat` = now − 60 s, `exp` ≤ now + 10 min, `iss` = App id.
- Tokens are minted per operation class with the narrowest permissions and `repository_ids`; cached until 5 minutes before `expires_at`.
- Webhook HMAC: `sha256=` + hex HMAC-SHA256 of the raw body with the webhook secret, compared with `timingSafeEqual`; an invalid or missing signature → 401, payload not stored, attempt logged (delivery id, event, no payload).
- Webhook 202 within 1 s; processing is asynchronous on `github-events` (8 attempts, exponential).
- Enable refuses a GitHub repository whose default branch does not both block direct pushes and require a PR review, unless an approved override approval exists; re-verified daily.
- Error codes from doc 09 §6: `UPSTREAM_GITHUB` (502) for GitHub failures; `UPSTREAM_EXECUTOR` replaces M3e's `UPSTREAM_UNAVAILABLE` (same 503 semantics).
- Every migration is additive; the app role gets table privileges through the default privileges of 0001.

## Decisions this plan makes (record as IN-72..IN-76)

- **IN-72 App config and registration:** env `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_API_URL` (default `https://api.github.com`), secrets `GITHUB_APP_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET` (`_FILE`). GitHub is configured only when the App id, key and webhook secret are all set; a partial configuration fails startup. `infra/github/app-manifest.json` carries the exact permissions and events for GitHub's manifest flow; `docs/github-app.md` is the registration guide. `pnpm secrets:init` writes a webhook secret and an empty key file.
- **IN-73 Client and broker:** `GithubClient` retries 5xx and network errors 3 times with exponential backoff and jitter (base 500 ms), honours `retry-after` / `x-ratelimit-reset` for 403/429 rate limits up to 60 s per call, records `x-ratelimit-remaining` per installation, and opens a per-installation circuit after 5 consecutive failures for 60 s (calls fail fast with `UPSTREAM_GITHUB`). `TokenBroker.token({installationId, repositoryIds, permissions})` is the only way to an installation token.
- **IN-74 Installations and connect:** `github_installations` rows are upserted from `GET /app/installations` (on `GET /api/v1/github/installations`) and from `installation` webhooks (`created`, `deleted`, `suspend`, `unsuspend`, `new_permissions_accepted`). `GET /api/v1/github/installations/{id}/repositories` lists `GET /installation/repositories` with a metadata-read token. `POST /projects/{id}/repositories` accepts either the IN-12 local form or `{installationId, githubRepoId, executionProfile?}` (`installationId` = GitHub's numeric id; the profile is optional, and a repository without one gets no workspaces, IN-44); the GitHub form reads the repository from GitHub (full name, default branch) and stores `source 'github'`, `clone_url https://github.com/<full name>.git`, `enabled false`. Until M4b gives the executor a fetch token, provisioning a GitHub repository fetches its https URL without credentials (public repositories only).
- **IN-75 Enablement gate:** the check reads `GET /repos/{o}/{r}/rules/branches/{default}` (rulesets; Metadata read) and, when the App can, classic protection `GET /repos/{o}/{r}/branches/{b}/protection`. Protected = a `pull_request` rule with `required_approving_review_count ≥ 1` (a required PR also blocks direct pushes), or classic protection with `required_pull_request_reviews.required_approving_review_count ≥ 1`. Without Administration read, classic protection is unverifiable (403) and counts as unprotected: the PO uses a ruleset or an override. A refused `:enable` answers 409 `GUARD_FAILED` with the reasons and the id of a pending `sensitive_operation` approval (subject `repository`, details `{reason: 'branch_protection_override', findings}`), created once and reused. `:enable` with that approved approval enables with `protection_override_approval_id` set. `:verify` re-checks and records `branch_protection_verified_at` and `protection` (jsonb findings); the daily re-verify disables a repository whose protection was lost and has no approved override (`repository.protection_lost`). Local repositories (IN-12) have no GitHub gate: nothing is ever pushed to them.
- **IN-76 Webhooks:** raw-body route, verification, `webhook_deliveries` insert (dedup), 202; worker statuses `processed`, `ignored` (event without a consumer yet), `failed` (error text). `installation.deleted` / `suspend` mark the installation (`suspended_at`, deleted → `deleted_at`) and disable its repositories; `installation_repositories.removed` disables the removed repositories (`repository.access_removed` audit). Pausing their tasks waits for M4c.

## Review Focus

1. A webhook whose body is re-serialised before hashing (JSON parsed then stringified), or a signature compared with `===`: verification must use the exact raw bytes and constant-time comparison; a missing header is 401, never 500.
2. Two deliveries with the same `X-GitHub-Delivery` arriving at the same time: exactly one row, one job, one processing.
3. A token leaking through an error path: a GitHub 4xx body, a thrown error message or a log line carrying `Authorization: token ghs_…` must be scrubbed; no token in any DB column after the integration suite (scan `webhook_deliveries`, `audit.events`, `outbox_events`, `repositories`).
4. GitHub flapping (502, 429 with `retry-after`, a network reset) during `:enable`: the repository stays disabled and the PO gets 502 `UPSTREAM_GITHUB`; it is never enabled on a failed check.
5. An override approval for another repository, still pending, rejected or superseded: `:enable` refuses it.

## File Structure

- Create `apps/control-plane/migrations/0012_github.sql`; modify `src/database/schema.ts`.
- Create `src/github/`: `github.module.ts`, `app-auth.ts`, `github.client.ts`, `token-broker.ts`, `installations.service.ts`, `github.controller.ts`, `webhooks.controller.ts`, `webhook-signature.ts`, `github-events.worker.ts`, `branch-protection.ts`.
- Create `src/repositories/`: `repositories.module.ts`, `repositories.service.ts`, `repositories.controller.ts` (enable/disable/verify/PATCH, connect moves here from projects; the `POST /projects/{id}/repositories` path stays the same).
- Modify `src/config/config.ts`, `src/common/problem.ts`, `src/bootstrap.ts` (raw body for `/webhooks/github`), `src/queue/queue.module.ts` (`github-events`), `src/app.module.ts`, `src/development/development.policy.ts` (error code rename), `scripts/init-secrets.mjs`, `infra/compose/docker-compose.yml`.
- Create `test/integration/fake-github.ts`, `test/integration/github.test.ts`, `test/unit/github-client.test.ts`, `test/unit/webhook-signature.test.ts`, `test/unit/branch-protection.test.ts`.
- Create `infra/github/app-manifest.json`, `docs/github-app.md`.

---

### Task 1: Schema, config, error codes

**Files:** Create `migrations/0012_github.sql`; modify `schema.ts`, `config.ts`, `problem.ts`, `development.policy.ts`, `scripts/init-secrets.mjs`, compose; tests `test/unit/config.test.ts` (extend), `test/integration/development.test.ts` (code rename).

**Interfaces:**
- Produces: tables `githubInstallations`, `webhookDeliveries`; `repositories.source ('local'|'github')`, `repositories.protection` (jsonb, nullable), `repositories.protectionOverrideApprovalId`; `AppConfig.github: {appId: number; slug: string; apiUrl: string; privateKeyPem: string; webhookSecret: string} | null`; `problems.upstreamGithub(detail)` (502 `UPSTREAM_GITHUB`), `problems.upstreamExecutor(detail)` (503 `UPSTREAM_EXECUTOR`), `problems.githubNotConfigured()` (503 `GITHUB_NOT_CONFIGURED`).

- [ ] **Step 1: Failing tests.** `config.test.ts`: `github` is null with none of the three set; all three set → `{appId: 123, slug: 'aether-test', apiUrl: 'https://api.github.com', …}`; only the id set → throws `GitHub App configuration is incomplete`; an empty key file counts as unset. `development.test.ts`: the head-unavailable completion answers `code: 'UPSTREAM_EXECUTOR'`.
- [ ] **Step 2: Run** `pnpm exec vitest run test/unit/config.test.ts` and the development integration file. Expected: FAIL.
- [ ] **Step 3: Implement.** Migration: `github_installations (id uuid PK, installation_id bigint UNIQUE NOT NULL, account_login text NOT NULL, account_type text NOT NULL, permissions jsonb NOT NULL, events text[] NOT NULL DEFAULT '{}', repository_selection text, suspended_at timestamptz, deleted_at timestamptz, created_at, updated_at)`; `ALTER TABLE repositories ADD source text NOT NULL DEFAULT 'local' CHECK (source IN ('local','github')), ADD protection jsonb, ADD protection_override_approval_id uuid REFERENCES approvals(id), ADD CONSTRAINT repositories_installation_fk FOREIGN KEY (installation_id) REFERENCES github_installations(id)`; unique index `(project_id, github_repo_id) WHERE github_repo_id IS NOT NULL`; `webhook_deliveries` per doc 08 (`delivery_id text PK, event, action, installation_id bigint, payload jsonb NOT NULL, signature_valid boolean NOT NULL, status CHECK (received|processed|ignored|failed), received_at, processed_at, error`). Config reads the five values; `init-secrets.mjs` writes `github_webhook_secret` (32 random bytes hex) and an empty `github_app_private_key.pem` if absent; compose mounts both as secrets on control-plane with `GITHUB_*_FILE`. Rename the code in `problem.ts` and the development policy.
- [ ] **Step 4: Run** the same tests plus `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): schema, App configuration and upstream error codes`.

### Task 2: App JWT, GitHub client, token broker

**Files:** Create `src/github/app-auth.ts`, `github.client.ts`, `token-broker.ts`, `test/integration/fake-github.ts`; test `test/unit/github-client.test.ts`.

**Interfaces:**
- Consumes: `AppConfig.github`.
- Produces: `AppAuth.jwt(): Promise<string>`; `GithubClient.request<T>(method, path, opts: {auth: 'app' | {token: string}; installationId?: number; body?; headers?; etag?}): Promise<{status: number; data: T; etag?: string; headers: Headers}>` (throws `GithubError {status, code: 'UPSTREAM_GITHUB' | 'NOT_FOUND' | 'FORBIDDEN' | 'RATE_LIMITED' | 'CIRCUIT_OPEN', message}` with any token scrubbed); `TokenBroker.token({installationId: number; repositoryIds: number[]; permissions: Record<string, 'read' | 'write'>}): Promise<string>`; `FakeGithub` (start/stop, `url`, `publicKeyPem`, `installations`, `repos`, `rules`, `classicProtection`, `failNext(status, times, headers?)`, `requests` log).

- [ ] **Step 1: Failing tests** (against `FakeGithub`): `the JWT is RS256 with iss = app id, iat 60 s in the past and exp ≤ 10 min`; `a token is minted with repository_ids and permissions and cached until 5 min before expiry` (two calls → one POST; expiry 4 min away → a new POST); `different permission sets get different tokens`; `502 twice then 200 succeeds after 3 requests`; `429 with retry-after 1 waits and retries`; `5 consecutive failures open the circuit: the 6th call fails CIRCUIT_OPEN without a request`; `a 401 body containing the token is scrubbed from the error message`; `x-ratelimit-remaining is recorded per installation`.
- [ ] **Step 2: Run** `pnpm exec vitest run test/unit/github-client.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `jose` `SignJWT` + `importPKCS8` (accept PKCS#1 keys as GitHub issues them: convert with `createPrivateKey(pem).export({type: 'pkcs8', format: 'pem'})`), `fetch`, headers `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: aether-engineering`. Register every minted token with `registerSecret`. Injectable `sleep` and `now` for tests.
- [ ] **Step 4: Run** the unit file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): App JWT, resilient GitHub client and in-memory token broker`.

### Task 3: Installations and repository connect

**Files:** Create `src/github/installations.service.ts`, `github.controller.ts`, `github.module.ts`, `src/repositories/*`; modify `projects.controller.ts`/`projects.service.ts` (connect moves), `app.module.ts`; test `test/integration/github.test.ts`.

**Interfaces:**
- Consumes: `GithubClient`, `TokenBroker`.
- Produces: `InstallationsService.sync(): Promise<GithubInstallationRow[]>`, `.upsert(tx, payload.installation)`, `.repositories(installationId)`; `RepositoriesService.connect(projectId, input, actor)` (local or GitHub form), `.get(id)`, `.update(id, patch, actor)`; routes `GET /api/v1/github/installations`, `GET /api/v1/github/installations/{id}/repositories`, `POST /api/v1/projects/{id}/repositories`, `PATCH /api/v1/repositories/{id}`.

- [ ] **Step 1: Failing tests** (`describe 'GitHub installations and connect (IN-74)'`, app started with `GITHUB_*` pointing at `FakeGithub`): `listing installations upserts them`; `an installation's repositories are listed with a metadata-read token scoped to that installation`; `connecting a GitHub repository stores source github, the https clone URL, the default branch from GitHub and enabled false`; `connecting the same repository twice → 409 ALREADY_EXISTS`; `the local form still works unchanged (IN-12: cloneUrl + executionProfile, enabled from the body)`; `without GitHub configuration the GitHub routes answer 503 GITHUB_NOT_CONFIGURED`; `PATCH updates the execution profile (validated), sensitive paths and protected branches, with version check`.
- [ ] **Step 2: Run** `pnpm exec vitest run --project integration test/integration/github.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The GitHub form reads `GET /repositories/{id}` with an installation token limited to that repository (`metadata: read`) and refuses a repository the installation cannot see (404 → `NOT_FOUND`). The local form keeps its current behaviour and audit action. Audit `repository.connected` with `{source, fullName, githubRepoId}`.
- [ ] **Step 4: Run** the integration file and `pnpm exec vitest run --project integration test/integration/tasks.test.ts` (local registration callers). Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): installation sync, repository discovery and connect`.

### Task 4: Enablement gate

**Files:** Create `src/github/branch-protection.ts`; modify `src/repositories/*`; tests `test/unit/branch-protection.test.ts`, `test/integration/github.test.ts`.

**Interfaces:**
- Produces: `assessProtection(input: {rules: unknown[] | null; classic: unknown | null | 'forbidden'}): {protected: boolean; findings: string[]}`; `RepositoriesService.enable(id, {overrideApprovalId?}, actor)`, `.disable(id, actor)`, `.verify(id, actor)`, `.reverifyAll()`; routes `POST /api/v1/repositories/{id}:enable|:disable|:verify`; config `GITHUB_VERIFY_INTERVAL_MS` (default 86 400 000).

- [ ] **Step 1: Failing tests.** Unit: `a pull_request rule with 1 required approval is protected`; `a pull_request rule with 0 approvals → 'pull request reviews are not required'`; `no rules and classic forbidden → 'branch protection is not verifiable…'`; `classic with required reviews is protected`; `classic without reviews → finding`. Integration (`describe 'repository enablement (IN-75)'`): `a protected default branch enables; audit repository.enabled with the findings`; `an unprotected branch → 409 GUARD_FAILED with reasons and a pending sensitive_operation approval; a second attempt returns the same approval id`; `after the owner approves, :enable with that approval id enables and stores protection_override_approval_id`; `an approval for another repository, a pending, rejected or superseded one → 409`; `GitHub 502 during :enable → 502 UPSTREAM_GITHUB and the repository stays disabled`; `:verify records branch_protection_verified_at and protection`; `reverifyAll disables a repository whose protection was removed and has no override (repository.protection_lost) and keeps one with an override`; `a local repository enables with no GitHub call`; `:disable disables`.
- [ ] **Step 2: Run** the unit file and the integration describe. Expected: FAIL.
- [ ] **Step 3: Implement** per IN-75. The enable check reads with a `metadata: read` (plus `administration: read` only if the installation's permissions include it) token limited to the repository. Enable/disable run in a transaction with the repository row locked (`FOR UPDATE`) and audit. `reverifyAll` runs on an interval when `BACKGROUND_JOBS` and GitHub are configured.
- [ ] **Step 4: Run** both. Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): branch-protection gate, override approvals and daily re-verify`.

### Task 5: Webhook ingress and installation events

**Files:** Create `src/github/webhook-signature.ts`, `webhooks.controller.ts`, `github-events.worker.ts`; modify `bootstrap.ts`, `queue.module.ts`; tests `test/unit/webhook-signature.test.ts`, `test/integration/github.test.ts`.

**Interfaces:**
- Produces: `verifySignature(secret: string, raw: Buffer, header: string | undefined): boolean`; `POST /webhooks/github` (`@Auth('public')`); queue `github-events` with job `{deliveryId}`; `GithubEventsWorker.process(deliveryId)` (public for tests).

- [ ] **Step 1: Failing tests.** Unit: `a valid sha256 signature verifies`; `a wrong, truncated, sha1= or missing signature does not`; `the same JSON with different whitespace does not verify against the original signature`. Integration (`describe 'webhooks (IN-76)'`): `a signed delivery → 202 and one webhook_deliveries row (signature_valid true, status received) and one github-events job`; `the same delivery id twice (also concurrently) → one row, one job`; `an invalid signature → 401, no row, a log line with the delivery id`; `no GitHub configuration → 503`; `installation.created upserts the installation; processed`; `installation.suspend disables its repositories and sets suspended_at`; `installation_repositories.removed disables those repositories (repository.access_removed)`; `pull_request is stored and marked ignored`; `a body over 25 MB → 413`; `after the suite no ghs_ token appears in webhook_deliveries, audit.events, outbox_events or repositories`.
- [ ] **Step 2: Run** the unit file and the describe. Expected: FAIL.
- [ ] **Step 3: Implement.** `app.use('/webhooks/github', raw({type: '*/*', limit: '25mb'}))` before the JSON parser; the controller verifies, parses, inserts with `ON CONFLICT (delivery_id) DO NOTHING RETURNING`, enqueues with `jobId = deliveryId` only when inserted (8 attempts, exponential 5 s), answers 202. The worker (BullMQ `Worker` when `BACKGROUND_JOBS`) loads the row, dispatches by event, sets the status.
- [ ] **Step 4: Run** both, plus the full integration suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): signed webhook ingress, dedup and installation events`.

### Task 6: Registration guide, docs, verification

**Files:** Create `infra/github/app-manifest.json`, `docs/github-app.md`; modify `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-72..IN-76), `docs/blueprint/15-milestones.md` (M4 AC 1 and 6 notes), `README.md`.

- [ ] **Step 1:** Manifest: `name`, `url`, `hook_attributes.url` placeholder, `default_permissions` exactly per Global Constraints, `default_events` per doc 10 §2, `public: false`. Guide: create from the manifest, download the key into `infra/compose/secrets/github_app_private_key.pem`, set `GITHUB_APP_ID`/`GITHUB_APP_SLUG`, copy the webhook secret into the App, expose `/webhooks/github` through a tunnel (optional), install on selected repositories, add a ruleset requiring a PR with one approval, connect and enable. Key rotation runbook.
- [ ] **Step 2: Run** `pnpm codegen` (new routes change the OpenAPI document and the dashboard client), then every check: `uv run ruff check …`, pytest, `pnpm lint`, `pnpm typecheck`, `pnpm codegen:check`, `pnpm test`, the full integration suite. Expected: all green.
- [ ] **Step 3: Commit** `docs(m4a): GitHub App registration guide and IN-72..IN-76`.

M4 AC 1 and 6 are proven against the fake GitHub; the live check against a registered App is pending until the PO registers one.
