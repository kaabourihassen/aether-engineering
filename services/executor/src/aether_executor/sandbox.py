"""Sandbox lifecycle and command execution (doc 11 §3, §6, §7, §10).

- Run container: one per workspace and run, started on the first exec (`sleep infinity`, network none). Commands
  run in it through `docker exec`. Another run's container on the workspace is replaced; a dead one is recreated.
- Install container: one per install, on the workspace's internal network. The egress proxy is attached to that
  network for the install only, with a session that allows the profile's registries. Everything is removed after.
- Admission (doc 11 §9): before any container is created, the live managed containers are counted against the global
  limit (`capacity`), the per-project limit and the memory/CPU budgets; idle run containers are evicted LRU to make
  room, otherwise SANDBOX_BUSY (429). One admission lock makes the count and the create atomic; lock order is always
  workspace lock → admission lock, and eviction never takes a workspace lock (a container being reused is marked busy
  under the admission lock, so it is never evicted).
- Limits: a command past its timeout gets its container removed (the only reliable way to end a `docker exec`).
  Output is capped in the result and stored in full (redacted) as artifacts.

Docker calls are blocking (docker SDK); they run in threads. A command's output pump runs for the command's whole
life, so pumps get their own pool, and at most `capacity` commands run at once: hung commands can never take the
threads that Docker calls (the timeout kill among them) need.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
import uuid
from collections.abc import AsyncIterator, Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import requests
from aether_contracts import ExecResult, ExecutionProfile
from docker.errors import DockerException

from .artifacts import ArtifactStore, Capture
from .command_policy import Decision
from .disk import cache_marker
from .docker_client import SandboxDocker
from .egress import EgressClient
from .errors import NotFound, RunNotActive, SandboxBusy, Upstream
from .redact import redact
from .sandbox_spec import CACHE_TARGETS, WORKSPACE_TARGET, build_network_spec, build_spec
from .storage import Storage, checked_id

log = logging.getLogger("aether_executor.sandbox")

DEFAULT_ALLOW = ("registry.npmjs.org", "pypi.org", "files.pythonhosted.org")
PROXY_ALIAS = "egress-proxy"
TIMEOUT_EXIT = 124
KILL_GRACE_S = 15.0
IDLE_SECONDS = 900.0
EXIT_POLL_S = 2.0  # how long an exit code may lag the end of the output stream
NETWORK_PREFIX = "aether-sandbox-"
LIVE_STATES = frozenset({"created", "running", "paused", "restarting"})
GIB = 1024**3


def _text(capture: Capture) -> str:
    return redact(capture.text().encode("utf-8")).decode("utf-8", "replace")


def _always() -> bool:
    return True


class SandboxManager:
    def __init__(
        self,
        docker: SandboxDocker,
        storage: Storage,
        artifacts: ArtifactStore,
        egress: EgressClient | None,
        *,
        images: dict[str, str],
        data_volume: str,
        proxy_container: str | None,
        idle_seconds: float = IDLE_SECONDS,
        clock: Callable[[], float] = time.monotonic,
        capacity: int = 4,
        exit_poll_s: float = EXIT_POLL_S,
        max_per_project: int = 2,
        memory_budget_bytes: int = 16 * GIB,
        cpu_budget_nanos: int = 8 * 10**9,
    ) -> None:
        self.docker = docker
        self.storage = storage
        self.artifacts = artifacts
        self.egress = egress
        self.images = images
        self.data_volume = data_volume
        self.proxy_container = proxy_container
        self.idle_seconds = idle_seconds
        self.clock = clock
        self._locks: dict[str, asyncio.Lock] = {}
        self._install_locks: dict[str, asyncio.Lock] = {}
        self._last_used: dict[str, float] = {}
        self.exit_poll_s = exit_poll_s
        self._slots = asyncio.Semaphore(capacity)
        self.capacity = capacity
        self.max_per_project = max_per_project
        self.memory_budget_bytes = memory_budget_bytes
        self.cpu_budget_nanos = cpu_budget_nanos
        self._admission = asyncio.Lock()
        self._busy: dict[str, int] = {}  # container → execs in flight (never evicted while > 0)
        self._limits: dict[str, tuple[int, int]] = {}  # container → (memory bytes, NanoCpus), from inspect
        self._pumps = ThreadPoolExecutor(max_workers=2 * capacity, thread_name_prefix="exec-pump")
        self._run_workspaces: dict[str, set[str]] = {}  # run → workspaces it has started execs on (I2)
        self._torn_down: set[str] = set()  # workspaces removed: no container is created there again
        self._installing: set[str] = set()  # workspaces with an install under way in this process
        self._installing_projects: dict[str, int] = {}  # project → installs under way (GC leaves their caches)

    def _lock(self, wid: str) -> asyncio.Lock:
        """Serialises container create/remove/pause and exec starts of one workspace (not the commands' run time)."""
        return self._locks.setdefault(wid, asyncio.Lock())

    async def _call(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        try:
            return await asyncio.to_thread(fn, *args, **kwargs)
        except (DockerException, requests.exceptions.RequestException) as exc:
            # Docker down or the proxy stopped (doc 11 §10): a 502 problem, not an unhandled 500.
            raise Upstream(f"the Docker API is unavailable: {type(exc).__name__}") from exc

    # --- public API -------------------------------------------------------------------------------------------------

    def image_for(self, profile: ExecutionProfile) -> str:
        """The pinned image reference a profile runs in (recorded in evidence)."""
        image = self.images.get(str(profile.sandbox_image))
        if not image:
            raise Upstream(f"no sandbox image configured for {profile.sandbox_image!r}")
        return image

    async def run(
        self,
        workspace_id: str,
        run_id: str,
        decision: Decision,
        *,
        phase: str,
        cwd: str | None,
        profile: ExecutionProfile,
        project_id: str,
        active: Callable[[], bool] = _always,
    ) -> ExecResult:
        """`active` is re-checked under the workspace lock, right before a container is created or a command
        started: a run revoked after its request was authorised starts nothing (remove_run takes the same lock)."""
        wid = checked_id(workspace_id, "workspaceId")
        rid = checked_id(run_id, "runId")
        pid = checked_id(project_id, "projectId")
        image = self.images.get(str(profile.sandbox_image))
        if not image:
            raise Upstream(f"no sandbox image configured for {profile.sandbox_image!r}")
        workdir = f"{WORKSPACE_TARGET}/{cwd}" if cwd else WORKSPACE_TARGET
        if decision.shell_text is not None:
            log.info("shell exec run=%s workspace=%s text=%r", rid, wid, decision.shell_text)
        self._run_workspaces.setdefault(rid, set()).add(wid)
        async with self._slots:
            if phase in ("install", "lock"):  # IN-126: lock reaches registries exactly as install does
                return await self._install(wid, rid, pid, image, profile, decision, workdir, active)
            return await self._run(wid, rid, pid, image, profile, decision, workdir, active)

    async def _run(
        self,
        wid: str,
        rid: str,
        pid: str,
        image: str,
        profile: ExecutionProfile,
        decision: Decision,
        workdir: str,
        active: Callable[[], bool],
    ) -> ExecResult:
        spec = build_spec(
            image_ref=image,
            workspace_id=wid,
            run_id=rid,
            project_id=pid,
            profile=profile,
            data_volume=self.data_volume,
            command=["sleep", "infinity"],
        )
        async with self._lock(wid):
            self._may_start(wid, active)
            cid = await self._run_container(wid, rid, pid, spec)
            try:
                started = await self._start_exec(cid, decision.argv, workdir)
            except BaseException:
                self._release(cid)
                raise
        try:
            return await self._finish_exec(cid, started, decision.timeout_s)
        finally:
            self._release(cid)
            if cid in self._last_used:  # not when the container was removed (timeout, dead command)
                self._last_used[cid] = self.clock()

    def _may_start(self, wid: str, active: Callable[[], bool]) -> None:
        """Under the workspace lock: nothing starts on a torn-down workspace or for a revoked run."""
        if wid in self._torn_down:
            raise NotFound("the workspace was torn down")
        if not active():
            raise RunNotActive("The run of this token is no longer active")

    @contextlib.asynccontextmanager
    async def paused(self, workspace_id: str) -> AsyncIterator[None]:
        """Freezes the workspace's sandboxes while the executor writes the worktree (git apply), so sandbox code
        cannot race the host-side write with symlink swaps."""
        wid = checked_id(workspace_id, "workspaceId")
        async with self._lock(wid):
            running = [c["Id"] for c in await self._managed({"aether.workspace": wid}) if c["State"] == "running"]
            frozen: list[str] = []
            try:
                for cid in running:
                    try:
                        await self._call(self.docker.pause, cid)
                    except Exception:
                        if await self._call(self.docker.state, cid) in (None, "exited", "dead"):
                            continue  # removed meanwhile (a timeout kill): nothing left to freeze
                        raise
                    frozen.append(cid)
                yield
            finally:
                for cid in frozen:
                    with contextlib.suppress(Exception):
                        await self._call(self.docker.unpause, cid)

    async def remove_run(self, run_id: str) -> None:
        """A revoked or finished run: its containers go (doc 11 §3 IN_USE → READY). Each workspace is cleaned under
        its lock, so a container an exec of the run is creating right now is seen and removed too."""
        wids = set(self._run_workspaces.pop(run_id, set()))
        wids.update(c["Labels"]["aether.workspace"] for c in await self._managed({"aether.run": run_id}))
        for wid in sorted(wids):
            async with self._lock(wid):
                for c in await self._managed({"aether.run": run_id, "aether.workspace": wid}):
                    await self._remove(c["Id"])

    async def reset_workspace(self, workspace_id: str) -> None:
        """Before a fresh suite (review I2): every container of the workspace goes, so no process an earlier exec left
        running (they all share the worktree) can rebuild the ignored files after the clean. The workspace stays
        usable; the suite's commands get a new container."""
        wid = checked_id(workspace_id, "workspaceId")
        async with self._lock(wid):
            for c in await self._managed({"aether.workspace": wid}):
                await self._remove(c["Id"])

    async def remove_workspace(self, workspace_id: str) -> None:
        """Teardown: every container and network of the workspace."""
        wid = checked_id(workspace_id, "workspaceId")
        async with self._lock(wid):
            self._torn_down.add(wid)
            for c in await self._managed({"aether.workspace": wid}):
                await self._remove(c["Id"])
            await self._remove_networks(wid)

    async def sweep_all(self) -> int:
        """Executor startup (doc 11 §9): no exec of this process exists yet, so every managed container and install
        network is an orphan of the previous process. Returns the number of containers removed."""
        removed = 0
        for c in await self._managed():
            async with self._lock(c["Labels"].get("aether.workspace", "")):
                await self._remove(c["Id"])
                removed += 1
        for n in await self._call(self.docker.list_networks, {"aether.managed": "true"}):
            wid = str(n["Labels"].get("aether.workspace", ""))
            async with self._lock(wid):
                if self.proxy_container:
                    await self._call(self.docker.disconnect_network, n["Name"], self.proxy_container)
                await self._call(self.docker.remove_network, n["Name"])
        return removed

    async def remove_orphans(self, live_workspaces: set[str]) -> int:
        """Periodic reconciliation: removes the containers (and install networks) of workspaces the control plane does
        not list as live (unknown, DELETED or TEARING_DOWN). Returns the number of containers removed."""
        removed = 0
        for c in await self._managed():
            wid = c["Labels"].get("aether.workspace", "")
            if wid in live_workspaces:
                continue
            async with self._lock(wid):
                await self._remove(c["Id"])
                removed += 1
                await self._remove_networks(wid)
        return removed

    async def reap_idle(self) -> None:
        """Removes run containers unused for idle_seconds (also ones found after an executor restart), containers that
        stopped (a Docker daemon restart stops them all: doc 11 §10) and install containers and networks that no
        install of this process owns (left by a crash: open-ended egress otherwise)."""
        now = self.clock()
        for c in await self._managed():
            if c["State"] in ("exited", "dead"):
                async with self._lock(c["Labels"].get("aether.workspace", "")), self._admission:
                    if not self._busy.get(c["Id"]):
                        log.info("removing stopped sandbox %s (%s)", c["Id"], c["State"])
                        await self._remove(c["Id"])
        for c in await self._managed({"aether.kind": "run"}):
            if c["State"] in ("exited", "dead"):
                continue
            last = self._last_used.setdefault(c["Id"], now)
            if now - last > self.idle_seconds:
                async with self._lock(c["Labels"]["aether.workspace"]), self._admission:
                    idle = now - self._last_used.get(c["Id"], now) > self.idle_seconds  # no exec started meanwhile
                    if idle and not self._busy.get(c["Id"]):  # and none still running (a long command)
                        await self._remove(c["Id"])
        await self.sweep_installs()

    async def sweep_installs(self) -> None:
        orphans = {c["Labels"].get("aether.workspace", "") for c in await self._managed({"aether.kind": "install"})}
        for n in await self._call(self.docker.list_networks, {"aether.managed": "true"}):
            if str(n["Name"]).startswith(NETWORK_PREFIX):
                orphans.add(str(n["Labels"].get("aether.workspace", "")))
        for wid in sorted(orphans - self._installing):
            if not wid:
                continue
            async with self._lock(wid):
                if wid in self._installing:
                    continue
                log.warning("removing install leftovers of workspace %s (no install of this process owns them)", wid)
                for c in await self._managed({"aether.workspace": wid, "aether.kind": "install"}):
                    await self._remove(c["Id"])
                await self._remove_networks(wid)

    def installing_projects(self) -> set[str]:
        return {p for p, n in self._installing_projects.items() if n > 0}

    async def running_count(self) -> int:
        return sum(1 for c in await self._managed() if c["State"] == "running")

    # --- internals --------------------------------------------------------------------------------------------------

    async def _managed(self, labels: dict[str, str] | None = None) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = await self._call(self.docker.list_managed, labels)
        return result

    async def _remove(self, cid: str) -> None:
        await self._call(self.docker.remove, cid)
        self._last_used.pop(cid, None)
        self._limits.pop(cid, None)

    def _release(self, cid: str) -> None:
        left = self._busy.get(cid, 0) - 1
        if left > 0:
            self._busy[cid] = left
        else:
            self._busy.pop(cid, None)

    async def _run_container(self, wid: str, rid: str, pid: str, spec: dict[str, Any]) -> str:
        """The run's container on the workspace, marked busy (the caller releases it). Caller holds the lock."""
        keep: str | None = None
        stale: list[str] = []
        async with self._admission:
            for c in await self._managed({"aether.workspace": wid, "aether.kind": "run"}):
                if keep is None and c["Labels"].get("aether.run") == rid and c["State"] == "running":
                    keep = c["Id"]
                else:
                    stale.append(c["Id"])
            if keep is not None:
                self._busy[keep] = self._busy.get(keep, 0) + 1
        for cid in stale:
            await self._remove(cid)
        if keep is None:
            keep = await self._create_admitted(pid, spec)
        self._last_used[keep] = self.clock()
        return keep

    async def _create_admitted(self, pid: str, spec: dict[str, Any]) -> str:
        """Admission, then create and start, atomically against other admissions; the container is returned busy."""
        async with self._admission:
            await self._admit(pid, spec)
            cid = str(await self._call(self.docker.create, spec))
            self._busy[cid] = 1
            self._limits[cid] = (int(spec["mem_limit"]), int(spec["nano_cpus"]))
        try:
            await self._call(self.docker.start, cid)
        except BaseException:
            self._release(cid)
            raise
        return cid

    async def _admit(self, pid: str, spec: dict[str, Any]) -> None:
        """doc 11 §9 under the admission lock: room for `spec`, evicting idle run containers LRU, or SandboxBusy."""
        need_mem, need_cpu = int(spec["mem_limit"]), int(spec["nano_cpus"])
        while True:
            live = [c for c in await self._managed() if c["State"] in LIVE_STATES]
            limit = await self._exceeded(live, pid, need_mem, need_cpu)
            if limit is None:
                return
            idle = [c for c in live if c["Labels"].get("aether.kind") == "run" and not self._busy.get(c["Id"])]
            if limit == "per-project":
                idle = [c for c in idle if c["Labels"].get("aether.project") == pid]
            if not idle:
                raise SandboxBusy(f"sandbox capacity reached ({limit} limit); retry later")
            victim = min(idle, key=lambda c: self._last_used.get(c["Id"], 0.0))
            log.info("evicting idle sandbox %s to admit a container of project %s", victim["Id"], pid)
            await self._remove(victim["Id"])

    async def _exceeded(self, live: list[dict[str, Any]], pid: str, need_mem: int, need_cpu: int) -> str | None:
        if len(live) + 1 > self.capacity:
            return "global"
        if sum(1 for c in live if c["Labels"].get("aether.project") == pid) + 1 > self.max_per_project:
            return "per-project"
        mem, cpu = need_mem, need_cpu
        for c in live:
            if c["Id"] not in self._limits:
                self._limits[c["Id"]] = await self._call(self.docker.limits, c["Id"])
            m, n = self._limits[c["Id"]]
            mem, cpu = mem + m, cpu + n
        if mem > self.memory_budget_bytes:
            return "memory"
        if cpu > self.cpu_budget_nanos:
            return "CPU"
        return None

    async def _start_exec(self, cid: str, argv: list[str], workdir: str) -> tuple[str, Any, float]:
        exec_id, stream = await self._call(self.docker.exec_stream, cid, argv, workdir=workdir)
        return exec_id, stream, time.monotonic()

    async def _finish_exec(
        self, cid: str, started: tuple[str, Any, float], timeout_s: int, command_run_id: str | None = None
    ) -> ExecResult:
        exec_id, stream, t0 = started
        out, err = Capture(spool_dir=self.storage.tmp), Capture(spool_dir=self.storage.tmp)
        try:

            def pump() -> None:
                with contextlib.suppress(Exception):  # the stream breaks when the container is removed
                    for o, e in stream:
                        if o:
                            out.feed(o)
                        if e:
                            err.feed(e)

            pumping = asyncio.get_running_loop().run_in_executor(self._pumps, pump)
            timed_out = False
            try:
                await asyncio.wait_for(asyncio.shield(pumping), timeout_s)
            except TimeoutError:
                timed_out = True
                await self._remove(cid)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(asyncio.shield(pumping), KILL_GRACE_S)
            duration_ms = int((time.monotonic() - t0) * 1000)
            code: int | None = None
            if not timed_out:
                code = await self._exit_code(exec_id)
                if code is None:
                    # The output stream ended without the process exiting (it closed its stdio) or the container
                    # died: either way the container goes, so nothing keeps running past this call.
                    with contextlib.suppress(Exception):
                        await self._remove(cid)
                    raise Upstream(
                        "the command ended its output without exiting, or its sandbox died; the sandbox "
                        "was removed and is recreated on the next exec"
                    )
            stdout_sha = await self._call(self.artifacts.put, out.artifact_bytes())
            stderr_sha = await self._call(self.artifacts.put, err.artifact_bytes())
            body: dict[str, Any] = {
                "exitCode": TIMEOUT_EXIT if timed_out else code,
                "stdout": _text(out),
                "stderr": _text(err),
                "truncated": out.truncated or err.truncated,
                "timedOut": timed_out,
                "durationMs": duration_ms,
                "commandRunId": command_run_id or str(uuid.uuid4()),
                "artifacts": {"stdout": stdout_sha, "stderr": stderr_sha},
            }
            return ExecResult.model_validate(body)
        finally:
            out.close()
            err.close()

    async def _exit_code(self, exec_id: str) -> int | None:
        """The exec's exit code; it may lag the end of the stream briefly."""
        deadline = time.monotonic() + self.exit_poll_s
        while True:
            code: int | None = None
            with contextlib.suppress(Exception):
                code = await self._call(self.docker.exec_exit_code, exec_id)
            if code is not None or time.monotonic() >= deadline:
                return code
            await asyncio.sleep(min(0.1, self.exit_poll_s))

    async def _install(
        self,
        wid: str,
        rid: str,
        pid: str,
        image: str,
        profile: ExecutionProfile,
        decision: Decision,
        workdir: str,
        active: Callable[[], bool],
    ) -> ExecResult:
        egress, proxy = self.egress, self.proxy_container
        if egress is None or not proxy:
            raise Upstream("the egress proxy is not configured: the install and lock phases are unavailable")
        self._installing_projects[pid] = self._installing_projects.get(pid, 0) + 1
        try:
            return await self._install_in(wid, rid, pid, image, profile, decision, workdir, active, egress, proxy)
        finally:
            left = self._installing_projects.get(pid, 1) - 1
            if left > 0:
                self._installing_projects[pid] = left
            else:
                self._installing_projects.pop(pid, None)

    async def _install_in(
        self,
        wid: str,
        rid: str,
        pid: str,
        image: str,
        profile: ExecutionProfile,
        decision: Decision,
        workdir: str,
        active: Callable[[], bool],
        egress: EgressClient,
        proxy: str,
    ) -> ExecResult:
        for kind in CACHE_TARGETS:
            cache = self.storage.caches / pid / kind
            cache.mkdir(parents=True, exist_ok=True)
            cache_marker(cache).touch()  # the cache's last use, for LRU eviction (doc 11 §9)
        net = build_network_spec(wid)
        sid = str(uuid.uuid4())
        allow = sorted({*DEFAULT_ALLOW, *(str(getattr(h, "root", h)) for h in profile.egress_allowlist or [])})
        async with self._install_locks.setdefault(wid, asyncio.Lock()):
            async with self._lock(wid):
                self._may_start(wid, active)
                self._installing.add(wid)  # from here the reaper leaves this workspace's install resources alone
                for c in await self._managed({"aether.workspace": wid, "aether.kind": "install"}):
                    await self._remove(c["Id"])
                await self._remove_networks(wid)
            cid: str | None = None
            session = False
            egress_log: dict[str, Any] = {"connections": [], "dropped": 0}
            try:
                async with self._lock(wid):
                    self._may_start(wid, active)
                    await self._call(self.docker.create_network, net)
                    subnet = await self._call(self.docker.network_subnet, net["name"])
                    await self._call(self.docker.connect_network, net["name"], proxy, [PROXY_ALIAS])
                    await egress.open(sid, subnet, allow)
                    session = True
                    spec = build_spec(
                        image_ref=image,
                        workspace_id=wid,
                        run_id=rid,
                        project_id=pid,
                        profile=profile,
                        data_volume=self.data_volume,
                        install=True,
                        command=["sleep", "infinity"],
                    )
                    cid = await self._create_admitted(pid, spec)
                    started = await self._start_exec(cid, decision.argv, workdir)
                # The proxy session is named after the command, so its log is traceable to it.
                result = await self._finish_exec(cid, started, decision.timeout_s, command_run_id=sid)
            finally:
                try:
                    if session:
                        with contextlib.suppress(Exception):
                            egress_log = await egress.close(sid)
                    async with self._lock(wid):
                        if cid is not None:
                            self._release(cid)
                            await self._remove(cid)
                        await self._remove_networks(wid)
                finally:
                    self._installing.discard(wid)
        return await self._with_egress(result, egress_log)

    async def _with_egress(self, result: ExecResult, egress_log: dict[str, Any]) -> ExecResult:
        """Adds the install's egress log (an artifact) and its allowed/denied hosts to the result."""
        sha = await self._call(self.artifacts.put, json.dumps(egress_log, indent=1).encode("utf-8"))
        conns = egress_log.get("connections") or []
        body = result.model_dump(mode="json", by_alias=True, exclude_none=True)
        body["artifacts"]["egress"] = sha
        body["egress"] = {
            "allowed": sorted({str(c["host"]) for c in conns if c.get("allowed")}),
            "denied": sorted({str(c["host"]) for c in conns if not c.get("allowed")}),
        }
        return ExecResult.model_validate(body)

    async def _remove_networks(self, wid: str) -> None:
        """Removes the workspace's install networks (detaching the egress proxy first). Caller holds the lock."""
        for n in await self._call(self.docker.list_networks, {"aether.workspace": wid}):
            if self.proxy_container:
                await self._call(self.docker.disconnect_network, n["Name"], self.proxy_container)
            await self._call(self.docker.remove_network, n["Name"])
