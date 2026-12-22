# M3b — Exec + Network Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents run commands in their workspace's sandbox via `POST /v1/workspaces/{id}/exec`. The command policy is argv-only, per phase. Timeouts and output caps apply, and full output goes to the artifact store. Networking is `none` in every phase but `install`. Installs go through a logging egress proxy with a domain allowlist and use per-project caches.

**Architecture:**
- **Run container.** Each run gets one long-lived sandbox container per workspace (`sleep infinity`, network `none`). Commands run in it through `docker exec`.
- **Install container.** An install gets its own short-lived container on a per-workspace internal network `aether-sandbox-<wid>`. The only other member of that network is the egress proxy, which the executor connects to it for the duration of the install. The proxy is a small trusted asyncio service (`services/egress-proxy`). It admits `CONNECT host:443` only for hosts registered for that network's subnet, and logs every request.
- **Command policy.** The policy is a pure function of the argv, the phase, the repository's execution profile, and the worktree's `package.json` scripts. The profile is snapshotted at provision.

**Tech Stack:** Python 3.12, FastAPI, docker SDK 7.2 (low-level API) through docker-socket-proxy, asyncio streams (egress proxy), pydantic contracts generated from JSON Schema, NestJS (provision payload).

**Spec:**
- docs/blueprint/11-execution-environment.md §1, §2, §4, §6, §7, §10
- docs/blueprint/07-communication-contracts.md §6 (exec)
- docs/blueprint/13-security-model.md TH2, TH3, TH7, TH13
- docs/blueprint/14-testing-strategy.md §2 (exec, network and sandbox rows)
- docs/blueprint/15-milestones.md M3, AC 1–2

## Global Constraints

- Never mount the Docker socket into anything but docker-socket-proxy. The egress proxy has no Docker access.
- No secret enters a sandbox. Sandbox env stays within the validator's allow-list `{CI, HOME, HTTPS_PROXY, HTTP_PROXY, NO_PROXY}`.
- `exec` takes argv, never a shell string. `sh -c`/`bash -c` is allowed only when the profile sets `allowShell: true`, and its full text is logged.
- Network: `install` → internal network `aether-sandbox-<wid>` plus `HTTPS_PROXY=http://egress-proxy:3128`. `build`, `test` and `tool` → `none`.
- Default egress allowlist: `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, plus the profile's `egressAllowlist`.
- Timeout defaults and maximums per phase: test 600 s, build 600 s, install 900 s, tool 60 s.
- Output: each stream is capped at 2 MiB (2 097 152 bytes) in the tool result. The full stream goes to the artifact store, capped at 64 MiB per stream. Artifacts are redacted before they are stored.
- Always denied, whatever the phase (argv[0] basename): `sudo`, `su`, `docker`, `ssh`, `scp`, `curl`, `wget`, `git`, `nc`, `ncat`, `netcat`, `chmod`, `mount`.
- Every container and network the executor creates passes the validator first. Every one carries the labels `aether.managed=true` and `aether.workspace=<wid>`.
- Ruff, ruff format and mypy strict must be clean. Every Python change is test-first.

## Review Focus

1. **A command that outlives its timeout or floods output.** The executor must return within timeout + 15 s. Its memory must stay bounded, and the sandbox must be killed. Test: `test_sandbox.py::test_timeout_kills_container_and_reports`, and the output-flood case in `test_capture.py`.
2. **A sandbox racing the executor's host-side `git apply`.** The run container is paused around the apply. Test: `test_api.py::test_patch_pauses_running_sandbox`.
3. **A sandbox that can reach the proxy's admin port, or an allowlisted name that resolves to a private address.** Admin requires the token. Private addresses are refused. Tests: `test_proxy.py::test_admin_requires_token` and `::test_private_address_denied`.
4. **A cancelled or revoked run whose container keeps running.** The revocation poll removes the run's containers. Test: `test_sandbox.py::test_revoked_run_containers_removed`.
5. **A concurrent install and exec on the same workspace, or a teardown during exec.** Teardown removes every container and network of the workspace. Test: `test_sandbox.py::test_teardown_removes_everything`.

---

### Task 1: Exec contracts; the profile travels with provisioning

**Files:**
- Modify: `packages/contracts/schemas/execution.schema.json` (+ regenerate: `pnpm --filter @aether/contracts codegen`)
- Modify: `apps/control-plane/src/workspaces/workspaces.service.ts`
- Modify: `services/executor/src/aether_executor/workspaces.py`
- Test: `packages/contracts/test/execution.test.ts` (create if absent), `apps/control-plane/test/integration/workspace-dispatch.test.ts`, `services/executor/tests/test_workspaces.py`, `services/executor/tests/executor_fixtures.py`

**Interfaces:**
- Produces, in the schema:
  - `ExecPhase` = enum `build|test|install|tool`.
  - `ExecRequest` `{argv: Argv, phase: ExecPhase, cwd?: WorkspacePath, timeoutSec?: 1..3600}`. No additional properties.
  - `ExecResult` `{exitCode:int, stdout:string, stderr:string, truncated:boolean, timedOut:boolean, durationMs:int≥0, commandRunId:Uuid, artifacts:{stdout:Sha256, stderr:Sha256, egress?:Sha256}, egress?:{allowed:string[], denied:string[]}}`.
  - `WorkspaceProvisionRequest` gains a required `executionProfile: ExecutionProfile`.
  - Python models `ExecRequest`, `ExecResult` and `ExecPhase` in `aether_contracts`.
- Produces, in Python:
  - `Workspaces.profile(wid: str) -> ExecutionProfile` reads `<admin>/aether-profile.json`.
  - `Workspaces.project_of(wid: str) -> str` reads `<admin>/aether-project`.
  - Both raise `NotFound` when the workspace is not READY.

- [ ] **Step 1: Write the failing tests**
  - Contracts (TS): `ExecRequest` refuses a string `argv`, an extra property and `phase: "deploy"`. `ExecResult` accepts a full example.
  - Executor: `test_provision_persists_profile_and_project`. After `provision`, `profile(wid).sandbox_image == "node"` and `project_of(wid) == req.project_id`. Neither file is inside the worktree (`not (path / "aether-profile.json").exists()`).
  - `executor_fixtures` provision requests carry `executionProfile: {"sandboxImage":"node","suites":{"unit":{"argv":["npm","test"]}}}`.
  - CP integration: the fake executor in `workspace-dispatch.test.ts` asserts that the provision body's `executionProfile` equals the repository's profile.
- [ ] **Step 2: Run them and watch them fail.** Run `pnpm --filter @aether/contracts test`, `uv run pytest services/executor/tests/test_workspaces.py -q` and the dispatch integration file. Expected: FAIL (unknown defs, missing `executionProfile`, missing `profile`).
- [ ] **Step 3: Implement.**
  - Edit the schema, then run codegen.
  - The control plane sends `executionProfile: repo.executionProfile` (select it in the provision query).
  - The executor writes both files in the admin dir before `READY_MARKER`, with the JSON from `req.execution_profile.model_dump(by_alias=True, exclude_none=True)`.
- [ ] **Step 4: Run the tests and watch them pass.** Run the same commands, plus `pnpm --filter @aether/contracts codegen:check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(contracts): exec request/result; provisioning carries the execution profile`

### Task 2: Command policy

**Files:**
- Create: `services/executor/src/aether_executor/command_policy.py`
- Test: `services/executor/tests/test_command_policy.py`

**Interfaces:**
- Produces:
  - `@dataclass(frozen=True) class Decision: argv: list[str]; timeout_s: int; shell_text: str | None`
  - `PHASE_TIMEOUTS = {"test": 600, "build": 600, "install": 900, "tool": 60}`
  - `DENIED = frozenset({"sudo","su","docker","ssh","scp","curl","wget","git","nc","ncat","netcat","chmod","mount"})`
  - `check(argv: list[str], phase: str, profile: ExecutionProfile, scripts: Mapping[str, str], timeout_sec: int | None) -> Decision` raises `PolicyDenied` and names the reason.
  - `package_scripts(worktree: Path) -> dict[str, str]` returns `{}` when `package.json` is missing, invalid, larger than 1 MiB, or a symlink.

Rules, applied in this order:
1. Deny when the basename of argv[0] is in `DENIED`, or argv[0] contains `/` other than as a `/usr/bin/`- or `/usr/local/bin/`-style absolute path. The basename is what gets checked.
2. `sh`/`bash` with `-c`: allowed only when `profile.allow_shell`, and only in test, build and tool. `shell_text = argv[2]`.
3. `install`: argv must equal `profile.install.argv` exactly. A profile with no install denies. The profile's install argv must start with one of `["npm","ci"]`, `["pnpm","install","--frozen-lockfile"]`, `["yarn","install","--immutable"]`, `["uv","sync","--frozen"]` or `["pip","install","--require-hashes"]`; otherwise deny with "install command is not lockfile-respecting".
4. `test`/`build`: allow any of these:
   - argv equal to a suite argv;
   - `node …`;
   - `npx <bin> …` with bin in `{jest, vitest, mocha, tsc, eslint, prettier, tsx}` and no `--yes`/`-y`/`-p`/`--package`;
   - `python|python3 -m pytest …`;
   - `npm|pnpm|yarn run <script>` (and `npm test`, `pnpm test`, `yarn test`) when the script exists in `scripts`.
   The timeout of a suite argv is `suite.timeoutSec` when set.
5. `tool`: argv[0] in `{ls, cat, grep, rg, find, sed, head, tail, wc, diff, tsc, eslint, prettier, ruff, mypy}`, with these per-tool refusals:
   - `sed` needs `-n`, and every other non-file argument must match `^\d+(,\d+)?p$`;
   - `find` refuses `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint`, `-fprint0`, `-fprintf` and `-fls`;
   - `rg` refuses `--pre` and `--pre=…`;
   - `prettier` requires `--check` and refuses `--write`;
   - `eslint` refuses `--fix`;
   - `ruff` allows `check` without `--fix`, or `format --check`.
6. Timeout: `min(timeout_sec or default, default)`, where default is the suite's timeout or the phase's.

- [ ] **Step 1: Write the failing tests.** Parametrized, one assertion each:
  - `["sh","-c","curl https://evil.example"]` in test without allowShell → denied (doc 14 row);
  - with `allowShell` → `shell_text` set;
  - `["/usr/bin/curl","x"]` → denied;
  - `["git","status"]` in tool → denied;
  - install with a different argv → denied;
  - a profile install `["npm","install"]` → denied (not lockfile-respecting);
  - `["npm","run","lint"]` with `lint` in scripts → allowed, and missing → denied;
  - `["npx","--yes","cowsay"]` → denied;
  - `["sed","-i","s/a/b/","f"]` → denied, and `["sed","-n","1,5p","f"]` → allowed;
  - `["find",".","-delete"]` → denied;
  - `["rg","--pre","sh","x"]` → denied;
  - `["prettier","--write","."]` → denied;
  - a tool `timeout_sec=600` → 60;
  - suite argv → its `timeoutSec`;
  - `package_scripts` on a symlinked `package.json` → `{}`.
- [ ] **Step 2: Run them.** `uv run pytest services/executor/tests/test_command_policy.py -q`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `check` and `package_scripts`.**
- [ ] **Step 4: Run them.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(executor): argv-only command policy per phase`

### Task 3: Artifact store, redaction, capped capture

**Files:**
- Create: `services/executor/src/aether_executor/artifacts.py`, `services/executor/src/aether_executor/redact.py`
- Modify: `services/executor/src/aether_executor/storage.py` (`artifacts` property)
- Test: `services/executor/tests/test_artifacts.py`, `services/executor/tests/test_capture.py`

**Interfaces:**
- Produces:
  - `redact(data: bytes) -> bytes` replaces matches with `[REDACTED]`. Patterns: `AKIA[0-9A-Z]{16}`, `gh[pousr]_[A-Za-z0-9]{36,}`, `github_pat_[A-Za-z0-9_]{22,}`, `sk-ant-[A-Za-z0-9_-]{20,}`, `xox[abpr]-[A-Za-z0-9-]{10,}`, `-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----`, and `eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`.
  - `ArtifactStore(storage).put(data: bytes, *, now: datetime | None = None) -> str` returns the sha256 of the stored (redacted) bytes. It writes `artifacts/<yyyy>/<mm>/<sha256>` atomically (tmp file plus `os.replace`) and is idempotent.
  - `ArtifactStore.path(sha: str) -> Path | None`.
  - `class Capture(result_cap: int = 2_097_152, artifact_cap: int = 67_108_864)`, with `feed(chunk: bytes)`, `text() -> str` (head up to result_cap, decoded utf-8 with replace) and `artifact_bytes() -> bytes`. Property `truncated` is true past result_cap. Bytes beyond artifact_cap are dropped and counted; `artifact_bytes()` then ends with `\n[aether: N bytes dropped]\n`.

- [ ] **Step 1: Write the failing tests.**
  - `test_redacts_known_token_shapes`: an AWS key, a GitHub token, a PEM block and a JWT. None survives.
  - `test_put_is_content_addressed_and_idempotent`
  - `test_put_stores_redacted_bytes`
  - `test_capture_truncates_result_not_artifact`: 3 MiB in, `len(text()) == 2 MiB`, artifact is 3 MiB.
  - `test_capture_bounds_memory_on_flood`: 100 × 1 MiB chunks, artifact ≤ 64 MiB + marker, dropped count reported.
  - `test_capture_splits_utf8_safely`
- [ ] **Step 2: Run them.** `uv run pytest services/executor/tests/test_artifacts.py services/executor/tests/test_capture.py -q`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(executor): artifact store with redaction, capped output capture`

### Task 4: Docker primitives and validator additions

**Files:**
- Modify: `services/executor/src/aether_executor/docker_client.py`, `services/executor/src/aether_executor/sandbox_spec.py`
- Test: `services/executor/tests/test_sandbox_spec.py`, `services/executor/tests/test_docker_live.py`

**Interfaces:**
- Produces in `sandbox_spec`:
  - `NETWORK_PREFIX = "aether-sandbox-"`
  - `build_network_spec(workspace_id: str) -> dict` returns `{"name": f"aether-sandbox-{wid}", "driver": "bridge", "internal": True, "labels": {...managed, workspace}}`.
  - `validate_network(spec: dict) -> None` refuses another prefix or a non-UUID suffix, `internal` other than True, a driver other than bridge, keys outside `{name, driver, internal, labels}`, and missing labels.
  - `build_spec(..., command: list[str] | None = None, mounts_extra: list[dict] | None = None, env_extra: dict[str,str] | None = None)` keeps its existing defaults.
  - `validate_spec` (M-6) additionally requires:
    - exactly one mount with Target `/workspace`, whose Subpath equals `workspaces/<labels[aether.workspace]>`;
    - any other mount must have Subpath `caches/<labels[aether.project]>/<npm|pip|uv>` and a Target in `{/home/sandbox/.npm, /home/sandbox/.cache/pip, /home/sandbox/.cache/uv}`;
    - mounts are unique by Target.
- Produces on `SandboxDocker`:
  - `create_network(spec) -> str`, which validates first;
  - `remove_network(name)` and `connect(network, container, aliases: list[str])`;
  - `disconnect(network, container)`, which never raises on "not connected";
  - `pause(cid)` and `unpause(cid)`;
  - `list_managed(**labels) -> list[dict]`, which uses label filters with `aether.managed=true` always included, and `list_networks(**labels) -> list[dict]`;
  - `exec_stream(cid, argv, *, workdir: str) -> tuple[str, Iterator[tuple[bytes|None, bytes|None]]]`, which wraps `exec_create(user="10001:10001", workdir=..., privileged=False)` and `exec_start(stream=True, demux=True)`;
  - `exec_exit_code(exec_id) -> int | None`;
  - `container_ip(cid, network) -> str | None`;
  - `network_subnet(name) -> str`.

- [ ] **Step 1: Write the failing tests.**
  - Validator: a second `/workspace` mount → refused; a workspace mount for another wid than the label → refused; a cache mount for another project → refused; a cache Target outside the set → refused; a duplicate Target → refused; the install spec with three cache mounts and `HTTPS_PROXY` → accepted; network spec with `internal: False` → refused; network name `aether-sandbox-x` → refused; valid network spec → accepted.
  - Live (`-m docker`): `test_exec_stream_returns_output_and_exit_code` (`["node","-e","process.stdout.write('hi');process.exit(3)"]` → b"hi", 3); `test_pause_unpause`; `test_internal_network_has_no_route` (container on `aether-sandbox-<wid>` cannot resolve `registry.npmjs.org`).
- [ ] **Step 2: Run them.** `uv run pytest services/executor/tests/test_sandbox_spec.py -q`. Expected: FAIL. Then run the live tests with the proxy (see README). Expected: FAIL (missing methods).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run both.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(executor): exec, network and pause primitives; validator pins mounts to the workspace (M-6)`

### Task 5: Egress proxy service

**Files:**
- Create: `services/egress-proxy/pyproject.toml` (package `aether-egress`, script `aether-egress = "aether_egress.main:run"`), `services/egress-proxy/src/aether_egress/{__init__,proxy,admin,main}.py`, `services/egress-proxy/tests/test_proxy.py`
- Modify: root `pyproject.toml` (workspace member), `uv.lock`, `services/Dockerfile` (COPY services/egress-proxy), `infra/compose/docker-compose.yml`, `scripts/init-secrets.mjs` (`egress_admin_token`)

**Interfaces:**
- Produces:
  - `class Sessions`: `put(sid, subnet: IPv4Network, allow: set[str])`, which raises `ValueError` on an overlapping subnet; `match(ip) -> Session | None`; `close(sid) -> list[dict]`, which closes its live tunnels; `log(sid) -> list[dict]`.
  - Log entry: `{"host","port","allowed":bool,"reason":str,"bytesOut":int,"bytesIn":int,"at":iso}`. At most 10 000 entries per session; past that the overflow is counted.
  - `async def serve_proxy(sessions, host, port, *, resolve=default_resolve)`.
  - `async def serve_admin(sessions, host, port, token)`.
  - Admin HTTP, every call with `Authorization: Bearer <token>` (otherwise 401):
    - `PUT /v1/sessions/{sid}` with `{subnet, allow[]}` → 204, or 409 on overlap;
    - `GET /v1/sessions/{sid}` → `{"connections":[...],"dropped":n}`;
    - `DELETE /v1/sessions/{sid}` → the same body, and removes the session.
  - Request head capped at 8 KiB, read within 10 s. Body capped at 64 KiB.
  - Proxy decisions:
    - a source IP with no session → 403 (not logged per session);
    - a method other than CONNECT → 405, logged with reason `method`;
    - a port other than 443 → reason `port`;
    - an IP-literal host → reason `ip-literal`;
    - a host not in allow (lowercase, trailing dot stripped, exact match) → reason `not-allowlisted`;
    - any resolved address that is not `is_global` → reason `private-address`;
    - an upstream connect failure → 502, reason `upstream`;
    - otherwise 200 and a bidirectional splice that counts bytes.
- Env: `EGRESS_ADMIN_TOKEN_FILE`; ports 3128 (proxy) and 3129 (admin).

- [ ] **Step 1: Write the failing tests** (in-process, 127.0.0.1, an upstream TCP echo server, `resolve` stubbed):
  - `test_allowlisted_connect_tunnels_and_counts_bytes`
  - `test_not_allowlisted_denied_and_logged` (doc 14 row)
  - `test_port_not_443_denied`
  - `test_ip_literal_denied`
  - `test_private_address_denied`
  - `test_plain_http_denied`
  - `test_unknown_source_denied`
  - `test_admin_requires_token`
  - `test_overlapping_subnet_conflict`
  - `test_delete_returns_log_and_closes_tunnels`
  - `test_oversized_head_rejected`
- [ ] **Step 2: Run them.** `uv run pytest services/egress-proxy -q`. Expected: FAIL (package missing).
- [ ] **Step 3: Implement.** Add the compose service `egress-proxy`:
  - image `aether/egress-proxy:dev`, built from `services/Dockerfile` with `PACKAGE: aether-egress, ENTRYPOINT: aether-egress`;
  - secrets `[egress_admin_token]`, networks `[core, egress]`, `read_only: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`.
  
  Add the network `egress: {}`. The executor gets:
  - `EGRESS_PROXY_CONTAINER: ${COMPOSE_PROJECT_NAME:-aether}-egress-proxy-1`;
  - `EGRESS_ADMIN_URL: http://egress-proxy:3129`;
  - `EGRESS_ADMIN_TOKEN_FILE`;
  - the secret.
- [ ] **Step 4: Run.** `uv run pytest services/egress-proxy -q`, ruff, mypy, and `docker compose -f infra/compose/docker-compose.yml config -q`. Expected: PASS / clean.
- [ ] **Step 5: Commit** `feat(egress-proxy): allowlisting CONNECT proxy with per-subnet sessions and a CONNECT log`

### Task 6: Sandbox manager (per-run lifecycle, exec, install)

**Files:**
- Create: `services/executor/src/aether_executor/sandbox.py`, `services/executor/src/aether_executor/egress.py`
- Modify: `services/executor/src/aether_executor/settings.py` (`egress_proxy_container: str | None`, `egress_admin_url: str | None`, `idle_container_seconds: float = 900`)
- Test: `services/executor/tests/test_sandbox.py` (fake `SandboxDocker` + fake egress), `services/executor/tests/test_docker_live.py`

**Interfaces:**
- Consumes:
  - `Decision` (Task 2);
  - `Capture` and `ArtifactStore` (Task 3);
  - the Task 4 docker methods;
  - `Workspaces.profile` and `project_of` (Task 1).
- Produces:
  - `EgressClient(http: httpx.AsyncClient, token)` with `open(sid, subnet, allow)` and `close(sid) -> dict`.
  - `class SandboxManager(docker, storage, artifacts, egress: EgressClient | None, *, images: dict[str,str], data_volume: str, proxy_container: str | None)`, with:
    - `async run(wid, run_id, decision: Decision, *, phase, cwd: str | None, image_key: str, project_id: str, allow: list[str]) -> ExecResult`;
    - `paused(wid) -> AsyncContextManager[None]`;
    - `async remove_run(run_id)`, `async remove_workspace(wid)` and `async reap_idle(now: float)`;
    - `running_count() -> int`.
  - Behaviour:
    - Non-install phases use the run container: labels `aether.run=<run_id>`, `aether.kind=run`, `aether.project=<pid>`. It is created on demand. A container of another run on the same workspace is removed first. A dead container is recreated. Calls on the same workspace are serialised through a per-workspace lock around create/remove; execs run concurrently.
    - Install creates the network, connects the proxy with the alias `egress-proxy`, opens a session with the subnet and `DEFAULT_ALLOW ∪ profile.egressAllowlist`, and creates the install container. That container carries the env `HTTPS_PROXY/HTTP_PROXY=http://egress-proxy:3128` and `NO_PROXY=""`, and mounts caches `npm`, `pip` and `uv` (dirs created by the executor). It then execs. In `finally`, it closes the session (the log becomes artifact `egress`, and `egress.allowed/denied` hold the unique hosts), removes the container, disconnects the proxy and removes the network.
    - Without a proxy configured, install raises `Upstream("egress proxy not configured")`.
    - Timeout: a watchdog removes the container (the exec stream ends), and the result has `timedOut=True` and `exitCode=124`.
    - `shell_text` is logged at INFO with the run id.
    - `paused` pauses every running container of the workspace and unpauses in `finally`.

- [ ] **Step 1: Write the failing tests** (fake docker records calls; deterministic clocks):
  - `test_exec_creates_run_container_once_and_reuses`
  - `test_other_run_container_replaced`
  - `test_dead_container_recreated`
  - `test_timeout_kills_container_and_reports` (fake stream blocks until the container is removed; result `timedOut`, `exitCode == 124`, returns within the deadline)
  - `test_output_stored_as_artifacts_and_truncated`
  - `test_install_uses_network_session_and_cleans_up` (the order of calls; `finally` cleanup even when the exec raises)
  - `test_install_without_proxy_is_upstream_error`
  - `test_paused_pauses_and_unpauses_on_error`
  - `test_revoked_run_containers_removed`
  - `test_teardown_removes_everything` (containers + network)
  - `test_reap_idle`
  
  Live (`-m docker`, needs `aether/egress-proxy:dev` and internet; skip when `EGRESS_TEST=0`):
  - `test_install_allowlisted_registry_reachable` (`npm view is-number version` via the manager with the node image → exit 0)
  - `test_install_non_allowlisted_denied_and_logged` (`npm view --registry=https://example.com/ is-number` → non-zero, `example.com` in `egress.denied`)
  - `test_test_phase_has_no_network` (`node -e "fetch('https://registry.npmjs.org').then(()=>process.exit(0),()=>process.exit(7))"` → 7)
  - `test_hostile_sandbox_rows`, one exec each: a write to `/etc/x` fails, `mount -t tmpfs none /mnt` fails, `ulimit -n 100000` fails, a fork bomb is bounded by pids and the executor answers `/v1/health`, and allocating 8 GB ends with exit 137
- [ ] **Step 2: Run them.** `uv run pytest services/executor/tests/test_sandbox.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them.** Unit, then live with the proxy plus `aether/egress-proxy:dev` (run as a container named in `EGRESS_PROXY_CONTAINER`, its admin port published to localhost for the test). Expected: PASS.
- [ ] **Step 5: Commit** `feat(executor): per-run sandbox lifecycle, exec with limits, install through the egress proxy`

### Task 7: Exec API, pause around host-side writes, lifecycle hooks

**Files:**
- Modify: `services/executor/src/aether_executor/api.py`, `main.py`, `auth.py` (a revocation callback), `workspaces.py` (teardown removes sandboxes first)
- Test: `services/executor/tests/test_api.py`, `services/executor/tests/test_health.py`

**Interfaces:**
- Consumes: `SandboxManager` (Task 6) and `check` (Task 2).
- Produces:
  - `POST /v1/workspaces/{id}/exec`. It requires tool `ws.exec` and the body is `ExecRequest`. It validates `cwd` with the files module's confinement: it must be an existing directory and no symlink component. It loads profile, project and scripts, calls `check`, then `manager.run`, and returns `ExecResult`.
  - `files:patch` and `files:write` run inside `manager.paused(wid)`.
  - `RevocationList` takes `on_revoked: Callable[[str], Awaitable[None]] | None` and calls it once per newly revoked run id.
  - A reaper task runs `reap_idle` every 60 s.
  - Teardown calls `manager.remove_workspace(wid)` before removing the worktree.
  - `/v1/health` reports `sandboxes: <running_count>`; the heartbeat reports `inFlight` from the same count.

- [ ] **Step 1: Write the failing tests.**
  - `test_exec_requires_ws_exec_tool`
  - `test_exec_denied_by_policy_is_403_policy_denied` (`sh -c curl`)
  - `test_exec_cwd_escape_refused`
  - `test_exec_returns_result` (fake manager)
  - `test_patch_pauses_running_sandbox`
  - `test_revocation_removes_run_containers`
  - `test_teardown_removes_sandboxes_before_worktree`
  - `test_health_reports_sandbox_count`
- [ ] **Step 2: Run them.** `uv run pytest services/executor/tests/test_api.py services/executor/tests/test_health.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement.** `create_app` builds the `SandboxManager` when `DOCKER_HOST` and `SANDBOX_IMAGES` are set. Otherwise `exec` answers `Upstream("sandbox runtime not configured")`.
- [ ] **Step 4: Run the whole executor suite.** `uv run pytest services/executor -q`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(executor): ws.exec endpoint; sandbox paused around host-side writes; revocation and teardown remove sandboxes`

### Task 8: CI, docs, live check

**Files:**
- Modify: `.github/workflows/ci.yml` (in `executor-docker`, build `aether/egress-proxy:dev` and start it), `docs/IMPLEMENTATION-NOTES.md` (IN rows), `docs/blueprint/15-milestones.md` (AC notes), `README.md` (exec + egress section)
- Add the hello-node `package-lock.json` (no dependencies) so that `npm ci` is a valid install.

- [ ] **Step 1:** CI. Add the proxy image build and the run (`docker run -d --name aether-test-egress-proxy -p 127.0.0.1:23129:3129 -e EGRESS_ADMIN_TOKEN=... aether/egress-proxy:dev`) with env `EGRESS_PROXY_CONTAINER`, `EGRESS_ADMIN_URL` and `EGRESS_ADMIN_TOKEN` for the pytest step.
- [ ] **Step 2:** Live check in an isolated `-p aether-m3b` stack. Through the API, for a seeded fixture workspace:
  - install `npm ci` → exit 0 with an egress log;
  - test `npm test` → pass;
  - test `sh -c curl` → 403 `POLICY_DENIED`;
  - test-phase fetch → fails;
  - cancel → containers and network gone.
  
  Then tear the stack down with `down -v`.
- [ ] **Step 3:** Docs. Add IN rows for the profile snapshot, the run container, the timeout kill, output caps, the egress proxy design and the redaction patterns. Update the M3 AC 1 and 2 notes.
- [ ] **Step 4:** Full checks: node lint, typecheck, codegen:check and test; integration; Python suite (Windows plus the Linux runner); ruff, ruff format and mypy.
- [ ] **Step 5: Commit** `docs(m3b): exec and egress notes, CI egress proxy, fixture lockfile`
