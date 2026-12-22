"""Sandbox lifecycle and command execution (doc 11 §3, §6, §7, §10).

- Run container: one per workspace and run, started on the first exec (`sleep infinity`, network none). Commands
  run in it through `docker exec`. Another run's container on the workspace is replaced; a dead one is recreated.
- Install container: one per install, on the workspace's internal network. The egress proxy is attached to that
  network for the install only, with a session that allows the profile's registries. Everything is removed after.
- Limits: a command past its timeout gets its container removed (the only reliable way to end a `docker exec`).
  Output is capped in the result and stored in full (redacted) as artifacts.

Docker calls are blocking (docker SDK); they run in threads.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
import uuid
from collections.abc import AsyncIterator, Callable
from typing import Any

from aether_contracts import ExecResult, ExecutionProfile

from .artifacts import ArtifactStore, Capture
from .command_policy import Decision
from .docker_client import SandboxDocker
from .egress import EgressClient
from .errors import Upstream
from .redact import redact
from .sandbox_spec import CACHE_TARGETS, WORKSPACE_TARGET, build_network_spec, build_spec
from .storage import Storage, checked_id

log = logging.getLogger("aether_executor.sandbox")

DEFAULT_ALLOW = ("registry.npmjs.org", "pypi.org", "files.pythonhosted.org")
PROXY_ALIAS = "egress-proxy"
TIMEOUT_EXIT = 124
KILL_GRACE_S = 15.0
IDLE_SECONDS = 900.0


def _text(capture: Capture) -> str:
    return redact(capture.text().encode("utf-8")).decode("utf-8", "replace")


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

    def _lock(self, wid: str) -> asyncio.Lock:
        """Serialises container create/remove/pause and exec starts of one workspace (not the commands' run time)."""
        return self._locks.setdefault(wid, asyncio.Lock())

    async def _call(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        return await asyncio.to_thread(fn, *args, **kwargs)

    # --- public API -------------------------------------------------------------------------------------------------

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
    ) -> ExecResult:
        wid = checked_id(workspace_id, "workspaceId")
        rid = checked_id(run_id, "runId")
        pid = checked_id(project_id, "projectId")
        image = self.images.get(str(profile.sandbox_image))
        if not image:
            raise Upstream(f"no sandbox image configured for {profile.sandbox_image!r}")
        workdir = f"{WORKSPACE_TARGET}/{cwd}" if cwd else WORKSPACE_TARGET
        if decision.shell_text is not None:
            log.info("shell exec run=%s workspace=%s text=%r", rid, wid, decision.shell_text)
        if phase == "install":
            return await self._install(wid, rid, pid, image, profile, decision, workdir)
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
            cid = await self._run_container(wid, rid, spec)
            started = await self._start_exec(cid, decision.argv, workdir)
        try:
            return await self._finish_exec(cid, started, decision.timeout_s)
        finally:
            self._last_used[cid] = self.clock()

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
                    await self._call(self.docker.pause, cid)
                    frozen.append(cid)
                yield
            finally:
                for cid in frozen:
                    with contextlib.suppress(Exception):
                        await self._call(self.docker.unpause, cid)

    async def remove_run(self, run_id: str) -> None:
        """A revoked or finished run: its containers go (doc 11 §3 IN_USE → READY)."""
        for c in await self._managed({"aether.run": run_id}):
            async with self._lock(c["Labels"]["aether.workspace"]):
                await self._remove(c["Id"])

    async def remove_workspace(self, workspace_id: str) -> None:
        """Teardown: every container and network of the workspace."""
        wid = checked_id(workspace_id, "workspaceId")
        async with self._lock(wid):
            for c in await self._managed({"aether.workspace": wid}):
                await self._remove(c["Id"])
            await self._remove_networks(wid)

    async def reap_idle(self) -> None:
        """Removes run containers unused for idle_seconds (also ones found after an executor restart)."""
        now = self.clock()
        for c in await self._managed({"aether.kind": "run"}):
            last = self._last_used.setdefault(c["Id"], now)
            if now - last > self.idle_seconds:
                async with self._lock(c["Labels"]["aether.workspace"]):
                    await self._remove(c["Id"])

    async def running_count(self) -> int:
        return sum(1 for c in await self._managed() if c["State"] == "running")

    # --- internals --------------------------------------------------------------------------------------------------

    async def _managed(self, labels: dict[str, str] | None = None) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = await self._call(self.docker.list_managed, labels)
        return result

    async def _remove(self, cid: str) -> None:
        await self._call(self.docker.remove, cid)
        self._last_used.pop(cid, None)

    async def _run_container(self, wid: str, rid: str, spec: dict[str, Any]) -> str:
        keep: str | None = None
        for c in await self._managed({"aether.workspace": wid, "aether.kind": "run"}):
            if keep is None and c["Labels"].get("aether.run") == rid and c["State"] == "running":
                keep = c["Id"]
            else:
                await self._remove(c["Id"])
        if keep is None:
            keep = str(await self._call(self.docker.create, spec))
            await self._call(self.docker.start, keep)
        self._last_used[keep] = self.clock()
        return keep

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

            pumping = asyncio.ensure_future(asyncio.to_thread(pump))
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
                with contextlib.suppress(Exception):
                    code = await self._call(self.docker.exec_exit_code, exec_id)
                if code is None:
                    raise Upstream("the sandbox container ended during the command; it is recreated on the next exec")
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

    async def _install(
        self,
        wid: str,
        rid: str,
        pid: str,
        image: str,
        profile: ExecutionProfile,
        decision: Decision,
        workdir: str,
    ) -> ExecResult:
        if self.egress is None or not self.proxy_container:
            raise Upstream("the egress proxy is not configured: the install phase is unavailable")
        for kind in CACHE_TARGETS:
            (self.storage.caches / pid / kind).mkdir(parents=True, exist_ok=True)
        net = build_network_spec(wid)
        sid = str(uuid.uuid4())
        allow = sorted({*DEFAULT_ALLOW, *(str(getattr(h, "root", h)) for h in profile.egress_allowlist or [])})
        lock = self._install_locks.setdefault(wid, asyncio.Lock())
        async with lock:
            async with self._lock(wid):
                for c in await self._managed({"aether.workspace": wid, "aether.kind": "install"}):
                    await self._remove(c["Id"])
                await self._remove_networks(wid)
            cid: str | None = None
            session = False
            egress_log: dict[str, Any] = {"connections": [], "dropped": 0}
            try:
                async with self._lock(wid):
                    await self._call(self.docker.create_network, net)
                    subnet = await self._call(self.docker.network_subnet, net["name"])
                    await self._call(self.docker.connect_network, net["name"], self.proxy_container, [PROXY_ALIAS])
                    await self.egress.open(sid, subnet, allow)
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
                    cid = str(await self._call(self.docker.create, spec))
                    await self._call(self.docker.start, cid)
                    started = await self._start_exec(cid, decision.argv, workdir)
                # The proxy session is named after the command, so its log is traceable to it.
                result = await self._finish_exec(cid, started, decision.timeout_s, command_run_id=sid)
            finally:
                if session:
                    with contextlib.suppress(Exception):
                        egress_log = await self.egress.close(sid)
                async with self._lock(wid):
                    if cid is not None:
                        await self._remove(cid)
                    await self._remove_networks(wid)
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
