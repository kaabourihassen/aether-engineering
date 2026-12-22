# M3c — Host-side Git and Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents read and commit their task branch only through the executor's host-side git, and test evidence exists only as executor-signed `TestRunRecord`s stored by the control plane.

**Architecture:** The executor gains `git:status`, `git:diff`, `git:commit` and `qa:run-suite`. All git runs in the executor with explicit `--git-dir/--work-tree` (M3a hardening); commits pass pre-commit checks and a secret scan (built-in patterns plus gitleaks) with the sandbox paused. `qa:run-suite` runs the profile's suite through the M3b sandbox, brackets it with head-SHA and dirty checks, signs the record with HMAC-SHA256 over canonical JSON, and POSTs it to the control plane. The control plane verifies the signature and the workspace/run binding, then stores `artifacts` and `test_runs` rows.

**Tech Stack:** Python 3.12 / FastAPI executor, git CLI, gitleaks (pinned binary in the executor image), NestJS + Drizzle control plane, raw SQL migrations, JSON Schema contracts with TS and Python codegen.

**Spec:** `docs/blueprint/11-execution-environment.md` §5 (git), §8 (evidence); `07-communication-contracts.md` §6 (routes, `TestRunRecord`); `08-database-schema.md` (`test_runs`, `artifacts`); `09-api-specification.md` (internal `/evidence/test-runs`, executor git routes); `10-github-integration.md` §6 (trailers); `13-security-model.md` TH6, TH7; `15-milestones.md` M3 AC 4–6.

## Global Constraints

- All git runs in the executor: `git --git-dir=mirrors/X.git/worktrees/W --work-tree=workspaces/W -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.file.allow=never …` (doc 11 §5). Use `Git.run` / the existing `HARDENING` prefix; never trust the worktree's `.git` file.
- Before `commit`, reject: changes to `.git`, symlinks pointing outside the worktree, files > 10 MB (configurable: `MAX_COMMIT_FILE_BYTES`, default 10485760), and paths matching secret patterns. Gitleaks runs on the staged diff; a hit blocks the commit with `POLICY_DENIED` and `reason: "SECRET_DETECTED"` (doc 11 §5).
- Trailers on every commit (doc 10 §6), exactly: `Aether-Task: <task key>`, `Aether-Run: <run id>`, `Aether-Agent: <agent key@version>`.
- `qa:run-suite` runs the **profile-defined** command for the named suite; the agent cannot change the command line (doc 11 §8).
- The record holds the head SHA at start, verified unchanged at the end; a dirty worktree (uncommitted changes) makes `dirty=true`, and such a record is **not acceptable as evidence** (doc 11 §8).
- Outputs are stored as secret-redacted artifacts (M3b `ArtifactStore`).
- `executorSignature` = HMAC-SHA256 with the executor's key over the record (doc 07 §6). The record is POSTed to `/internal/v1/evidence/test-runs` (executor service token).
- TH6: evidence comes only from executor-signed test runs bound to the head SHA. TH7: gitleaks on staged diffs blocks the commit.
- Tool names (agent definitions in `agents/`): `ws.git_status`, `ws.git_diff`, `ws.git_commit`, `qa.run_suite`.
- Commits, PRs and merges follow the repository's rules (Co-Authored-By trailer; PR to main only).

## Review Focus

1. **A commit message that forges trailers** (`Aether-Run: …` lines, or `\n\nAether-Task:` in the body): the message is refused (400), so only executor trailers appear (Task 4: `test_commit_refuses_forged_trailers`).
2. **A file swapped for a symlink to outside the worktree, or a 10 MB+ blob, or a `.env`/`id_rsa` path, staged among good files**: the whole commit is refused, and the index is left unstaged as before (Task 3, Task 4: `test_commit_refusal_leaves_nothing_staged`).
3. **Huge status or diff output** (5 000+ changed files, a 50 MB diff): the response is bounded (`truncated: true`), and memory stays bounded (Task 2: `test_diff_is_capped`, `test_status_is_capped`).
4. **Evidence posted twice, posted for another task's workspace, or with any field changed**: same id and signature → idempotent 200; wrong binding → 403; any changed field → 401 `EVIDENCE_SIGNATURE_INVALID` (Task 6).
5. **The worktree changes during a suite run** (a `files:write` mid-run, a commit mid-run, or the suite's package.json `scripts` edited on the branch): `dirty=true` for the first two; `scriptsChanged=true` for the third, so a reviewer sees it (Task 5: `test_run_suite_flags_changes_during_the_run`, `test_run_suite_flags_changed_scripts`).

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/contracts/schemas/execution.schema.json` | `GitStatusResult`, `GitDiffRequest/Result`, `GitCommitRequest/Result`, `RunSuiteRequest`, `TestRunRecord`; `taskKey` on `WorkspaceProvisionRequest` |
| `packages/contracts/fixtures/contract-fixtures.json` | valid/invalid fixtures, plus the `evidence-signature` vector checked by TS and Python |
| `services/executor/src/aether_executor/workspace_git.py` (new) | status, diff, commit for one worktree (explicit git-dir/work-tree) |
| `services/executor/src/aether_executor/commit_checks.py` (new) | pure pre-commit checks over staged entries |
| `services/executor/src/aether_executor/secret_scan.py` (new) | built-in secret patterns + gitleaks wrapper |
| `services/executor/src/aether_executor/evidence.py` (new) | canonical JSON, HMAC signing, record building, `EvidenceClient` |
| `services/executor/src/aether_executor/api.py`, `auth.py`, `workspaces.py`, `git.py`, `errors.py`, `main.py`, `settings.py` | routes, claims (`agt`, `tsk`), admin-dir snapshots, capped git reader, `reason` on problems, wiring |
| `apps/control-plane/migrations/0009_evidence.sql`, `src/database/schema.ts` | `artifacts`, `test_runs` |
| `apps/control-plane/src/evidence/` (new: `evidence.module.ts`, `evidence.controller.ts`, `evidence.service.ts`, `signature.ts`) | verify, bind, store |
| `services/Dockerfile`, `infra/compose/docker-compose.yml`, `scripts/init-secrets.mjs`, `.github/workflows/ci.yml` | gitleaks binary, `evidence_signing_key` secret |

---

### Task 1: Contracts, provisioning snapshots and token claims

**Files:**
- Modify: `packages/contracts/schemas/execution.schema.json`, `packages/contracts/src/index.ts`, `packages/contracts/fixtures/contract-fixtures.json`
- Modify: `apps/control-plane/src/workspaces/workspaces.service.ts`, `apps/control-plane/test/integration/workspace-dispatch.test.ts`
- Modify: `services/executor/src/aether_executor/workspaces.py`, `services/executor/src/aether_executor/auth.py`
- Test: `services/executor/tests/test_workspaces.py`, `services/executor/tests/test_auth.py`, the contracts fixture tests (TS and Python)

**Interfaces:**
- Produces (schemas, camelCase on the wire):
  - `GitStatusResult {branch, headSha, baseSha, ahead: int, dirty: bool, files: [{path, status}] (maxItems 5000), truncated: bool}`; `status` is the two-letter porcelain v1 code.
  - `GitDiffRequest {against: "base" | "HEAD" | GitSha}`; `GitDiffResult {diff: string, truncated: bool, stats: {filesChanged, insertions, deletions}}`.
  - `GitCommitRequest {message: string 1..10000, paths?: WorkspacePath[] (maxItems 1000)}`; `GitCommitResult {sha: GitSha}`.
  - `RunSuiteRequest {suite: string pattern ^[a-z][a-z0-9-]{0,31}$}`.
  - `TestRunRecord {id, workspaceId, runId, headSha, suite, argv, sandboxImage, startedAt (date-time), durationMs, exitCode, timedOut, dirty, scriptsChanged, artifacts: {stdout: ArtifactRef, stderr: ArtifactRef}, executorSignature: ^[0-9a-f]{64}$}`, with `ArtifactRef {sha256: Sha256, sizeBytes: int ≥ 0}`. No JUnit fields: profiles have no report setting yet.
  - `WorkspaceProvisionRequest.taskKey?: string ^[A-Z][A-Z0-9]{1,9}-[0-9]{1,9}$` (optional, so older callers stay valid).
- Produces (executor):
  - `Workspaces.task_key_of(wid) -> str | None` and `Workspaces.base_of(wid) -> str`, read through `_ready_admin` like `profile()`. Files `aether-task` and `aether-base` are written to the admin dir before `READY_MARKER`.
  - `Capability.agt: str | None`, `Capability.tsk: str | None`.
- Produces (fixture) `evidence-signature`: `{key: "test-evidence-key", record: <a TestRunRecord without executorSignature, whose argv includes a non-ASCII item such as ["node","--test","tést"]>, canonical: "<canonical JSON>", signature: "<hex>"}`. Compute the values once with Python, then check them in both languages.

- [ ] **Step 1: Write failing tests.**
  - Contracts: the fixtures validate (valid ones pass, invalid ones fail), including:
    - a `TestRunRecord` with an uppercase-hex signature (invalid);
    - `GitDiffRequest {against: "main"}` (invalid).
  - TS (`packages/contracts/test/…`): `createHmac('sha256', key).update(canonicalJson(record)).digest('hex') === signature`. Import `canonicalJson` from a new shared `packages/contracts/src/canonical-json.ts`, and have the control plane re-export it from `common/canonical-json.ts`.
  - Python, `test_evidence_vector` in `services/executor/tests/test_evidence.py`: `canonical_json(record) == canonical` and `sign(key, record) == signature`. This test lands red now and turns green in Task 5.
  - `test_workspaces.py::test_provision_snapshots_task_and_base`: after provisioning with `taskKey: "HN-1"`, `task_key_of(wid) == "HN-1"` and `base_of(wid) == result.base_sha`.
  - `test_auth.py::test_claims_agent_and_task`: a token with `agt="backend-developer@1.0.0"` and `tsk=<uuid>` verifies to a Capability carrying both.
  - `workspace-dispatch.test.ts`: the provision request carries `taskKey` equal to the task's key.
- [ ] **Step 2: Run them, then confirm they fail.**
  Run `pnpm --filter @aether/contracts test`, `uv run pytest -q services/executor/tests/test_workspaces.py services/executor/tests/test_auth.py`, then from `apps/control-plane` run `pnpm exec vitest run --project integration test/integration/workspace-dispatch.test.ts`.
  Expected: FAIL (missing definitions, attributes and field).
- [ ] **Step 3: Implement.**
  - Add the schemas, the index mapping, and run `pnpm --filter @aether/contracts codegen && pnpm --filter @aether/contracts build`.
  - Snapshots in `workspaces.py`: write `aether-task` only when `taskKey` is given; always write `aether-base`.
  - Parse `agt` and `tsk` in `CapabilityVerifier.verify` (optional strings).
  - The control plane selects `tasks.key` and sends `taskKey`.
  - Edit the fixtures as text: never reserialize the file.
- [ ] **Step 4: Run the Step 2 commands, plus `pnpm --filter @aether/contracts typecheck`.**
  Expected: PASS, except `test_evidence_vector` (Task 5).
- [ ] **Step 5: Commit.** `feat(contracts): git and evidence contracts; provisioning snapshots task key and base; agt/tsk claims`

### Task 2: Read-only git — `git:status` and `git:diff`

**Files:**
- Create: `services/executor/src/aether_executor/workspace_git.py`
- Modify: `services/executor/src/aether_executor/git.py`, `services/executor/src/aether_executor/api.py`
- Test: `services/executor/tests/test_workspace_git.py` (new), `services/executor/tests/test_api.py`

**Interfaces:**
- Consumes: `Workspaces.base_of`, `Git`, `Storage`, contract models from Task 1.
- Produces:
  - `Git.capped(argv: list[str], *, cwd: Path | None, timeout_s: float, max_bytes: int) -> tuple[bytes, bool]`: stdout read incrementally; the process is killed at `max_bytes + 1`. Returns `(data[:max_bytes], truncated)` and raises `Upstream` on a non-zero exit when not truncated.
  - `WorkspaceGit(storage: Storage, git: Git, workspaces: Workspaces)` with:
    - `async status(wid) -> GitStatusResult`;
    - `async diff(wid, against: str) -> GitDiffResult`;
    - `tree_args(wid) -> list[str]` (`--git-dir=<admin>`, `--work-tree=<root>`; NotFound when not ready);
    - `async head(wid) -> str`;
    - `async is_dirty(wid) -> bool`.
- Values: `MAX_DIFF_BYTES = 1048576`; `MAX_STATUS_FILES = 5000`. Pass `-c core.quotepath=false` and use `-z` everywhere paths are parsed. `against: "base"` diffs `base_of(wid)` against the worktree (tracked changes, committed and uncommitted); `"HEAD"` diffs `HEAD`; a SHA must name a commit (`cat-file -e <sha>^{commit}`, else InvalidInput). Stats come from `--numstat -z` (binary files count as 0/0). `ahead` is `rev-list --count base..HEAD`. `dirty` is `status --porcelain` being non-empty (untracked files count; ignored ones don't).
- Routes:
  - `POST /v1/workspaces/{id}/git:status` (body `{}`; tool `ws.git_status`);
  - `POST /v1/workspaces/{id}/git:diff` (`GitDiffRequest`; tool `ws.git_diff`).

- [ ] **Step 1: Write failing tests** in `test_workspace_git.py`, against a provisioned fixture workspace (reuse the `test_files.py` helpers):
  - `test_status_clean_then_dirty`: clean → `dirty False, files [], ahead 0, headSha == baseSha`; after writing `a.txt` and editing `README.md` → `dirty True`, and the files include `("??","a.txt")` and `(" M","README.md")`.
  - `test_diff_against_base_head_and_sha`: an edit shows in all three; stats are `filesChanged 1, insertions 1, deletions 1`; `against` set to an unknown 40-hex SHA → InvalidInput.
  - `test_diff_is_capped`: a 3 MiB text change → `truncated True`, `len(diff) <= 1048576`.
  - `test_status_is_capped`: 5 001 new files → `len(files) == 5000`, `truncated True`.
  - `test_status_ignores_a_tampered_dot_git_file`: overwrite the worktree's `.git` file with `gitdir: /tmp/evil` → status still works (explicit git-dir).
  - API tests: tool `ws.git_status` and `ws.git_diff` required (403 without); another workspace's token → 403.
- [ ] **Step 2: Run them, then confirm they fail.** Run `uv run pytest -q services/executor/tests/test_workspace_git.py services/executor/tests/test_api.py -k git`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `Git.capped`, `WorkspaceGit` and the two routes. Construct `WorkspaceGit` in `create_app` and put it on `ExecutorContext.git_ws`.
- [ ] **Step 4: Run the Step 2 command.** Expected: PASS. On Linux, run them with the runner too.
- [ ] **Step 5: Commit.** `feat(executor): git:status and git:diff, bounded output`

### Task 3: Pre-commit checks and secret scan

**Files:**
- Create: `services/executor/src/aether_executor/commit_checks.py`, `services/executor/src/aether_executor/secret_scan.py`
- Modify: `services/executor/src/aether_executor/errors.py`
- Test: `services/executor/tests/test_commit_checks.py`, `services/executor/tests/test_secret_scan.py` (new)

**Interfaces:**
- Produces:
  - `StagedEntry(path: str, mode: str, size: int, link_target: str | None, deleted: bool)` (dataclass).
  - `check_staged(entries: list[StagedEntry], *, max_file_bytes: int) -> None`, which raises `PolicyDenied` with `reason`:
    - `GIT_PATH` for any path component equal to `.git`;
    - `SYMLINK_OUTSIDE` for a `120000` entry whose target is absolute or resolves (lexically, relative to the link's directory) outside the worktree;
    - `FILE_TOO_LARGE` for size > `max_file_bytes`;
    - `SECRET_PATH` for a basename matching `SECRET_PATHS`.
    - Deleted entries are never refused.
  - `SECRET_PATHS`: `.env`, `.env.*` (except `.env.example`, `.env.sample`, `.env.template`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*` (except `*.pub`), `.netrc`, `credentials.json`, `*.keystore`, `*.jks`.
  - `PolicyDenied(detail, reason: str | None = None)`; `body()` adds `"reason"` when it is set (other errors unchanged).
  - `async scan_diff(diff: bytes, *, gitleaks: str | None, timeout_s: float = 60) -> list[str]` returns finding descriptions with no secret values. It runs:
    - first, the built-in `redact.PATTERNS`, through the compiled combined regex, on added lines only (`+` lines, not `+++`);
    - then gitleaks when `gitleaks` (a binary path) is given: `gitleaks stdin --no-banner --redact --exit-code 0 --report-format json --report-path -`, parsing the JSON list into `RuleID` + `StartLine` descriptions.
    - Fail closed: a gitleaks error or timeout raises `Upstream("secret scanner failed")`. When `gitleaks` is None, only the built-in patterns run, and `main.py` logs a warning at startup (production images ship it; Task 7).

- [ ] **Step 1: Write failing tests.**
  - `test_commit_checks.py`, parametrized:
    - refused, with the expected reason: `.git/config`, `sub/.git/hooks/x`, symlink `../../etc/passwd`, symlink `/etc/passwd`, a 10 485 761-byte file, `.env`, `config/.env.production`, `id_rsa`, `deploy/key.pem`;
    - allowed: `src/.env.example`, `docs/id_rsa.pub`, symlink `lib/current -> ../lib-v2` (inside), a deleted `.env`, a 10 485 760-byte file.
  - `test_secret_scan.py`:
    - a diff adding `ghp_` + 36 chars → one finding naming the pattern, and the token is not in the description;
    - the same token on a removed `-` line → no finding;
    - when `shutil.which("gitleaks")`, a diff adding an AWS key pair → a gitleaks finding (skipped when it is not installed);
    - gitleaks set to a path that exits 2 → `Upstream`;
    - `PolicyDenied("x", reason="SECRET_DETECTED").body()["reason"] == "SECRET_DETECTED"`.
- [ ] **Step 2: Run them, then confirm they fail.** Run `uv run pytest -q services/executor/tests/test_commit_checks.py services/executor/tests/test_secret_scan.py`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the two modules and the `reason` field.
- [ ] **Step 4: Run the Step 2 command.** Expected: PASS (the gitleaks test skipped on Windows; run it on the Linux runner after installing gitleaks there).
- [ ] **Step 5: Commit.** `feat(executor): pre-commit checks and secret scan (built-in patterns + gitleaks)`

### Task 4: `git:commit`

**Files:**
- Modify: `services/executor/src/aether_executor/workspace_git.py`, `api.py`, `settings.py`, `main.py`
- Test: `services/executor/tests/test_workspace_git.py`, `services/executor/tests/test_api.py`

**Interfaces:**
- Consumes: `check_staged`, `scan_diff` (Task 3); `tree_args` and `head` (Task 2); `task_key_of` (Task 1); `Capability.agt`, `Capability.tsk`, `Capability.run_id`.
- Produces: `WorkspaceGit.commit(wid, *, message: str, paths: list[str] | None, task: str, run_id: str, agent: str) -> str`, which returns the new HEAD SHA.
- Algorithm (fixed order):
  1. Refuse the message (InvalidInput) when it contains NUL, or any line matching `^\s*aether-[a-z-]+\s*:` case-insensitively.
  2. `git add -A -- <paths or .>`; paths go through `files.confine`-style validation first (no `..`, no absolute paths).
  3. Read the staged entries:
     - `diff --cached --name-status -z --no-renames` gives paths and deleted flags;
     - `ls-files -s -z -- <path>` gives the modes;
     - `cat-file -s :<path>` gives sizes;
     - `cat-file -p :<path>` gives link targets for `120000` entries.
  4. `check_staged`.
  5. `scan_diff(Git.capped(["diff","--cached","--no-color","-U0"], max_bytes=32 MiB))`; a truncated staged diff is refused with `FILE_TOO_LARGE`. Any finding → `PolicyDenied(…, reason="SECRET_DETECTED")`.
  6. Nothing staged → `Conflict("nothing to commit")`.
  7. `commit --no-verify --cleanup=strip -F -`, with message `"<message>\n\nAether-Task: <task>\nAether-Run: <run>\nAether-Agent: <agent>\n"` on stdin, `-c user.name="Aether <agent>"`, `-c user.email=<COMMIT_EMAIL>`, `-c commit.gpgsign=false`.
  8. On any refusal after step 2: `reset -q` (unstage everything), so the index is as before.
- `task` = `task_key_of(wid)`, or else the token's `tsk`, or else 403. `agent` = `agt`, or else 403. `COMMIT_EMAIL` setting, default `aether-bot@users.noreply.aether.local` (the GitHub App identity replaces it in M4).
- Route `POST /v1/workspaces/{id}/git:commit` (tool `ws.git_commit`): runs inside `ctx.sandbox_paused(wid)` and the repository's git lock, and returns `GitCommitResult`.

- [ ] **Step 1: Write failing tests.**
  - `test_commit_records_trailers_and_identity`: write `a.txt`, commit `"feat: add a"`. Then `git log -1 --format=%B%n%an%n%ae` contains the three trailer lines exactly, the author is `Aether backend-developer@1.0.0`, and status is clean.
  - `test_commit_selected_paths_only`: two changed files, `paths=["a.txt"]` → `b.txt` stays unstaged.
  - `test_commit_refuses_forged_trailers` (parametrized): `"x\n\nAether-Run: other"`, `"Aether-Task: AE-1"`, `"x\n\n  aether-agent: y"` → 400 each (git reads trailer keys case-insensitively, so the rule is case-insensitive).
  - `test_commit_blocks_planted_secret`: a file with `ghp_…` → 403 body `{code: "POLICY_DENIED", reason: "SECRET_DETECTED"}`, HEAD unchanged.
  - `test_commit_refusal_leaves_nothing_staged`: `.env` plus a good file → 403 `SECRET_PATH`; `diff --cached --name-only` is empty.
  - `test_commit_nothing_to_commit_is_409`.
  - API: tool `ws.git_commit` required; the sandbox is paused around the commit (FakeSandbox events `pause`, `unpause`).
- [ ] **Step 2: Run them, then confirm they fail.** Run `uv run pytest -q services/executor/tests/test_workspace_git.py services/executor/tests/test_api.py -k commit`. Expected: FAIL.
- [ ] **Step 3: Implement** `commit` and the route.
- [ ] **Step 4: Run the Step 2 command, then the whole executor suite.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(executor): git:commit with trailers, pre-commit checks and secret scan`

### Task 5: Signed evidence — `qa:run-suite`

**Files:**
- Create: `services/executor/src/aether_executor/evidence.py`
- Modify: `api.py`, `main.py`, `settings.py`, `sandbox.py` (only to expose the image reference: `SandboxManager.image_for(profile) -> str`)
- Test: `services/executor/tests/test_evidence.py` (new), `services/executor/tests/test_api.py`

**Interfaces:**
- Consumes: `WorkspaceGit.head`, `WorkspaceGit.is_dirty`, `Workspaces.base_of`, `Workspaces.profile`, `SandboxManager.run(..., active=)`, `ArtifactStore.path`.
- Produces:
  - `canonical_json(value) -> bytes`: `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()`, with `None` values dropped from objects (same as TS `canonicalJson` dropping `undefined`).
  - `sign(key: bytes, record: dict) -> str`: HMAC-SHA256 hex over `canonical_json(record without "executorSignature")`.
  - `EvidenceClient(http, token).post_test_run(record: dict) -> None`: POST `/internal/v1/evidence/test-runs` with the executor service token; anything other than 200/201 → `Upstream`.
  - `scripts_changed(base_json: bytes | None, head_json: bytes | None) -> bool`: compares `scripts_of(...)` of the root `package.json` at base and at HEAD (`git show <sha>:package.json`, with a missing file treated as `{}`).
- `qa:run-suite` (tool `qa.run_suite`):
  1. The suite must be in the profile, else 404 `NotFound`.
  2. Record `head0` and `dirty0`.
  3. Run `Decision(argv=suite.argv, timeout_s=suite.timeoutSec or 600, shell_text=None)` with phase `test`. This deliberately skips the command policy: the argv is the profile's own.
  4. Record `head1` and `dirty1`.
  5. `dirty = dirty0 or dirty1 or head0 != head1`; `headSha = head0`.
  6. Build the record (`id` uuid4, `startedAt` UTC ISO with `Z`, artifact sizes from `ArtifactStore.path(sha).stat().st_size`), sign it, POST it, and return it.
  The settings `EVIDENCE_SIGNING_KEY` (`_FILE`) are required for the route, which returns 502 `Upstream` when unset.

- [ ] **Step 1: Write failing tests.**
  - `test_evidence_vector` (from Task 1) now targets real functions.
  - `test_tampering_any_field_breaks_the_signature`: for each top-level key, plus `artifacts.stdout.sha256`, change it → `sign(...) != record["executorSignature"]`.
  - `test_scripts_changed`.
  - API tests with FakeSandbox and a MockTransport control plane that records the POST:
    - `test_run_suite_posts_a_signed_record`: suite `unit` → 200; the posted body equals the returned one; the signature verifies; `argv == ["npm","test"]`; `dirty False`; `headSha` = provisioned base.
    - `test_run_suite_unknown_suite_is_404`.
    - `test_run_suite_ignores_agent_argv`: an extra `argv` in the body → 400 (`additionalProperties`).
    - `test_run_suite_flags_changes_during_the_run`: FakeSandbox.run writes a file into the worktree → `dirty True`.
    - `test_run_suite_flags_changed_scripts`: commit a changed `scripts.test` first → `scriptsChanged True`.
    - `test_run_suite_evidence_post_failure_is_502`.
- [ ] **Step 2: Run them, then confirm they fail.** Run `uv run pytest -q services/executor/tests/test_evidence.py services/executor/tests/test_api.py -k "suite or evidence"`. Expected: FAIL.
- [ ] **Step 3: Implement** `evidence.py` and the route, and wire them in `create_app`.
- [ ] **Step 4: Run the Step 2 command, the whole executor suite, ruff and mypy.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(executor): qa:run-suite with signed TestRunRecord evidence`

### Task 6: Control plane — evidence store

**Files:**
- Create: `apps/control-plane/migrations/0009_evidence.sql`, `apps/control-plane/src/evidence/{evidence.module.ts,evidence.controller.ts,evidence.service.ts,signature.ts}`
- Modify: `apps/control-plane/src/database/schema.ts`, `src/app.module.ts`, `src/config/config.ts`, `scripts/init-secrets.mjs`, `infra/compose/docker-compose.yml`
- Test: `apps/control-plane/test/integration/evidence.test.ts` (new), `apps/control-plane/test/unit/evidence-signature.test.ts` (new)

**Interfaces:**
- Consumes: the `TestRunRecord` contract and `canonicalJson` (Task 1); `AuditService.append`.
- Produces:
  - **Tables**, as doc 08 plus the M3c columns:
    - `artifacts(id uuid pk, project_id, run_id, kind text, media_type text, size_bytes bigint, sha256 text, storage_path text, redacted bool default false, retention_until, created_at)`;
    - `test_runs(id uuid pk, workspace_id, run_id, head_sha, suite, argv text[], sandbox_image, exit_code, passed int, failed int, skipped int, duration_ms, stdout_artifact_id, stderr_artifact_id, junit_artifact_id, executor_signature, started_at, timed_out bool not null, dirty bool not null, scripts_changed bool not null, record jsonb not null, created_at)`;
    - index `test_runs_sha_idx (workspace_id, head_sha)`.
    - The app DB role gets the same grants as other tables; follow `0008`.
  - `verifyEvidenceSignature(key: Buffer, record: TestRunRecord): boolean` (timing-safe compare).
  - `POST /internal/v1/evidence/test-runs`, `@Auth({ service: ['executor'] })`:
    1. `assertContract('TestRunRecord')`.
    2. Signature invalid → 401 `EVIDENCE_SIGNATURE_INVALID`.
    3. Workspace unknown, run unknown, or `agent_runs.task_id` different from `workspaces.task_id` → 403.
    4. Same `id` already stored with the same signature → 200 `{id}` (idempotent); same id with a different signature → 409.
    5. Otherwise insert the two `artifacts` rows (`kind` stdout/stderr, `media_type` `text/plain`, `storage_path` `artifacts/<yyyy>/<mm>/<sha256>` from `startedAt`, `redacted true`, `project_id` from the workspace, `run_id`) and the `test_runs` row in one transaction, audit `evidence.test_run_recorded`, and return 201 `{id}`.
  - Secret `evidence_signing_key`: generated by `init-secrets.mjs` (32 random bytes, base64url), mounted as `EVIDENCE_SIGNING_KEY_FILE` in the control plane and the executor; config `evidenceSigningKey: required(env, 'EVIDENCE_SIGNING_KEY')`.

- [ ] **Step 1: Write failing tests.**
  - Unit: the shared fixture vector verifies, and a one-character change fails.
  - Integration, with a seeded workspace and run of its task:
    - `records a signed test run` → 201; then the `test_runs` row has `dirty false` and two `artifacts` rows linked to it;
    - `replay is idempotent` → 200 with the same id; `same id, other signature` → 409;
    - `tampered exitCode` → 401 `EVIDENCE_SIGNATURE_INVALID`;
    - `run of another task` → 403;
    - `runtime service token` → 403;
    - `dirty record is stored and flagged` → `dirty true`.
- [ ] **Step 2: Run them, then confirm they fail.** From `apps/control-plane`, run `pnpm exec vitest run --project integration test/integration/evidence.test.ts` and `pnpm exec vitest run --project unit test/unit/evidence-signature.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the migration, schema, module, secret and compose wiring.
- [ ] **Step 4: Run the Step 2 commands, then `pnpm lint typecheck test` and `docker compose -f infra/compose/docker-compose.yml config -q`.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(control-plane): evidence endpoint stores signed test runs and artifacts`

### Task 7: Image, CI, live checks and docs

**Files:**
- Modify: `services/Dockerfile` (gitleaks for the executor), `.github/workflows/ci.yml`, `services/executor/tests/test_docker_live.py`, `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-54 to IN-57), `docs/blueprint/15-milestones.md` (M3 AC 4–6 notes), `README.md`

**Interfaces:**
- Consumes: everything above.
- Values:
  - The gitleaks version is pinned with `ARG GITLEAKS_VERSION`, and the linux-amd64/arm64 tarball is checked against its release `sha256`, verified at build time.
  - It installs to `/usr/local/bin/gitleaks` only in images built with `PACKAGE=aether-executor`; any other package skips the stage's copy step. Settle the mechanism here and record a ruling.
  - Executor setting `GITLEAKS_PATH` defaults to `shutil.which("gitleaks")`.

- [ ] **Step 1: Write the failing live test** `test_commit_and_suite_live` in `test_docker_live.py`. Through `SandboxManager`, `WorkspaceGit` and the evidence functions against a real daemon:
  - `git status` in the sandbox fails (exec `git` → `PolicyDenied`; the image also has no git);
  - commit a passing change → the trailers are in `git log`;
  - planting `ghp_…` blocks the commit;
  - the suite run record has `exitCode 0`, `dirty False`, and a valid signature.
- [ ] **Step 2: Run it** against the docker-socket-proxy (start the test proxy containers as in M3b). Expected: FAIL before the wiring exists, then PASS.
- [ ] **Step 3: Implement the image and CI changes.**
  - In the CI python job, install gitleaks (same pinned version and checksum).
  - Build the executor image; `docker run --rm --entrypoint gitleaks <executor image> version` prints the pinned version.
- [ ] **Step 4: Run the live check in an isolated `-p aether-m3c` stack** (pattern in the m3-progress memory).
  - Through the API: provision the hello-node fixture, `files:write` a change, `git:commit` → SHA with trailers; `git:commit` of a planted secret → 403 `SECRET_DETECTED`; `qa:run-suite unit` → 200 signed record, and the `test_runs` row exists with `dirty false`; write a file, then `qa:run-suite` → `dirty true`.
  - Tear down with `down -v`.
  - Then run the full checks: node lint, typecheck, codegen:check and test; integration; the Python suite; the Linux runner; ruff, ruff format and mypy; `-m docker`.
- [ ] **Step 5: Docs and commit.**
  - IN-54 host-side git routes and caps; IN-55 commit checks, secret scan and identity; IN-56 evidence signing and canonical JSON; IN-57 evidence store and binding.
  - The M3 AC 4–6 notes; a README section on git and evidence.
  - Commit `docs(m3c): git and evidence notes, executor gitleaks, CI`.

## Self-review notes

- **Spec coverage:**
  - §5 refusals → Task 3; the gitleaks block → Tasks 3, 4 and 7; trailers → Task 4; §8 steps 1–4 → Task 5 (JUnit is not configured anywhere yet, so it is not parsed; documented in IN-56); dirty → Task 5; doc 08 tables → Task 6; TH6 binding → Task 6; AC 4–6 → Task 7.
  - Not in M3c: `security.scan` / scanner-runs (M5 security agent), push (M4).
- The M3b deferred input (sandbox-edited scripts) → `scriptsChanged` (Task 5), shown to reviewers via the record.
