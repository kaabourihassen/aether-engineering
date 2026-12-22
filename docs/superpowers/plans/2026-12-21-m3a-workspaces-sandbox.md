# M3a — Workspaces and Sandbox Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every assigned task its own git worktree on a shared bare mirror, provisioned by the executor through the transactional outbox. The runtime can then read and write that worktree's files with a run capability token. Sandbox containers are created only from a validated, hardened spec.

**Architecture:**
- **Control plane:** owns the `workspaces` records. When a task reaches ASSIGNED, it writes a `PROVISIONING` row and an outbox effect in the same transaction. The relay calls the executor's admin API with the executor service token, and the answer moves the row to READY (or ERROR).
- **Executor:** trusted, with no LLM. It keeps mirrors and worktrees in the `aether-data` volume and runs git host-side with explicit `--git-dir`/`--work-tree` and hooks disabled.
- **Workspace file tools:** served under `/v1/workspaces/{id}/files:*` and authorised only by a run capability token whose `wsp` claim names that workspace.
- **Docker:** reached only through `docker-socket-proxy`. A pure-function validator refuses any container spec outside doc 11 §4.

**Tech Stack:** NestJS 12 + Drizzle (control plane), FastAPI + `docker` SDK + PyJWT (executor), git, `tecnativa/docker-socket-proxy`, Docker volume-subpath mounts.

**Spec:** `docs/blueprint/11-execution-environment.md` (§1–5, §9 partially), 07 §4 and §6, 08 (`workspaces`, `repositories`), 09 (executor API, `/internal/v1/revocations`), 13 (TH2–TH4, TH13, capability layer), 14 §2 (hostile suite rows for tokens, paths and create specs), 15 (M3 AC 1–2 and 8 partially), 16 (D-06, U-03, U-05).

## M3 sub-plans

| Sub-plan | Scope | M3 AC |
|---|---|---|
| **M3a Workspaces + sandbox core** (this plan) | `repositories.clone_url` + `ExecutionProfile@1`, `workspaces` records and the provisioning/teardown flow, executor mirrors + worktrees, capability-token auth + revocations, file tools, sandbox images, the spec builder + validator, docker-socket-proxy | 1 (worktree isolation), 2 (inspection), 8 (validator rows) |
| M3b Exec + network | Per-run sandbox lifecycle, `exec` with argv-only command policy per phase, timeouts and output caps, artifacts store, install phase through the egress proxy (allowlist, CONNECT log), per-project caches | 2 (network none outside install), 3 (exec/network rows) |
| M3c Git + evidence | `git:status/diff/commit` with trailers, pre-commit checks (`.git`, symlinks, size, gitleaks), `qa:run-suite` → signed `TestRunRecord` → `/internal/v1/evidence/test-runs`, dirty flag | 4, 5, 6 |
| M3d Quotas + recovery | Global/per-project sandbox limits, disk watermark, GC, startup reconciliation, executor and Docker-daemon restart recovery | 8 |
| M3e Developer agents | Workspace tools in the runtime (LangGraph tool loop), BE/FE/AI/DevOps runs against a READY workspace, fixture NestJS repo + eval item, scripted-fake e2e; the sandbox dispatch gate (runs stay `QUEUED` on 429 `SANDBOX_BUSY`, no sandbox runs dispatched while the executor reports `meta.docker` down; IN-58) | 7 |

Order: M3a → M3b → M3c → M3d → M3e. M3c needs M3b's sandbox exec only for `qa:run-suite`.

## Global Constraints

- "Never mount the Docker socket into an untrusted agent worker." Only `docker-socket-proxy` mounts `/var/run/docker.sock:ro`. The executor talks to the proxy, which allows `containers`, `exec`, `images`, `networks` and `volumes`, and denies `build`, `swarm`, `system`, `plugins`, `secrets` and `auth` (doc 11 §1).
- "Never provide repository workers with unrestricted access to host credentials." Sandboxes get no secrets, no tokens and no Docker access, and mount nothing outside `workspaces/{W}` and `caches/{P}` (doc 11 §4).
- Sandbox spec values (doc 11 §4): `user: "10001:10001"`, `read_only: true`, tmpfs `/tmp:size=1g,mode=1777` and `/home/sandbox:size=512m`, `cap_drop: [ALL]`, `security_opt: ["no-new-privileges:true"]` (plus seccomp and AppArmor defaults), `pids_limit: 512`, `cpus: 2.0`, `memory: 4g`, `memory_swap: 4g`, `ulimits nofile 4096`, `network: none` by default, env `{CI: "true", HOME: /home/sandbox}` only, labels `aether.workspace`, `aether.run` and `aether.managed=true`, `init: true`, `stop_timeout: 10`.
- Git runs only in the executor: `git --git-dir=mirrors/X.git/worktrees/W --work-tree=workspaces/W -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.file.allow=never …` (doc 11 §5). The exception is the mirror's own fetch from a `file://` source (IN-44), which runs with `protocol.file.allow=always` on that one command.
- Scope comes from token claims, never from request bodies (doc 13 TH13). The workspace id in the path must equal the token's `wsp`.
- One write workspace per task: `UNIQUE (task_id) WHERE mode = 'write' AND status <> 'DELETED'` (doc 08).
- Existing conventions apply:
  - ESM `.js` imports in the control plane; hand-written SQL migrations; no edits to applied migrations.
  - Contracts as JSON Schema with codegen (`pnpm codegen:check`).
  - Every public route carries `@ApiContract` (IN-39).
  - Python under ruff, `ruff format` and mypy strict.
  - New dependencies at their newest release via `pnpm add` / `uv add`, lockfiles committed.
  - Docker images pinned to an exact tag or digest.
- Errors from the executor are problem+json (`{type, title, status, code, detail}`). Codes: `UNAUTHENTICATED`, `FORBIDDEN`, `RUN_NOT_ACTIVE`, `NOT_FOUND`, `INVALID_INPUT`, `POLICY_DENIED`, `CONFLICT`, `UPSTREAM_ERROR`.

## Decisions this plan makes (record as IN-44..IN-48)

- **IN-44 Repository source until M4:**
  - `repositories` gains `clone_url text`. Accepted forms:
    - `https://…` (anonymous fetch, for public repositories);
    - `file:///var/lib/aether/sources/<name>.git` (fixture and eval repositories seeded into the data volume).
  - Anything else is a 400. M4 replaces anonymous fetch with per-call App tokens.
  - `execution_profile` is validated against a new contract `ExecutionProfile@1`.
- **IN-45 Sandbox mounts by volume subpath:**
  - Sandboxes mount the `aether-data` named volume with a subpath: `workspaces/{W}` at `/workspace` and `caches/{P}/{eco}` at the cache directory.
  - This replaces doc 11 §2's host bind mounts at `/var/lib/aether`. The isolation is the same, and on Docker Desktop for Windows (U-03) there is no host-path mismatch.
  - The validator accepts only mounts of that volume, with a subpath under `workspaces/` or `caches/`.
- **IN-46 Sandbox images:**
  - `infra/sandbox/{node,python,polyglot}/Dockerfile` build `aether/sandbox-{name}:0.1.0`, from base images pinned by digest, with user `10001` and no git.
  - The executor accepts only images in its `SANDBOX_IMAGES` map (profile name → reference).
- **IN-47 Workspace provisioning:**
  - The ASSIGNED hook inserts a `workspaces` row (`write`, PROVISIONING). The branch is `aether/{taskKey-lowercased}-{first 8 hex of workspace id}` and the base is the repository's default branch. The same transaction writes the outbox effect `executor:workspace.provision`.
  - The relay calls `POST /v1/admin/workspaces`:
    - 200 → READY with `base_sha` and `host_path`;
    - 4xx → ERROR with the problem detail;
    - 5xx or network error → outbox retry with backoff.
  - Task DONE, CANCELLED or REJECTED → `executor:workspace.teardown` → `DELETE /v1/admin/workspaces/{id}` → DELETED.
  - A run claimed for a task that has a READY write workspace gets the `wsp` and `repo` claims.
- **IN-48 Executor authentication:**
  - The runtime authenticates with a run capability token.
    - Verification uses the Ed25519 JWKS from `/internal/v1/.well-known/jwks.json`, cached and refetched on an unknown `kid`, with audience `aether-executor`.
    - The tool must be in `tools` (`ws.read` for `files:read/list/search`, `ws.write` for `files:write/patch`), and `wsp` must match the path.
    - Revocation: the executor polls `GET /internal/v1/revocations?after=<cursor>` every 2 s for runs that became terminal. A revoked run gets `RUN_NOT_ACTIVE`.
  - The control plane authenticates to `/v1/admin/*` with the executor service token, the same secret the executor already uses to call the control plane.

## Review Focus

1. **Symlinks inside a worktree** (committed upstream, or written later by sandbox code) that point outside it, at `/etc/passwd` or at another workspace: every file tool must refuse to read or write through them (`POLICY_DENIED`). Task 5.
2. **A provision retried after a partial failure** must converge to the same READY workspace. Partial failures: the worktree exists but the DB never heard back, the branch already exists, the mirror fetch died mid-way. Never two branches, never ERROR on a replay. Task 4 + Task 3.
3. **Two tasks on the same repository provisioned at the same time** must serialise their mirror fetches and get separate worktrees, with no cross-contamination (M3 AC 1). Task 4.
4. **A token of a run cancelled a moment ago** stops working within the revocation poll interval. A token whose `wsp` is another workspace never works. Task 5.
5. **Large or binary files and huge directories** must not exhaust executor memory or stall it:
   - `files:read` caps at 1 MiB and refuses binary content (`INVALID_INPUT`);
   - `files:search` stops at `maxResults` (≤ 500) and skips files over 1 MiB;
   - `files:list` caps at 5 000 entries.
   Task 5.

---

## File Structure

- **Contracts:** `packages/contracts/schemas/execution.schema.json` (`ExecutionProfile`, `WorkspaceProvisionRequest`, `WorkspaceProvisionResult`, `FilesRead*`, `FilesWrite*`, `FilesPatch*`, `FilesList*`, `FilesSearch*`), fixtures in `packages/contracts/fixtures/execution/`, regenerated TS and Pydantic.
- **Control plane:**
  - `migrations/0008_workspaces.sql`; `src/database/schema.ts`.
  - `src/workspaces/{workspaces.module,workspaces.service,executor.client,branch}.ts`.
  - `src/runs/revocations.ts` (the internal route).
  - Changes in `projects` (registration), `outbox.relay.ts` (the `executor:` destinations), `runs.service.ts` (claims) and `tasks.service.ts` (`workspace` in the task detail).
- **Executor (`services/executor/src/aether_executor/`):**
  - `settings.py`, `errors.py` (problem+json);
  - `storage.py` (layout, path safety), `git.py` (safe git runner), `workspaces.py` (provision/teardown);
  - `auth.py` (service token, capability verification, JWKS cache, revocations poller);
  - `files.py` (file tools), `sandbox_spec.py` (builder + validator), `docker_client.py`;
  - `api.py` (routes); `main.py` (app wiring).
- **Infrastructure:**
  - `infra/sandbox/{node,python,polyglot}/Dockerfile`;
  - compose: `docker-socket-proxy`, the `aether-data` volume, and the executor's `EXECUTOR_URL`, `SANDBOX_IMAGES` and `DOCKER_HOST`;
  - the executor image gains `git`;
  - CI job `executor-docker`.

---

### Task 1: Contracts for execution profiles, provisioning and file tools

**Files:**
- Create: `packages/contracts/schemas/execution.schema.json`, `packages/contracts/fixtures/execution/{profile.node,provision.request,provision.result,files.read.result}.json`
- Modify: the contracts index/registry (as for existing schemas), generated `src/generated/*` and `python/src/aether_contracts/models.py` via `pnpm codegen`
- Test: the existing contract round-trip tests pick up the new fixtures (TS: `packages/contracts/test/*.test.ts`; Python: `packages/contracts/python/tests`)

**Interfaces:**
- Produces the following `$defs`, all with `additionalProperties: false`:
  - `ExecutionProfile`:
    ```
    {
      sandboxImage: 'node' | 'python' | 'polyglot',
      install?: { argv: string[] },
      suites: Record<string /* ^[a-z][a-z0-9-]{0,31}$ */, { argv: string[]; timeoutSec?: int 1..3600 }>,
      egressAllowlist: string[] /* hostnames */ (default []),
      allowShell: boolean (default false),
      limits?: { cpus?: number 0.5..8, memoryMb?: int 512..16384, pidsLimit?: int 64..4096 }
    }
    ```
  - `WorkspaceProvisionRequest`: `{ workspaceId: uuid, repositoryId: uuid, projectId: uuid, cloneUrl: string, baseRef: string, branch: string /* ^aether/[a-z0-9][a-z0-9._-]{0,99}$ */, mode: 'write' | 'read_only' }`.
  - `WorkspaceProvisionResult`: `{ workspaceId, branch, baseSha: ^[0-9a-f]{40}$, hostPath: string }`.
  - File tools, each a request/result pair:
    - `FilesReadRequest {path, startLine?, endLine?}` → `{content, sha256, totalLines}`;
    - `FilesWriteRequest {path, content (≤ 1 MiB), expectedSha256?}` → `{sha256}`;
    - `FilesPatchRequest {unifiedDiff (≤ 2 MiB)}` → `{filesChanged: string[]}`;
    - `FilesListRequest {path?, recursive?: boolean}` → `{entries: {path, type: 'file'|'dir'|'symlink', size}[], truncated}`;
    - `FilesSearchRequest {pattern (≤ 500 chars), glob?, maxResults (1..500)}` → `{matches: {path, line, text}[], truncated}`.

- [ ] **Step 1:** Add the schemas and the four fixtures, then run `pnpm codegen` and `pnpm --filter @aether/contracts test`. Expected: the new fixtures are validated and round-trip; the run fails first if a fixture is wrong.
- [ ] **Step 2:** Run `uv run pytest packages/contracts/python -q`, then `pnpm codegen:check`. Expected: PASS, and no drift.
- [ ] **Step 3: Commit** `feat(contracts): execution profile, workspace provisioning and file tool schemas`

### Task 2: Control plane — repository source, workspace records, ASSIGNED hook

**Files:**
- Create: `apps/control-plane/migrations/0008_workspaces.sql`, `src/workspaces/{workspaces.module.ts,workspaces.service.ts,branch.ts}`
- Modify: `src/database/schema.ts`, `src/projects/projects.controller.ts` + `projects.service.ts` (registration body), `src/tasks/tasks.service.ts` (`workspace` in `GET /tasks/{id}`), `src/openapi/responses.ts`, `app.module.ts`, `openapi.json` + the dashboard `schema.d.ts` (regenerated)
- Test: `test/integration/workspaces.test.ts`, `test/unit/branch.test.ts`

**Interfaces:**
- Migration 0008:
  - `ALTER TABLE repositories ADD COLUMN clone_url text`;
  - the doc 08 `workspaces` table verbatim (FKs to `tasks` and `repositories`), plus `error text` and `version int NOT NULL DEFAULT 0`;
  - the `one_write_ws_per_task` unique index;
  - GRANTs to the app role as in earlier migrations.
- `RegisterRepositoryBody` gains `cloneUrl` (IN-44 forms; anything else → 400 `VALIDATION_FAILED` on path `cloneUrl`) and `executionProfile` (validated with `assertContract('ExecutionProfile', …)`). Both are required.
- `workspaceBranch(taskKey: string, workspaceId: string): string` returns `aether/${taskKey.toLowerCase()}-${workspaceId.replace(/-/g,'').slice(0,8)}`.
- `WorkspacesService`:
  - `requestProvision(tx: Tx, task: TaskRow): Promise<WorkspaceRow | null>`. It returns null when the task has no repository; it returns the existing row when a non-DELETED write workspace exists (idempotent). Otherwise it inserts PROVISIONING (`sandbox_image` = the profile's `sandboxImage`, `host_path` = `/var/lib/aether/workspaces/{id}`, `base_sha` = `''` until READY) and enqueues `{destination: 'executor:workspace.provision', payload: WorkspaceProvisionRequest}`.
  - `markReady(id, result: WorkspaceProvisionResult)`, `markError(id, detail: string)`, `requestTeardown(tx, taskId)`, `markDeleted(id)`, `writeWorkspaceOf(taskId): Promise<WorkspaceRow | null>`.
- Hook: registered on `PolicyHooks.onTransitioned`. On `to === 'ASSIGNED'` it calls `requestProvision`. On `to ∈ {DONE, CANCELLED, REJECTED}` it calls `requestTeardown`. Both run in the transition's transaction.
- `GET /tasks/{id}` gains `workspace: {id, status, branch, baseSha, error} | null`.

- [ ] **Step 1: Write the failing tests**
  - `branch.test.ts`: `workspaceBranch('SHOP-12', '0193f2ab-…')` → `'aether/shop-12-0193f2ab'`.
  - `workspaces.test.ts`:
    - `it('registers a repository with a file:// source under /var/lib/aether/sources')`: 201. `cloneUrl: 'file:///etc/passwd'` → 400 with `errors[0].path === 'cloneUrl'`; `ssh://…` → 400; an invalid `executionProfile` (`sandboxImage: 'ubuntu'`) → 400.
    - `it('creates one PROVISIONING workspace and a provision effect when a task is assigned')`: drive a task to ASSIGNED through the existing scheduler path. Expect one row with status PROVISIONING, branch `aether/<key>-…`, and one outbox row with destination `executor:workspace.provision` whose payload passes `assertContract('WorkspaceProvisionRequest')`.
    - `it('is idempotent: a second ASSIGNED (reassignment) reuses the workspace')`.
    - `it('requests teardown when the task is cancelled')`: an outbox row `executor:workspace.teardown`.
    - `it('shows the workspace on the task detail')`.
- [ ] **Step 2:** Run `pnpm vitest run --project integration test/integration/workspaces.test.ts`. Expected: FAIL (no column or table).
- [ ] **Step 3:** Implement as the Interfaces block says.
- [ ] **Step 4:** Run the new tests, then the full integration suite (validation on). Expected: all PASS, 0 response-contract violations. Then `pnpm lint`, `pnpm typecheck` and `pnpm codegen:check`, all clean.
- [ ] **Step 5: Commit** `feat(workspaces): repository source, workspace records, provision on assignment`

### Task 3: Control plane — executor client, outbox dispatch, claims, revocations

**Files:**
- Create: `src/workspaces/executor.client.ts`, `src/runs/revocations.ts`
- Modify: `src/outbox/outbox.relay.ts` (`executor:` destinations), `src/config/config.ts` (`EXECUTOR_URL`, default `http://executor:8000`), `src/runs/runs.service.ts` (`issueToken` adds `wsp` and `repo`), `src/auth/capability-tokens.service.ts` (`repo` claim), the internal routes module
- Test: `test/integration/workspace-dispatch.test.ts` (a fake executor as a local `http.createServer` on port 0, its URL passed as `EXECUTOR_URL`)

**Interfaces:**
- `ExecutorClient`:
  - `provision(req: WorkspaceProvisionRequest): Promise<WorkspaceProvisionResult>`
  - `teardown(id: string): Promise<void>`
  - Both send `Authorization: Bearer <executor service token>` with a 30 s timeout.
  - Errors: `ExecutorRejected` (4xx, carries `detail`) and `ExecutorUnavailable` (5xx or network).
- Relay:
  - `executor:workspace.provision`: on success, `markReady`. On `ExecutorRejected`, `markError` and count the row as dispatched (no retry). `ExecutorUnavailable` throws, so the outbox backs off.
  - `executor:workspace.teardown`: 200 or 404 → `markDeleted`.
- `GET /internal/v1/revocations?after=<cursor>`:
  - Authentication: executor service token.
  - Returns `{ items: { runId, status, at }[], cursor }`: runs whose status became terminal after `cursor`, where the cursor is an opaque string over `(updated_at, id)`.
  - At most 500 per page.
- Claims: `issueToken(run)` adds `wsp` (the task's READY write workspace id) and `repo` (its repository id) when they exist.

- [ ] **Step 1: Write the failing tests**
  - `it('marks the workspace READY with the executor's base SHA')`: the fake answers 200 with a `WorkspaceProvisionResult`. The row ends READY with that `baseSha`, and the fake saw the service token and a body that passes the contract.
  - `it('marks ERROR on a 4xx and does not retry')`: the fake answers 400 problem+json. Expect status ERROR with `error` = the detail, and the fake was called once after two relay ticks.
  - `it('retries on 5xx until the executor answers')`: 503, then 200 → READY. Advance `available_at` in the DB between ticks.
  - `it('tears down and marks DELETED, also when the executor no longer knows the workspace')`: 404 → DELETED.
  - `it('lists revocations after a cursor')`: cancel a run → it appears; the next call with the returned cursor → empty; without the service token → 401.
  - `it('puts wsp and repo in the capability token of a run on a task with a READY workspace')`: decode the claimed token.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the new file and the full integration suite, then lint, typecheck and codegen check. Expected: clean.
- [ ] **Step 5: Commit** `feat(workspaces): dispatch provisioning to the executor, capability claims, revocations`

### Task 4: Executor — storage layout, safe git, mirrors and worktrees

**Files:**
- Create: `services/executor/src/aether_executor/{settings.py,errors.py,storage.py,git.py,workspaces.py}`
- Modify: `services/executor/pyproject.toml` (deps via `uv add`), `services/Dockerfile` (install `git` in the executor image only, via the `PACKAGE` build arg or a separate stage)
- Test: `services/executor/tests/test_workspaces.py`. It builds fixture repos in `tmp_path` with `git init --bare` plus one commit, and uses `DATA_ROOT=tmp_path` instead of `/var/lib/aether`.

**Interfaces:**
- `Settings`: `data_root: Path = /var/lib/aether` (`DATA_ROOT`), `control_plane_url`, `sandbox_images: dict[str, str]` (`SANDBOX_IMAGES`, JSON), `docker_host: str | None` (`DOCKER_HOST`), `revocation_poll_seconds: float = 2.0`.
- `Storage(root)`:
  - `.mirror(repository_id) -> Path`, `.workspace(workspace_id) -> Path`, `.sources -> Path`;
  - `.ensure_layout()` creates `mirrors/`, `workspaces/`, `caches/`, `artifacts/`, `tmp/` and `sources/`.
- `Git(storage)`:
  - `.mirror_fetch(repository_id, clone_url)`: `clone --mirror` the first time, `fetch --prune origin` afterwards. A per-repository `asyncio.Lock` plus an `fcntl` lock file serialises fetches.
  - `.worktree(workspace_id, repository_id) -> list[str]` returns the safe argv prefix from the Global Constraints.
  - `.run(argv, cwd=None, timeout=120) -> CompletedProcess`: never `shell=True`; `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1` and `HOME=<data_root>/tmp`.
- `provision(req: WorkspaceProvisionRequest) -> WorkspaceProvisionResult`. Idempotent by `workspaceId`:
  1. Validate `cloneUrl` (IN-44; `file://` only under `<data_root>/sources/`).
  2. Mirror fetch.
  3. Resolve `baseRef` to a SHA.
  4. If the worktree exists with that branch, return it.
  5. If the branch exists but the worktree does not, add the worktree for the existing branch.
  6. Otherwise `worktree add --no-checkout -b <branch> <base_sha>`, then `checkout`.
  7. Make the worktree's `.git` file read-only.
- `teardown(workspace_id) -> None`: `worktree remove --force`, then `worktree prune`. Missing → `NotFound`.
- Errors (`errors.py`): `ProblemError(status, code, detail)` with subclasses `InvalidInput` (400), `NotFound` (404), `Conflict` (409), `PolicyDenied` (403, code `POLICY_DENIED`) and `Upstream` (502).

- [ ] **Step 1: Write the failing tests**
  - `test_provision_creates_worktree_on_new_branch_at_base`: the head of the branch equals the base SHA, the worktree holds the file, and `.git` is a read-only file.
  - `test_provision_is_idempotent` (Review Focus 2): call it twice, and also after deleting only the worktree directory and running `worktree prune`. The result is the same, there is one branch, and no error.
  - `test_two_workspaces_same_repo_are_isolated` (Review Focus 3, M3 AC 1): provision W1 and W2 concurrently (`asyncio.gather`), write a file in W1, and it is absent in W2. Two distinct branches; the mirror was cloned once.
  - `test_rejects_clone_url_outside_sources`: `file:///etc` and `file://<root>/sources/../mirrors/x.git` → `InvalidInput`.
  - `test_hooks_are_never_run`: the fixture repo has a `post-checkout` hook that writes a marker file. After provisioning, the marker is absent.
  - `test_teardown_removes_worktree_keeps_mirror`.
- [ ] **Step 2:** Run `uv run pytest services/executor/tests/test_workspaces.py -q`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests, plus `ruff check`, `ruff format --check` and `uv run mypy services/executor/src`. Expected: all clean.
- [ ] **Step 5: Commit** `feat(executor): mirrors and per-task worktrees with host-side safe git`

### Task 5: Executor — capability auth, revocations, admin and file-tool API

**Files:**
- Create: `services/executor/src/aether_executor/{auth.py,files.py,api.py}`
- Modify: `main.py` (mount the routes and start the revocation poller in the lifespan)
- Test: `services/executor/tests/test_auth.py`, `test_files.py`, `test_api.py`. Tokens are signed in the tests with a throwaway Ed25519 key, and the JWKS is served by a fake control plane (`respx` or an `httpx.MockTransport`).

**Interfaces:**
- `CapabilityVerifier(jwks_url, http)`: `async verify(token) -> Capability`. `Capability` has `run_id`, `tools`, `wsp`, `prj` and `repo`.
  - EdDSA only, issuer `aether-control-plane`, audience `aether-executor`.
  - JWKS cached, and refetched once on an unknown `kid`.
  - Failures: `Unauthenticated` (401) for a bad or expired token.
- `RevocationList`: `poll_once()` and `is_revoked(run_id) -> bool`. Its background task calls `GET /internal/v1/revocations` with the service token every `revocation_poll_seconds`.
- `require(cap, tool, workspace_id)`: `Forbidden` (403 `FORBIDDEN`) if the tool isn't granted or `wsp` doesn't match; `RunNotActive` (409 `RUN_NOT_ACTIVE`) if the run is revoked.
- `files.py`:
  - All paths are relative POSIX paths, resolved with `os.path.realpath` and required to stay under the worktree. A `..`, an absolute path, any path component that is a symlink, or a path under `.git` → `PolicyDenied`.
  - `read`: UTF-8 only, ≤ 1 MiB; binary (a NUL byte) → `InvalidInput`.
  - `write`: creates parents; `expectedSha256` mismatch → `Conflict`; returns `sha256`.
  - `patch`: `git apply --check`, then `git apply` through the safe git prefix. Rejected if any target path fails the path rules.
  - `list`: ≤ 5 000 entries, `.git` hidden.
  - `search`: Python `re`, glob via `fnmatch`, files ≤ 1 MiB, stops at `maxResults`.
- Routes:
  - `POST /v1/admin/workspaces` (service token) → `WorkspaceProvisionResult`.
  - `DELETE /v1/admin/workspaces/{id}` (service token) → 204.
  - `GET /v1/admin/workspaces` (service token) → `{items: [{workspaceId, branch, headSha}]}`, which feeds M3d reconciliation.
  - `POST /v1/workspaces/{id}/files:read|write|patch|list|search` (capability token) → the Task 1 result schemas.
  - Every body is validated with the generated Pydantic models (`extra=forbid`); every error is problem+json.

- [ ] **Step 1: Write the failing tests**
  - `test_auth.py`: a valid token passes. Each of these fails with the code shown:
    - expired → 401;
    - wrong audience → 401;
    - an HS256 token → 401;
    - unknown `kid` → JWKS refetched once, then 401;
    - a tool not granted → 403;
    - `wsp` of another workspace → 403 (hostile-suite row "another workspace");
    - a revoked run (after `poll_once`) → 409 `RUN_NOT_ACTIVE` (Review Focus 4).
  - `test_files.py` (Review Focus 1, 5):
    - read and write round-trip with `sha256`; a stale `expectedSha256` → `Conflict`;
    - `../x`, `/etc/passwd` and `.git/config` → `PolicyDenied`;
    - a symlink `link -> /etc` in the worktree → read `link/passwd` is denied, and writing through it is denied;
    - a symlink to a sibling workspace is denied;
    - a 2 MiB file and a binary file → `InvalidInput`;
    - search stops at `maxResults` with `truncated: true`;
    - patch applies a valid diff, and a diff touching `../outside` is denied with no file written.
  - `test_api.py`:
    - admin routes without the service token → 401;
    - file routes with the service token (instead of a capability) → 401;
    - an end-to-end provision → write → read through the HTTP app (`httpx.ASGITransport`);
    - an unknown body field → 400 `INVALID_INPUT`.
- [ ] **Step 2:** Run the three files. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run all executor tests, ruff and mypy. Expected: clean.
- [ ] **Step 5: Commit** `feat(executor): capability-token auth, revocations, admin and file-tool API`

### Task 6: Sandbox images and the container spec builder + validator

**Files:**
- Create: `infra/sandbox/{node,python,polyglot}/Dockerfile`, `services/executor/src/aether_executor/sandbox_spec.py`
- Test: `services/executor/tests/test_sandbox_spec.py`

**Interfaces:**
- Images:
  - Each image: `FROM <base>@sha256:<digest>` (node: `node:24-bookworm-slim`; python: `python:3.12-slim-bookworm`; polyglot: node base plus Python 3.12 and uv).
  - `useradd -u 10001 -m -d /home/sandbox sandbox`, `WORKDIR /workspace`, `USER 10001:10001`.
  - No `git`, no `sudo`, no `curl` or `wget` (removed if the base has them).
  - Tag `aether/sandbox-{name}:0.1.0`.
- `build_spec(*, image_ref, workspace_id, run_id, project_id, profile: ExecutionProfile, data_volume: str, network: Literal['none'] | str = 'none') -> dict`. It returns the Docker SDK `containers.create` kwargs carrying every Global Constraint value. The profile's `limits` may only lower the defaults.
- `validate_spec(spec: dict, *, allowed_images: set[str], data_volume: str) -> None` raises `PolicyDenied` with the reason. It refuses:
  - `privileged`;
  - any `cap_add`;
  - `cap_drop` other than `['ALL']`;
  - `network_mode` `host`, `container:*` or a bridge other than `none` or an `aether-sandbox-*` network;
  - `pid_mode`/`ipc_mode`/`userns_mode` set to `host`;
  - `devices`;
  - any bind mount;
  - a volume mount that isn't `data_volume`, or whose subpath falls outside `workspaces/` or `caches/` (or contains `..`);
  - any mention of `docker.sock`;
  - `read_only` false;
  - a user other than `10001:10001`;
  - missing `no-new-privileges:true`;
  - an image not in `allowed_images`;
  - an environment key outside `{CI, HOME, HTTPS_PROXY, HTTP_PROXY, NO_PROXY}`;
  - a `mem_limit` above 16g or `pids_limit` above 4096.

- [ ] **Step 1: Write the failing tests** (doc 14 §2 row "Executor create-spec with privileged/host mounts").
  - `test_built_spec_passes_and_carries_doc11_values`: user, read_only, cap_drop, security_opt, pids, memory, memswap, nano_cpus 2e9, tmpfs, labels, `network_mode == 'none'`, init, environment exactly `{CI, HOME}`.
  - `test_validator_rejects` parametrised over one mutation per refused item above (≥ 16 cases), each asserting `PolicyDenied` and a reason naming the field.
  - `test_profile_limits_only_lower`: `memoryMb: 16384` keeps 4g; `memoryMb: 1024` gives 1g.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement and write the Dockerfiles. Pin each base digest by reading it with `docker buildx imagetools inspect` at implementation time.
- [ ] **Step 4:** Run the tests and build the three images locally (`docker build -t aether/sandbox-node:0.1.0 infra/sandbox/node`, and so on). Expected: tests PASS, images build.
- [ ] **Step 5: Commit** `feat(sandbox): hardened sandbox images, container spec builder and validator`

### Task 7: Docker access through the socket proxy; live sandbox inspection

**Files:**
- Create: `services/executor/src/aether_executor/docker_client.py`, `services/executor/tests/test_docker_live.py` (marked `docker`; skipped when `DOCKER_HOST` is unset or unreachable)
- Modify: `infra/compose/docker-compose.yml`:
  - service `docker-socket-proxy`: `tecnativa/docker-socket-proxy` pinned; env `CONTAINERS=1 EXEC=1 IMAGES=1 NETWORKS=1 VOLUMES=1 POST=1 BUILD=0 SWARM=0 SYSTEM=0 PLUGINS=0 SECRETS=0 AUTH=0`; socket `:ro`; internal network `docker` shared only with the executor.
  - volume `aether-data`.
  - executor: `DATA_ROOT`, `DOCKER_HOST=tcp://docker-socket-proxy:2375`, `SANDBOX_IMAGES`, `AETHER_DATA_VOLUME`, the volume at `/var/lib/aether`.
  - services `sandbox-node`, `sandbox-python`, `sandbox-polyglot` under a `build` profile, so `compose build` builds the images.
- Modify: `.github/workflows/ci.yml` (job `executor-docker`: build the sandbox images, start `docker-socket-proxy`, run `pytest -m docker`), `services/executor/pyproject.toml` (the `docker` marker)

**Interfaces:**
- `SandboxDocker(client)`:
  - `create(spec) -> container_id` always calls `validate_spec` first.
  - `inspect(container_id) -> dict`.
  - `remove(container_id)`.
  - `create_network_denied_probe() -> bool`: True when the proxy refuses `POST /build`.

- [ ] **Step 1: Write the failing live tests** (M3 AC 2, inspection half):
  - `test_sandbox_container_inspection`: create from `build_spec(...)` with a real `aether-data` volume subpath and the node image, without starting it. The inspect shows:
    - `Config.User == '10001:10001'`, `HostConfig.ReadonlyRootfs`, `HostConfig.CapDrop == ['ALL']`;
    - `'no-new-privileges:true' in HostConfig.SecurityOpt`;
    - `HostConfig.Memory == 4 GiB`, `HostConfig.MemorySwap == 4 GiB`, `HostConfig.PidsLimit == 512`, `HostConfig.NanoCpus == 2e9`;
    - `HostConfig.NetworkMode == 'none'`;
    - one volume mount with subpath `workspaces/<W>` and target `/workspace`;
    - label `aether.managed == 'true'`.
  - `test_proxy_denies_build_and_system`: the Docker API `build` and `info`/`system df` through the proxy → 403.
  - `test_running_sandbox_cannot_write_outside_workspace`: start a container running `sh -c 'touch /etc/x; echo ok > /workspace/f'` (shell used only by this test). Expect `/etc/x` to fail (read-only rootfs), the workspace file to exist in the worktree as uid 10001, and the container to be removed afterwards.
- [ ] **Step 2:** Run with the proxy up (`docker compose up -d docker-socket-proxy`), the images built and `DOCKER_HOST` set. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement and wire compose.
- [ ] **Step 4:** Run the live tests. Expected: PASS on this machine (Docker Desktop) and in CI. Run `docker compose config --quiet` (core and with the observability overlay).
- [ ] **Step 5: Commit** `feat(executor): Docker through docker-socket-proxy, live sandbox inspection`

### Task 8: End to end, docs

**Files:**
- Create: `scripts/seed-source-repo.mjs` (copies a local directory into `aether-data/sources/<name>.git` as a bare repo via `docker compose run --rm executor`), `apps/control-plane/test/integration/...` (none new)
- Modify: `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-44..IN-48), `docs/blueprint/15-milestones.md` (M3 AC notes: AC 1 and AC 2 partly, with evidence), `README.md` (an "Execution engine (M3)" section: seeding a source repo, registering a repository with `cloneUrl` and `executionProfile`, where workspaces live)
- Live check, run here and never faked:
  1. `make up`, then seed `packages/contracts/fixtures/...` or a tiny fixture repo (`infra/sandbox/fixtures/hello-node`, created by this task: `package.json` plus one test) as `sources/hello-node.git`.
  2. Register it on a project.
  3. Drive one task to ASSIGNED: through the API, create the plan and tasks if the LLM is unavailable (insert via the `POST /tasks` API as the PO, transition to READY, then the scheduler assigns it).
  4. Expect the task detail to show the workspace READY with a branch, and `docker compose exec executor ls /var/lib/aether/workspaces/<id>` to list the fixture files.
  5. Record the result in the ledger.

- [ ] **Step 1:** Run the live check, then fix what it finds, test first.
- [ ] **Step 2:** Run every check:
  - `pnpm lint && pnpm typecheck && pnpm codegen:check && pnpm test`;
  - control-plane integration;
  - `uv run pytest services packages/contracts/python -q`;
  - `pytest -m docker` (executor live);
  - ruff, ruff format and mypy.
- [ ] **Step 3:** Docs as listed above.
- [ ] **Step 4: Commit** `docs(m3a): workspace and sandbox core notes, README; fixture source repo`
