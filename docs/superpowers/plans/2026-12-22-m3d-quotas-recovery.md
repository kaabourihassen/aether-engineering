# M3d Quotas + Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sandboxes stay within global, per-project and memory/CPU limits. Disk pressure stops provisioning and triggers GC. Provisioning no longer blocks the outbox. An executor restart or a Docker daemon restart leaves no orphan containers and never loses a worktree with unpushed commits. Test evidence is no longer fooled by tampered gitignored files.

**Architecture:**
- The executor's `SandboxManager` gains an admission step under one admission lock. Before it creates a container, it counts the live managed containers and their limits, evicts idle run containers LRU, and otherwise refuses with 429 `SANDBOX_BUSY`.
- A `DiskGuard` and a `Collector` handle the watermark and GC.
- Provisioning runs as a background job per workspace. POST answers 200 when the job is done, 202 while it runs. The control plane re-posts PROVISIONING workspaces on a tick.
- A `Reconciler` runs at startup and periodically:
  - it compares Docker containers and on-disk worktrees with the control plane's workspace states (a new internal endpoint);
  - it removes orphan containers and clean, pushed orphan worktrees;
  - it reports the rest (a second internal endpoint, audited) and repairs READY workspaces whose worktree is missing.
- `qa:run-suite` removes gitignored files in the sandbox and re-runs the profile's install before the suite; the signed record says so (`freshInstall`).

**Tech Stack:** Python 3.12 FastAPI executor (docker SDK through docker-socket-proxy), NestJS + Drizzle control plane, JSON Schema contracts (Ajv + Pydantic codegen), Vitest, pytest.

**Spec:**
- `docs/blueprint/11-execution-environment.md`: §3 lifecycle, §9 concurrency, quotas and cleanup, §10 recovery semantics.
- 15 M3 AC 8: "Executor restart and Docker daemon restart recover without orphan containers. Worktrees with unpushed commits are preserved."
- 09: the executor admin API and internal endpoints.
- 07 §6: evidence.
- Carried in:
  - I-4a from the M3a review: async provisioning;
  - REJECTED-task workspace GC from M3a Task 2;
  - orphan run containers after an executor stop, from the M3c live check;
  - I3 from the M3c review: gitignored files do not make evidence dirty (IN-56).

## Global Constraints

- "Never mount the Docker socket into an untrusted agent worker." The executor still reaches Docker only through docker-socket-proxy; no new proxy permissions (`INFO` stays 0).
- "Never fabricate execution or testing evidence." A record says `freshInstall: true` only when ignored files were removed and the install exited 0 in this call.
- Limits from doc 11 §9, as defaults:
  - global sandbox limit **4** concurrent containers (`SANDBOX_CAPACITY`, the existing setting);
  - per-project limit **2** (`SANDBOX_MAX_PER_PROJECT`);
  - memory/CPU budget checks before starting a container (`SANDBOX_MEMORY_BUDGET_MB` 16384, `SANDBOX_CPU_BUDGET` 8);
  - disk watermark **85 %** (`DISK_WATERMARK_PCT`);
  - GC target **75 %** (`DISK_GC_TARGET_PCT`).
- Reconciliation "never deletes worktrees with unpushed commits without PO confirmation". M3d never deletes them at all: it only reports them.
- Errors are problem+json with `code`. The new codes are:
  - `SANDBOX_BUSY` (429, `Retry-After: 10`);
  - `DISK_WATERMARK` (507);
  - `INSTALL_FAILED` (409).
- Every workspace status change in the control plane stays a compare-and-set.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Python files are written LF (`newline='\n'`).

## Review Focus

1. **Admission races.** Two execs on different workspaces of one project, arriving together when one slot is left, must admit exactly one. `test_admission_is_atomic_across_workspaces` (Task 1).
2. **Eviction of a container that an exec has just chosen to reuse.** An idle container picked for reuse (busy count incremented under the admission lock) must never be evicted. `test_eviction_skips_a_container_being_reused` (Task 1).
3. **A reconciliation pass during teardown or provisioning.**
   - A TEARING_DOWN or PROVISIONING workspace's worktree is never touched by the reconciler.
   - A PROVISIONING worktree is never "missing".
   - `test_reconcile_leaves_provisioning_and_tearing_down_worktrees` (Task 4).
4. **Control plane unreachable at startup.**
   - Containers are still swept, because no process owns them after a restart.
   - Worktrees are left alone, and nothing is reported as missing.
   - `test_startup_sweep_without_control_plane` (Task 4).
5. **Ignored-path cleanup with hostile names.** Entries starting with `-`, containing spaces or newlines, or symlinked directories are removed inside the sandbox only, as `./`-prefixed argv after `--`, never resolved host-side. `test_fresh_suite_removes_hostile_ignored_names` (Task 5).

---

### Task 1: Sandbox admission (global, per-project, memory/CPU) with idle eviction

**Files:**
- Modify: `services/executor/src/aether_executor/sandbox.py`
- Modify: `services/executor/src/aether_executor/docker_client.py` (`limits`)
- Modify: `services/executor/src/aether_executor/errors.py` (`SandboxBusy`, headers on problems)
- Modify: `services/executor/src/aether_executor/settings.py`, `main.py` (wiring)
- Test: `services/executor/tests/test_sandbox.py`, `services/executor/tests/test_api.py`

**Interfaces:**
- Produces:
  - `SandboxBusy(ProblemError)`: status 429, code `SANDBOX_BUSY`, `headers={"Retry-After": "10"}`. `ProblemError` gains an optional `headers: dict[str, str]`, which the exception handler sends.
  - `SandboxDocker.limits(cid) -> tuple[int, int]`: memory bytes and NanoCpus, from `inspect_container` HostConfig.
  - `SandboxManager.__init__(..., max_per_project: int = 2, memory_budget_bytes: int, cpu_budget_nanos: int)`; `capacity` stays the global container limit and the command concurrency.
  - `SandboxManager._admit(wid, pid, spec)`, called under `self._admission` (asyncio.Lock) right before every `docker.create`, for run and install containers alike. Lock order is always workspace lock → admission lock; eviction never takes a workspace lock.
  - `SandboxManager._busy: dict[str, int]`: in-flight execs per container id. It is incremented under the admission lock when `_run_container` keeps or creates a container, and decremented in `_run`'s `finally`.
- Settings: `SANDBOX_MAX_PER_PROJECT` (2), `SANDBOX_MEMORY_BUDGET_MB` (16384), `SANDBOX_CPU_BUDGET` (8.0).

**Admission algorithm** (`_admit`):
1. The candidates are the managed containers in state created, running or paused, excluding this workspace's run containers that `_run_container` is about to replace.
2. Admit if all of these hold after adding the new spec: total < capacity, project count < max_per_project, memory sum ≤ budget, CPU sum ≤ budget.
3. Otherwise evict idle **run** containers (`_busy` 0, any workspace) in `_last_used` ascending order, re-checking after each. Prefer containers of the same project when the per-project limit is the one exceeded.
4. Install containers are never evicted.
5. Still over → `SandboxBusy("sandbox capacity reached (<which limit>); retry later")`.

- [ ] **Step 1: Write the failing tests** in `test_sandbox.py`. FakeDocker gains `limits(cid)`, read from the spec's `mem_limit` and `nano_cpus`.

```python
async def test_per_project_limit_refuses_third_busy_container(manager, fake_docker): ...
    # two blocking execs on workspaces A,B of project P → exec on C (P) raises SandboxBusy; code "SANDBOX_BUSY"
async def test_idle_container_is_evicted_to_admit(manager, fake_docker): ...
    # A idle (finished exec), B busy, limit 2 → exec on C succeeds, A's container removed, B's kept
async def test_global_limit_counts_all_projects(manager, fake_docker): ...   # capacity=2, two projects busy → SandboxBusy
async def test_memory_budget_refuses(manager, fake_docker): ...  # budget 6 GiB, one busy 4 GiB container → second refused
async def test_install_containers_are_never_evicted(manager, fake_docker): ...
async def test_admission_is_atomic_across_workspaces(manager, fake_docker): ...
    # one slot left, two concurrent execs (asyncio.gather) on different workspaces → exactly one SandboxBusy
async def test_eviction_skips_a_container_being_reused(manager, fake_docker): ...
    # exec on A reuses its idle container while C needs a slot → A's container not removed, C refused
async def test_same_workspace_reuse_needs_no_admission(manager, fake_docker): ...  # full, exec again on A → reused
```

In `test_api.py`: `test_exec_returns_429_with_retry_after_when_busy`. FakeSandbox raises `SandboxBusy`; the response is 429 with `code == "SANDBOX_BUSY"` and the header `Retry-After: 10`.

- [ ] **Step 2: Run to verify failure.** Command: `uv run pytest -q services/executor/tests/test_sandbox.py services/executor/tests/test_api.py -k "limit or evict or budget or admission or busy or reuse"`. Expected: failures (no `SandboxBusy`, no admission).
- [ ] **Step 3: Implement** the admission step as specified; wire the settings in `build_sandbox`.
- [ ] **Step 4: Run.** The same command, then the full executor suite `uv run pytest -q services/executor`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(executor): sandbox admission — global, per-project and memory/CPU limits with idle eviction`.

### Task 2: Disk watermark, GC, and health signals

**Files:**
- Create: `services/executor/src/aether_executor/disk.py` (`DiskGuard`, `Collector`)
- Modify: `workspaces.py` (the provision check), `errors.py` (`DiskWatermark`), `settings.py`, `main.py` (health, heartbeat meta, GC loop), `sandbox.py` (cache use marker, installing projects)
- Modify (control plane): `apps/control-plane/src/health/health.module.ts` (WorkersService.heartbeat: watermark audit)
- Test: `services/executor/tests/test_disk.py` (new), `test_workspaces.py`, `test_health.py`; `apps/control-plane/test/integration/workspace-dispatch.test.ts`

**Interfaces:**
- Produces:
  - `DiskGuard(root: Path, watermark_pct: float, usage: Callable[[Path], tuple[int,int,int]] = shutil.disk_usage)` with `used_pct() -> float` and `check() -> None`. `check` raises `DiskWatermark` (507, code `DISK_WATERMARK`) when used_pct ≥ watermark.
  - `Workspaces(storage, git, disk: DiskGuard | None = None)`: `provision` calls `disk.check()` first, so 507 is never cached.
  - `Collector(storage, git, disk, sandbox, *, target_pct, tmp_age_s=3600)` with `async run() -> dict[str,int]`, which returns the counts `{tmpRemoved, mirrorsPruned, cachesEvicted}`:
    1. removes `tmp/` entries older than tmp_age_s;
    2. runs `worktree prune` and then `gc --auto --quiet` in each mirror, under `git.lock(repo)`;
    3. while used_pct > target, removes `caches/<project>/<eco>` directories oldest first by the mtime of their `.aether-used` marker (a missing marker counts as oldest). It skips projects in `sandbox.installing_projects()`.
  - `SandboxManager.installing_projects() -> set[str]`. `_install` touches `caches/<pid>/<eco>/.aether-used` before starting.
  - `/v1/health` adds `disk: {usedPct, watermarkPct}`; status is `degraded` when at or above the watermark.
  - Heartbeat `meta` adds `docker: "up"|"down"|"not_configured"` and `diskUsedPct` (rounded to 0.1).
  - The GC loop runs every `GC_INTERVAL_SECONDS` (600), and a pass also runs when a provision is refused by the watermark.
- Control plane:
  - `WorkersService.heartbeat` audits `executor.disk_watermark` (actor service executor, data `{workerId, diskUsedPct}`) when an executor's `meta.diskUsedPct` crosses to ≥ 85 from below or unknown, and `executor.disk_recovered` when it goes back below.
  - Ruling (in the ledger): the audit event plus the degraded health is the "PO is alerted" of doc 11 §9 until notifications exist.
- Settings: `DISK_WATERMARK_PCT` (85), `DISK_GC_TARGET_PCT` (75), `GC_INTERVAL_SECONDS` (600).

- [ ] **Step 1: Failing tests:**
  - `test_disk.py`:
    - `test_check_raises_at_watermark` (with a fake usage of 86 %);
    - `test_collector_removes_old_tmp_only`;
    - `test_collector_evicts_lru_caches_until_target`, where the fake usage drops as caches go;
    - `test_collector_skips_installing_project`;
    - `test_collector_prunes_mirrors`, which checks that a mirror's stale worktree entry is pruned.
  - `test_workspaces.py`: `test_provision_refused_above_watermark` (507, no mirror fetched).
  - `test_health.py`: `test_health_degraded_above_watermark`, `test_heartbeat_meta_reports_docker_and_disk`.
  - `workspace-dispatch.test.ts`: `audits the executor disk watermark once when it is crossed` (two heartbeats at 90 give one event; a heartbeat at 50 gives `executor.disk_recovered`).
- [ ] **Step 2: Run to verify failure.** Command: `uv run pytest -q services/executor/tests/test_disk.py services/executor/tests/test_workspaces.py services/executor/tests/test_health.py`, and from `apps/control-plane`, `pnpm exec vitest run --project integration test/integration/workspace-dispatch.test.ts`. Expected: failures.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** the same commands plus `uv run pytest -q services/executor`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(executor): disk watermark stops provisioning, GC of tmp, mirrors and LRU caches; docker/disk in health`.

### Task 3: Asynchronous provisioning (I-4a) and REJECTED teardown

**Files:**
- Modify: `services/executor/src/aether_executor/workspaces.py` (`ProvisionJobs`), `api.py` (POST answers 200/202)
- Modify: `apps/control-plane/src/workspaces/executor.client.ts`, `workspaces.service.ts` (202 handling, reconcile tick, REJECTED), `apps/control-plane/src/config/config.ts` (`WORKSPACE_RECONCILE_INTERVAL_MS`, default 5000)
- Test: `services/executor/tests/test_api.py`, `test_workspaces.py`; `apps/control-plane/test/integration/workspace-dispatch.test.ts`, `workspaces.test.ts`

**Interfaces:**
- Executor: `ProvisionJobs(workspaces, wait_s=2.0)` with `async submit(req) -> WorkspaceProvisionResult | None`:
  - it starts `workspaces.provision(req)` as a task keyed by workspace id, unless one is running, and waits up to `wait_s` for it;
  - done → the result (and the job is forgotten);
  - still running → None, and the route answers **202** `{"workspaceId", "status": "PROVISIONING"}`;
  - failed with a `ProblemError` → re-raised once, and the job is forgotten, so a later POST runs again;
  - any other exception → `Upstream`.
  - A teardown of the workspace waits for its job, through the existing workspace lock.
- Control plane:
  - `ExecutorClient.provision` returns `WorkspaceProvisionResult | null`; null on 202.
  - `WorkspacesService.provision(taskId)`: on null it leaves the workspace PROVISIONING (the effect completes).
  - `WorkspacesService.reconcileProvisioning()` runs every `WORKSPACE_RECONCILE_INTERVAL_MS` when `BACKGROUND_JOBS`. It calls `provision(taskId)` for each PROVISIONING write workspace, oldest first, at most 20 per tick. Errors are logged; there is no throw.
  - `TEARDOWN_ON` becomes `{'MERGED', 'CANCELLED', 'REJECTED'}`.
  - Ruling (in the ledger): no retention period, because the branch stays in the mirror.

- [ ] **Step 1: Failing tests:**
  - Executor `test_api.py`:
    - `test_provision_answers_202_while_running_then_200`: a slow fake provision gives 202, then 200 with the same result on the next POST once done;
    - `test_provision_error_is_reported_once_then_retried`;
    - `test_concurrent_posts_share_one_job`, which counts the provision calls.
  - Control plane `workspace-dispatch.test.ts`:
    - `leaves the workspace PROVISIONING on 202 and marks READY when a later tick gets 200`;
    - `tears down the workspace of a REJECTED task`, which forces REJECTED by SQL plus a transition through `WorkflowService` where the state machine allows it. Otherwise it calls `requestTeardown` via the hook with a task row whose status is REJECTED.
- [ ] **Step 2: Run to verify failure.** Command: `uv run pytest -q services/executor/tests/test_api.py -k provision`, and from `apps/control-plane`, `pnpm exec vitest run --project integration test/integration/workspace-dispatch.test.ts test/integration/workspaces.test.ts`. Expected: failures.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** the same commands. Expected: pass.
- [ ] **Step 5: Commit** `feat: asynchronous workspace provisioning (202 + reconcile tick); teardown on REJECTED`.

### Task 4: Startup and periodic reconciliation

**Files:**
- Modify: `packages/contracts/schemas/execution.schema.json` (`WorkspaceStateList`, `ReconciliationReport`), fixtures, regenerated code
- Create: `apps/control-plane/src/workspaces/reconciliation.controller.ts` (+ registered in `workspaces.module.ts`)
- Modify: `apps/control-plane/src/workspaces/workspaces.service.ts` (`states()`, `applyReport()`)
- Create: `services/executor/src/aether_executor/reconcile.py` (`Reconciler`)
- Modify: `services/executor/src/aether_executor/sandbox.py` (`sweep_all()`, exited and dead containers in `reap_idle`), `main.py` (startup pass plus loop)
- Test: `services/executor/tests/test_reconcile.py` (new), `test_sandbox.py`; `apps/control-plane/test/integration/workspace-dispatch.test.ts`

**Interfaces:**
- Contracts:
  - `WorkspaceStateList`: `{items: [{workspaceId: Uuid, status: WorkspaceStatus}]}` (maxItems 10000).
  - `ReconciliationReport`: `{workerId: string, startup: boolean, containersRemoved: int ≥0, missing: Uuid[], orphans: [{workspaceId: Uuid, branch: string|absent, headSha: GitSha|absent, unpushedCommits: int ≥0, dirty: boolean, action: "removed"|"kept"}]}`.
  - Valid and invalid fixtures for each.
- Control plane, both `@Auth({ service: ['executor'] })`:
  - `GET internal/v1/workspaces` → `WorkspaceStateList` of every workspace whose status is not DELETED.
  - `POST internal/v1/workspaces/reconciliation` → 204:
    - for each `missing` id whose row is READY or SUSPENDED, a compare-and-set to PROVISIONING, which the Task 3 tick re-provisions;
    - an audit event `workspace.reconciled` (subject type `executor`, subject id workerId, data = the report) when the report is non-empty or `startup`.
- Executor: `Reconciler(storage, git, workspaces, sandbox, client, token, worker_id)` with `async run(*, startup: bool) -> ReconciliationReport | None`.
  1. When `startup` is set: `sandbox.sweep_all()` removes every `aether.managed` container and install network, because no exec of this process exists yet. This runs even if the control plane is unreachable.
  2. `GET /internal/v1/workspaces`. If that fails: log and return None, touching no worktree.
  3. Container rule: a container whose `aether.workspace` is not in the list, or whose state is TEARING_DOWN, is removed under its workspace lock.
  4. Orphan worktrees are those on disk (`workspaces.inventory()`) that are not in the list. For each one:
     - `unpushed` = `rev-list --count refs/heads/<branch> --not --remotes` on the mirror, and `dirty` = porcelain is not empty;
     - `unpushed == 0 and not dirty and branch` → `workspaces.teardown(wid)`, action `removed`;
     - otherwise `kept`.
     - Worktrees in PROVISIONING or TEARING_DOWN are in the list, so they are never touched.
  5. `missing` = listed workspaces in READY or SUSPENDED that have no ready admin dir.
  6. POST the report when `startup` is set or anything was found.
  - `main.py` runs the startup pass in the lifespan, before the reaper starts, and then every `RECONCILE_INTERVAL_SECONDS` (300).
  - `reap_idle` also removes managed containers in state `exited`, `dead` or `created` (older than 60 s) with `_busy` 0, which covers a Docker daemon restart.

- [ ] **Step 1: Failing tests:**
  - `test_reconcile.py`, with a fake control plane through `httpx.MockTransport` and FakeDocker:
    - `test_startup_removes_all_managed_containers`;
    - `test_startup_sweep_without_control_plane`: containers removed, worktrees untouched, returns None;
    - `test_orphan_worktree_with_unpushed_commit_is_kept`;
    - `test_clean_pushed_orphan_is_removed`;
    - `test_dirty_orphan_is_kept`;
    - `test_reconcile_leaves_provisioning_and_tearing_down_worktrees`;
    - `test_missing_ready_workspace_is_reported`;
    - `test_container_of_deleted_workspace_removed_periodically`.
  - `test_sandbox.py`: `test_reaper_removes_exited_containers_at_once`.
  - Control plane:
    - `lists workspace states to the executor only` (another service's token gets 403);
    - `re-provisions a READY workspace the executor reports missing`;
    - `audits a reconciliation report`.
- [ ] **Step 2: Run to verify failure.** Command: `uv run pytest -q services/executor/tests/test_reconcile.py services/executor/tests/test_sandbox.py -k "reconcile or startup or orphan or missing or exited"`, and from `apps/control-plane`, `pnpm exec vitest run --project integration test/integration/workspace-dispatch.test.ts`. Expected: failures.
- [ ] **Step 3: Implement**. Then run `pnpm --filter @aether/contracts codegen && pnpm --filter @aether/contracts build`.
- [ ] **Step 4: Run** the same commands plus `pnpm codegen:check` and `uv run pytest -q services/executor packages/contracts/python`. Expected: pass.
- [ ] **Step 5: Commit** `feat: startup and periodic reconciliation — orphan containers removed, unpushed worktrees kept and reported`.

### Task 5: Fresh-install suites (I3)

**Files:**
- Modify: `packages/contracts/schemas/execution.schema.json`:
  - `RunSuiteRequest.fresh`: boolean, optional, default true;
  - `TestRunRecord.freshInstall`: boolean, required;
  - fixtures and `evidence-signature.json`, with the vector regenerated.
- Modify: `services/executor/src/aether_executor/evidence.py` (`run_suite_record`), `api.py`, `workspace_git.py` (`ignored(wid) -> list[str]`), `errors.py` (`InstallFailed`)
- Create: `apps/control-plane/migrations/0010_fresh_install.sql` (`ALTER TABLE test_runs ADD COLUMN fresh_install boolean NOT NULL DEFAULT false`), `schema.ts`, `evidence.service.ts` (stores it)
- Test: `services/executor/tests/test_api.py`, `test_workspace_git.py`, `test_evidence.py`; `apps/control-plane/test/unit/evidence-signature.test.ts`, `test/integration/evidence.test.ts`

**Interfaces:**
- `WorkspaceGit.ignored(wid) -> list[str]`: `ls-files -z --others --ignored --exclude-standard --directory` with the hardened worktree args. It returns the paths as git gives them, and raises Conflict when there are more than 10 000.
- `run_suite_record(..., fresh: bool)`. When `fresh` is set, inside the same `suite_running` section and after head0/dirty0 are read:
  1. removes the ignored paths in the sandbox, in batches of 200: `["rm", "-rf", "--", "./<p>", ...]` in the test phase, with a profile-issued decision that bypasses the agent policy as the suite does. A non-zero exit → `Upstream`;
  2. if `profile.install` exists, runs its argv in the install phase. Exit ≠ 0 → `InstallFailed` (409, code `INSTALL_FAILED`; detail names the exit code and the stdout artifact SHA);
  3. runs the suite as before, with `freshInstall = True`.
  - `fresh: false` → `freshInstall = False`, with the M3c behaviour.
- Control plane: `test_runs.fresh_install` holds `record.freshInstall`.
- IN-56 is updated: M4 gates require `freshInstall && !dirty && !scriptsChanged`.

- [ ] **Step 1: Failing tests:**
  - `test_workspace_git.py`: `test_ignored_lists_ignored_paths_only`, where `node_modules/` is one entry and tracked and untracked files are excluded.
  - `test_api.py`, with FakeSandbox recording calls:
    - `test_fresh_suite_cleans_ignored_then_installs_then_runs` (in that order, with record `freshInstall true`);
    - `test_fresh_suite_removes_hostile_ignored_names`, covering `-rf`, `a b`, `x\ny`: argv entries are `./-rf`, etc., after `--`;
    - `test_install_failure_returns_409_and_no_record`;
    - `test_unfresh_suite_records_false`.
  - `test_evidence.py` and `evidence-signature.test.ts`: the regenerated vector verifies.
  - `evidence.test.ts`: `stores freshInstall`.
- [ ] **Step 2: Run to verify failure.** Command: `uv run pytest -q services/executor/tests/test_api.py services/executor/tests/test_workspace_git.py services/executor/tests/test_evidence.py -k "fresh or ignored or install_failure or vector"`. Expected: failures.
- [ ] **Step 3: Implement**. Run codegen and build the contracts, then regenerate the signature vector with a script: compute the HMAC over the canonical JSON with the key "test-evidence-key".
- [ ] **Step 4: Run** the Python suite, `pnpm --filter @aether/control-plane exec vitest run test/unit/evidence-signature.test.ts`, and the integration test `evidence.test.ts`. Expected: pass.
- [ ] **Step 5: Commit** `feat: fresh-install suites — ignored files removed and install re-run before signed evidence (I3)`.

### Task 6: Live Docker recovery tests and docs

**Files:**
- Modify: `services/executor/tests/test_docker_live.py`
- Modify: `docs/blueprint/IMPLEMENTATION-NOTES.md` (new IN-58..IN-62, IN-56 updated), `docs/blueprint/15-milestones.md` (M3 AC 8 note), `README.md` (quotas and recovery section), `infra/compose/docker-compose.yml` (executor env defaults if needed)

**Interfaces:**
- Live tests (`-m docker`, through docker-socket-proxy):
  - `test_admission_live`: per-project 1, a long exec on A; exec on B (same project) → `SandboxBusy`; after A finishes, B is admitted by evicting A's idle container.
  - `test_executor_restart_sweeps_orphans_live`: start a run container, then build a new `SandboxManager` (a new process stand-in), and `Reconciler.run(startup=True)` with an unreachable control plane leaves 0 managed containers.
  - `test_killed_container_recovered_live`: `docker kill` a run container (what a daemon restart does to a container with no restart policy). `reap_idle` removes it at once, and the next exec recreates it and succeeds.
  - `test_fresh_suite_live`: plant `node_modules/tampered.js` (gitignored), then a fresh suite → the file is gone, the install ran, and the record has `freshInstall true`.
- Docs:
  - IN-58: admission;
  - IN-59: disk and GC;
  - IN-60: async provisioning and REJECTED teardown;
  - IN-61: reconciliation and restart recovery, with the doc 11 §10 rows;
  - IN-62: fresh-install evidence. IN-56's known limitation becomes "resolved by IN-62 when `freshInstall`".
  - Ruling (in the ledger): "runs wait in QUEUED" and "the scheduler stops dispatching sandbox-needing runs" are dispatch gates that need sandbox runs to be dispatched, which first happens in M3e. M3d provides the signals (429 `SANDBOX_BUSY`, heartbeat `meta.docker`, `meta.diskUsedPct`, degraded health), and M3e's dispatcher consumes them. This is recorded in the M3 table of the M3a plan.

- [ ] **Step 1: Write the live tests**. Run them with the test proxy and egress containers. Command: `DOCKER_HOST=tcp://127.0.0.1:23750 EGRESS_TEST_ADMIN_URL=http://127.0.0.1:23129 EGRESS_TEST_ADMIN_TOKEN=test-admin-token EGRESS_TEST_CONTAINER=aether-test-egress-proxy uv run pytest -q services/executor/tests/test_docker_live.py -m docker`. Expected: all pass (the earlier 14 plus 4 new).
- [ ] **Step 2: Write the docs.**
- [ ] **Step 3: Full checks:**
  - `uv run ruff check services packages/contracts/python && uv run ruff format --check -q services packages/contracts/python/tests && uv run mypy services/agent-runtime/src services/executor/src services/egress-proxy/src`;
  - `pnpm lint`, `pnpm typecheck`, `pnpm codegen:check`, `pnpm test`, each run on its own;
  - the integration suite;
  - the Linux runner script.
  - Expected: all green.
- [ ] **Step 4: Commit** `test+docs(m3d): live recovery tests, IN-58..IN-62, M3 AC 8`.

### Task 7: Live check on an isolated stack

**Interfaces:** the `-p aether-m3d` live-check pattern from M3c, with the same ports and a throwaway owner.

- [ ] **Step 1:**
  1. Bring the stack up.
  2. Seed `hello-node`, register it, drive a task to a READY workspace, and claim a run.
  3. Commit a change (unpushed).
  4. Start a long `exec` (`node -e "setTimeout(()=>{},60000)"`), then run `docker compose -p aether-m3d restart executor`.
  - Expected:
    - the exec call fails;
    - after the restart, 0 `aether.managed` containers;
    - the worktree and its commit are intact;
    - a `workspace.reconciled` audit row with `startup: true`.
- [ ] **Step 2:**
  1. Mark the workspace DELETED by SQL behind the executor's back.
  2. Add a second workspace with no commits, also marked DELETED.
  3. Wait for a reconcile pass, or restart the executor.
  - Expected: the unpushed one is `kept` and still on disk; the clean one is `removed`.
- [ ] **Step 3:** Docker restart stand-in:
  1. `docker kill` the run container → the next exec recreates it and passes.
  2. Stop `docker-socket-proxy` → executor health `degraded` with `docker unreachable`.
  3. Start it again → `ok`.
- [ ] **Step 4:** A fresh suite on the workspace → a record with `freshInstall: true` and a `test_runs.fresh_install` row.
- [ ] **Step 5:** Tear down with `down -v`, remove the data volume by hand, and remove any `aether.managed` leftovers I created. Ledger the outcome.
