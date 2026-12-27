# 11 — Local Execution & Docker Architecture

## 1. Components

| Component | Trust | Docker access | Credentials | Role |
|---|---|---|---|---|
| `executor` | Trusted (no LLM, no untrusted code in-process) | Via `docker-socket-proxy` only | Ephemeral GitHub token *per push call*, never stored | Workspaces, worktrees, sandbox lifecycle, exec, host-side git, scanners, evidence |
| `docker-socket-proxy` | Trusted | Mounts `/var/run/docker.sock:ro` | — | Allows only `containers`, `exec`, `images` (pull), `networks`, `volumes`, and denies `build`, `swarm`, `system`, `plugins`, `secrets`, `auth`. The executor additionally validates every create spec (§4). |
| `sandbox-<workspace>` | **Untrusted** | None | None | Runs repository code |
| `egress-proxy` | Trusted | None | — | HTTP(S) CONNECT proxy with domain allowlist; only reachable from sandbox networks |

The agent runtime has **no Docker access** and **no filesystem access** to workspaces. It goes through the executor API with a capability token.

## 2. Storage layout (host volume `aether-data`)

```
/var/lib/aether/
├── mirrors/{repositoryId}.git          # bare mirror (git clone --mirror), shared object store per repo
├── workspaces/{workspaceId}/           # git worktree for one task (one write-mode workspace per task)
├── caches/{projectId}/{ecosystem}/     # package caches (npm, pip, uv) — per project, never shared across projects
├── artifacts/{yyyy}/{mm}/{sha256}      # content-addressed artifact store
└── tmp/
```

The executor container mounts `/var/lib/aether` at the **same absolute path** as on the Docker host (or inside the Docker Desktop VM / WSL2 distro). Bind mounts it requests for sandboxes then resolve correctly, which avoids the classic Docker-in-Docker path mismatch.

## 3. Workspace lifecycle

```mermaid
stateDiagram-v2
    [*] --> PROVISIONING: task ASSIGNED (outbox → workspace-ops)
    PROVISIONING --> READY: mirror fetched, worktree created, branch created at base SHA
    READY --> IN_USE: run claims workspace (sandbox container started)
    IN_USE --> READY: run ends (container stopped & removed; worktree kept)
    READY --> SUSPENDED: idle > 24h (worktree kept, nothing running)
    SUSPENDED --> READY: next run
    READY --> TEARING_DOWN: task DONE / CANCELLED / REJECTED (+ retention period)
    TEARING_DOWN --> DELETED: worktree removed, git worktree prune, branch ref kept on remote only
    PROVISIONING --> ERROR
    IN_USE --> ERROR: executor crash / disk full
    ERROR --> READY: reconciliation repaired
```

**Provision (idempotent by `workspaceId`):**
1. `git --git-dir=mirrors/X.git fetch --prune origin`, using a read-only token minted for this call.
2. `git --git-dir=mirrors/X.git worktree add --no-checkout workspaces/W -b <branch> <base_sha>`, then `checkout`.
3. Record `base_sha` and `branch`, and set the `.git` file read-only (see §5).

**Containers are per run, worktrees are per task.** A container's filesystem holds no state that matters. All durable state is in the worktree plus the DB, so a crashed container is simply recreated.

## 4. Sandbox container specification

```yaml
image: aether/sandbox-polyglot@sha256:…     # pinned digest from repo execution profile
user: "10001:10001"
read_only: true                              # root filesystem
tmpfs: ["/tmp:size=1g,mode=1777", "/home/sandbox:size=512m"]
mounts:
  - /var/lib/aether/workspaces/{W} → /workspace (rw, nosuid, nodev)
  - /var/lib/aether/caches/{P}/npm → /home/sandbox/.npm (rw)   # per project
cap_drop: [ALL]
security_opt: ["no-new-privileges:true", "seccomp=default", "apparmor=docker-default"]
pids_limit: 512
cpus: 2.0
memory: 4g
memory_swap: 4g                              # no swap beyond memory
ulimits: { nofile: 4096 }
network: none                                # default
environment: { CI: "true", HOME: /home/sandbox }   # allowlisted variables only, no secrets
labels: { aether.workspace: W, aether.run: R, aether.managed: "true" }
init: true                                   # reap zombies
stop_timeout: 10
```

The executor **refuses** any create request that has `privileged`, extra capabilities, host network/PID/IPC namespaces, device mounts, bind mounts outside `/var/lib/aether/{workspaces,caches}`, or the Docker socket. These checks are enforced in code and covered by tests (see 14).

**Optional hardening (U-05):** a gVisor (`runsc`) runtime for sandboxes on a Linux host. It is not available on Docker Desktop for Windows.

## 5. Git inside vs. outside the sandbox

- A worktree's `.git` is a *file* pointing to `mirrors/X.git/worktrees/W`. That path is **not** mounted into the sandbox, so `git` inside the sandbox does not work. This is intended: the sandbox has no history access, cannot run git hooks, and cannot reach other tasks' objects.
- All git operations run **in the executor** with explicit paths that ignore any `.git` file the agent may have altered:
  `git --git-dir=mirrors/X.git/worktrees/W --work-tree=workspaces/W -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.file.allow=never …`
- Before `commit`, the executor rejects changes to `.git`, symlinks pointing outside the worktree, files > 10 MB (configurable), and paths matching secret patterns. Gitleaks runs on the staged diff, and a hit blocks the commit with `POLICY_DENIED: SECRET_DETECTED`.

## 6. Network policy

| Phase | Network | Purpose |
|---|---|---|
| `install` | `sandbox-W` internal network + `HTTPS_PROXY=http://egress-proxy:3128` | Dependency installation from allowlisted registries only (default: `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, plus repo-profile additions approved by the PO) |
| `lock` | Same as `install` (own network, egress proxy, same allowlist) | Lockfile updates after an agent edits a manifest (IN-126) |
| `build`, `test`, `tool` | `none` | No network at all |

The egress proxy logs every CONNECT (domain, bytes) as an artifact of the run, and denied requests surface as warnings in the run's live view. Lockfile-respecting install commands are enforced by the profile (`npm ci`, `pnpm install --frozen-lockfile`, `uv sync --frozen`); a profile may list up to 5, which run in order. Lockfiles change only in the `lock` phase, so a dependency change shows in the diff as a manifest edit plus its lockfile. Changes to dependency manifests and lockfiles automatically trigger a security review.

## 7. Command policy (defence in depth)

The container is the security boundary. The command policy reduces wasted or dangerous runs.

- `exec` takes **argv**, never a shell string. `sh -c` is permitted only when the repo profile enables it, and it is then logged with full text.
- Allowlist per phase. Examples:
  - `install`: profile install commands only.
  - `lock`: exactly one of `pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile`, `npm install --package-lock-only --ignore-scripts`, `yarn install --mode update-lockfile --no-immutable`, `uv lock`, and only for a tool the profile already installs with; nothing added (no package names or registries); never a shell. Config files in the worktree (`.npmrc`, `.pnpmfile.cjs`, `.yarnrc.yml`, build backends) apply as they do to `install`, so `lock` opens no network the profile did not.
  - `test`: profile suites + `node`, `npx <allowlisted bins>`, `python -m pytest`, `pnpm|npm|yarn run <script in package.json>`.
  - `tool`: `ls, cat, grep, rg, find, sed -n, head, tail, wc, diff, tsc, eslint, prettier --check, ruff, mypy`.
- Always denied: `sudo`, `su`, `docker`, `ssh`, `scp`, `curl`/`wget` (outside install), `git` (use git tools), `nc`, `chmod +s`, writes outside `/workspace` and `/tmp`.
- Limits per command: timeout (default 10 min test, 15 min install, 10 min lock, 60s tool), output capture capped at 2 MB per stream, with full output stored as an artifact and truncated in the tool result.

## 8. Evidence capture

`qa:run-suite` runs the **profile-defined** command for the named suite. The agent cannot change the command line. The executor:
1. records the head SHA of the worktree (from git) at start and verifies it is unchanged at the end
2. captures exit code, duration and stdout/stderr, and JUnit/JSON reports if configured
3. stores outputs as artifacts (secret-redacted)
4. signs the `TestRunRecord` with HMAC (executor key) and POSTs it to `/internal/v1/evidence/test-runs`.

If the worktree is dirty, i.e. there are uncommitted changes, the record is marked `dirty=true` and is **not acceptable as evidence** for state transitions.

## 9. Concurrency, quotas, cleanup

- Global sandbox limit (default 4 concurrent containers), per-project limit (2), and memory/CPU budget checks before starting a container. When saturated, runs wait in `QUEUED`.
- Disk watermark: above 85% usage, new provisioning stops and the PO is alerted. GC removes `DELETED` worktrees, prunes mirrors, and evicts caches by LRU.
- **Startup reconciliation:** the executor lists containers labelled `aether.managed=true` and worktrees on disk, compares them with `/v1/admin/workspaces` state from the control plane, kills orphan containers, and reports orphan worktrees (it never deletes worktrees with unpushed commits without PO confirmation).

## 10. Recovery semantics

| Failure | Detection | Recovery |
|---|---|---|
| Sandbox container dies (OOM, crash) | exec error / Docker event | Tool returns error to agent; container recreated on next exec; repeated OOM → `LIMIT_EXCEEDED` |
| Executor restarts | control plane health check, executor reconciliation | In-flight exec calls fail as `UPSTREAM_EXECUTOR` (retryable); worktrees intact; runs resume |
| Runtime worker dies | Lease expiry (reaper) | Run attempt `LOST`; new attempt resumes from LangGraph checkpoint against the same worktree |
| Docker daemon down | Executor health `/v1/health` | Scheduler stops dispatching sandbox-needing runs; tasks keep their state; alert |
| Host reboot | All of the above | Compose restarts services; reconciliation; leases expire; runs resume |

## 11. Host platform note (Windows)

The current development machine is Windows 11. The recommended setup is Docker Desktop with the WSL2 backend, keeping `/var/lib/aether` **inside the WSL2 Linux filesystem**. NTFS bind mounts are very slow for `node_modules`-heavy workloads and have permission semantics that break non-root containers. A dedicated Linux host would also allow gVisor. See U-03.
