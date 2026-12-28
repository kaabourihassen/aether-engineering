"""Per-task workspaces: a worktree of the repository's mirror on a task branch (doc 11 §2, D-06, IN-44, IN-47)."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import stat
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlparse
from urllib.request import url2pathname

from aether_contracts import ExecutionProfile, WorkspaceProvisionRequest, WorkspaceProvisionResult

from .errors import InvalidInput, NotFound, ProblemError, Upstream
from .git import Git
from .storage import Storage, checked_id

if TYPE_CHECKING:
    from .disk import DiskGuard

SHA = re.compile(r"^[0-9a-f]{40}$")
# Written in the worktree's admin dir (never in the worktree, which sandbox code can write) once the checkout is done:
# a worktree without it is the leftover of an interrupted provision.
READY_MARKER = "aether-ready"
# Beside it, also out of the sandbox's reach: the execution profile and project the workspace was provisioned with.
PROFILE_FILE = "aether-profile.json"
PROJECT_FILE = "aether-project"
TASK_FILE = "aether-task"  # the task key, for the Aether-Task commit trailer (M3c)
SHA = re.compile(r"^[0-9a-f]{40}$")
REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$")


log = logging.getLogger("aether_executor.workspaces")


def _make_writable_and_retry(func: Any, path: str, _exc: object) -> None:
    os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
    func(path)


def remove_tree(path: Path) -> None:
    if path.exists():
        shutil.rmtree(path, onexc=_make_writable_and_retry)


class Workspaces:
    def __init__(
        self, storage: Storage, git: Git, disk: DiskGuard | None = None, *, allow_http_loopback: bool = False
    ) -> None:
        self.storage = storage
        self.allow_http_loopback = allow_http_loopback  # tests only: a local smart-HTTP remote
        self.git = git
        self.disk = disk
        self.on_watermark: Callable[[], None] | None = None  # e.g. schedule a GC pass
        self._locks: dict[str, asyncio.Lock] = {}

    def _workspace_lock(self, wid: str) -> asyncio.Lock:
        """Serialises a workspace's provision and teardown (a teardown during a slow fetch waits for it)."""
        return self._locks.setdefault(wid, asyncio.Lock())

    def source(self, clone_url: str) -> tuple[str, bool]:
        """IN-44: https:// without credentials, or a bare repository directly under <data_root>/sources.

        Returns what git fetches from and whether it is a local (file) source.
        """
        parsed = urlparse(clone_url)
        if parsed.scheme == "https":
            if not parsed.hostname or "@" in parsed.netloc:
                raise InvalidInput("cloneUrl must be https:// without credentials")
            return clone_url, False
        if self.allow_http_loopback and parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost"):
            return clone_url, False
        if parsed.scheme == "file" and parsed.netloc in ("", "localhost") and ".." not in parsed.path.split("/"):
            path = Path(url2pathname(parsed.path)).resolve()
            sources = self.storage.sources.resolve()
            if path.parent == sources and path.name.endswith(".git") and path.is_dir():
                return str(path), True
            raise InvalidInput("cloneUrl must name a bare repository in the sources directory")
        raise InvalidInput("cloneUrl must be https:// or file:// under the sources directory")

    async def provision(self, req: WorkspaceProvisionRequest) -> WorkspaceProvisionResult:
        """Idempotent by workspace id: a replay after any partial failure converges on the same worktree and branch."""
        wid = checked_id(str(req.workspace_id), "workspaceId")
        rid = checked_id(str(req.repository_id), "repositoryId")
        if not REF.match(req.base_ref) or ".." in req.base_ref:
            raise InvalidInput(f"base ref {req.base_ref!r} is not a valid ref")
        source, local = self.source(req.clone_url)
        if self.disk is not None:
            try:
                self.disk.check()  # doc 11 §9: above the watermark, new provisioning stops
            except Exception:
                if self.on_watermark is not None:
                    self.on_watermark()
                raise
        path = self.storage.workspace(wid)
        async with self._workspace_lock(wid), self.git.lock(rid):
            mirror = await self.git.mirror_fetch(rid, source, allow_file=local, token=req.token)
            gd = f"--git-dir={mirror}"
            base = await self._resolve_base(gd, req.base_ref)
            await self.git.run([gd, "worktree", "prune"])
            admin = mirror / "worktrees" / wid
            if path.is_dir() and (admin / READY_MARKER).is_file() and self._branch_of(admin) == req.branch:
                return self._result(wid, req.branch, await self._fork_point(gd, req.branch, base), path)
            # Leftovers of an interrupted attempt: start the worktree again (the branch, if any, is kept).
            if admin.is_dir():
                await self.git.run([gd, "worktree", "remove", "--force", str(path)], check=False)
                await asyncio.to_thread(remove_tree, admin)
            await asyncio.to_thread(remove_tree, path)
            await self.git.run([gd, "worktree", "prune"])
            exists = await self.git.run(
                [gd, "rev-parse", "--verify", "--quiet", f"refs/heads/{req.branch}"], check=False
            )
            if exists.returncode == 0:
                await self.git.run([gd, "worktree", "add", "--no-checkout", str(path), req.branch])
                base_sha = await self._fork_point(gd, req.branch, base)
            else:
                remote_ref = f"refs/remotes/origin/{req.branch}"
                verify = [gd, "rev-parse", "--verify", "--quiet", f"{remote_ref}^{{commit}}"]
                pushed = await self.git.run(verify, check=False)
                # IN-77: a task branch pushed by an earlier workspace of the task is continued from the remote.
                start = remote_ref if pushed.returncode == 0 else base
                await self.git.run([gd, "worktree", "add", "--no-checkout", "-b", req.branch, str(path), start])
                base_sha = await self._fork_point(gd, req.branch, base) if pushed.returncode == 0 else base
            await self.git.run([*self.git.worktree(rid, wid), "reset", "--quiet", "--hard"])
            (path / ".git").chmod(stat.S_IREAD)
            profile = req.execution_profile.model_dump(mode="json", by_alias=True, exclude_none=True)
            (admin / PROFILE_FILE).write_text(json.dumps(profile), encoding="utf-8")
            (admin / PROJECT_FILE).write_text(str(req.project_id) + "\n", encoding="utf-8")
            if req.task_key:
                (admin / TASK_FILE).write_text(str(req.task_key) + "\n", encoding="utf-8")
            (admin / READY_MARKER).write_text(base_sha + "\n", encoding="utf-8")
        return self._result(wid, req.branch, base_sha, path)

    async def teardown(self, workspace_id: str) -> None:
        wid = checked_id(workspace_id, "workspaceId")
        async with self._workspace_lock(wid):
            await self._teardown(wid)
        # The lock is kept (a few bytes per workspace until restart): dropping it while a provision waits on it
        # would let a later teardown run beside that provision.

    async def _teardown(self, wid: str) -> None:
        path = self.storage.workspace(wid)
        admins = [p for p in self.storage.mirrors.glob(f"*.git/worktrees/{wid}") if p.is_dir()]
        if not admins and not path.exists():
            raise NotFound(f"workspace {wid} does not exist")
        if (path / ".git").exists():
            (path / ".git").chmod(stat.S_IREAD | stat.S_IWRITE)
        for admin in admins:
            mirror = admin.parent.parent
            async with self.git.lock(mirror.name.removesuffix(".git")):
                await self.git.run([f"--git-dir={mirror}", "worktree", "remove", "--force", str(path)], check=False)
                await asyncio.to_thread(remove_tree, admin)
                await self.git.run([f"--git-dir={mirror}", "worktree", "prune"])
        await asyncio.to_thread(remove_tree, path)

    def _ready_admin(self, workspace_id: str) -> Path:
        wid = checked_id(workspace_id, "workspaceId")
        admin = self.git.admin_dir(wid)
        if admin is None or not (admin / READY_MARKER).is_file():
            raise NotFound(f"workspace {wid} is not ready")
        return admin

    async def replace_profile(self, workspace_id: str, profile: ExecutionProfile) -> None:
        """IN-136: the repository's profile changed; the workspace runs with the new one from its next call. The file
        is replaced atomically, so a call reading it sees the old profile or the new one, never a mix."""
        wid = checked_id(workspace_id, "workspaceId")
        async with self._workspace_lock(wid):
            admin = self._ready_admin(wid)
            data = json.dumps(profile.model_dump(mode="json", by_alias=True, exclude_none=True))
            tmp = admin / f"{PROFILE_FILE}.tmp"
            tmp.write_text(data, encoding="utf-8")
            os.replace(tmp, admin / PROFILE_FILE)

    def profile(self, workspace_id: str) -> ExecutionProfile:
        """The execution profile snapshotted at provisioning (IN-49)."""
        admin = self._ready_admin(workspace_id)
        return ExecutionProfile.model_validate_json((admin / PROFILE_FILE).read_text(encoding="utf-8"))

    def task_key_of(self, workspace_id: str) -> str | None:
        """The task key snapshotted at provisioning; None for a workspace provisioned without one."""
        path = self._ready_admin(workspace_id) / TASK_FILE
        return path.read_text(encoding="utf-8").strip() if path.is_file() else None

    def base_of(self, workspace_id: str) -> str:
        """The commit the workspace's branch forked from (recorded in the ready marker at provisioning)."""
        base = (self._ready_admin(workspace_id) / READY_MARKER).read_text(encoding="utf-8").strip()
        if not SHA.match(base):
            raise NotFound(f"workspace {workspace_id} has no recorded base")
        return base

    def project_of(self, workspace_id: str) -> str:
        admin = self._ready_admin(workspace_id)
        return checked_id((admin / PROJECT_FILE).read_text(encoding="utf-8").strip(), "projectId")

    async def inventory(self) -> list[dict[str, str | None]]:
        """The worktrees on disk (doc 09 reconciliation listing): id, branch, head commit."""
        items: list[dict[str, str | None]] = []
        for path in sorted(p for p in self.storage.workspaces.iterdir() if p.is_dir()):
            admin = self.git.admin_dir(path.name)
            if admin is None:
                items.append({"workspaceId": path.name, "branch": None, "headSha": None})
                continue
            head = await self.git.run([f"--git-dir={admin}", "rev-parse", "--verify", "--quiet", "HEAD"], check=False)
            items.append(
                {
                    "workspaceId": path.name,
                    "branch": self._branch_of(admin),
                    "headSha": head.stdout.strip() if head.returncode == 0 else None,
                }
            )
        return items

    async def _resolve_base(self, gd: str, base_ref: str) -> str:
        candidates = [f"refs/remotes/origin/{base_ref}", f"refs/tags/{base_ref}"]
        if SHA.match(base_ref):
            candidates.append(base_ref)
        for ref in candidates:
            out = await self.git.run(
                [gd, "rev-parse", "--verify", "--quiet", "--end-of-options", f"{ref}^{{commit}}"], check=False
            )
            if out.returncode == 0:
                return out.stdout.strip()
        raise InvalidInput(f"base ref {base_ref!r} not found")

    async def _fork_point(self, gd: str, branch: str, base: str) -> str:
        out = await self.git.run([gd, "merge-base", f"refs/heads/{branch}", base], check=False)
        return out.stdout.strip() if out.returncode == 0 else base

    @staticmethod
    def branch_of(admin: Path) -> str | None:
        return Workspaces._branch_of(admin)

    @staticmethod
    def _branch_of(admin: Path) -> str | None:
        head = (admin / "HEAD").read_text(encoding="utf-8").strip() if (admin / "HEAD").exists() else ""
        return head.removeprefix("ref: refs/heads/") if head.startswith("ref: refs/heads/") else None

    def _result(self, wid: str, branch: str, base_sha: str, path: Path) -> WorkspaceProvisionResult:
        return WorkspaceProvisionResult.model_validate(
            {"workspaceId": wid, "branch": branch, "baseSha": base_sha, "hostPath": str(path)}
        )


class ProvisionJobs:
    """I-4a: provisioning runs as one background job per workspace, so a slow first fetch never holds the caller
    (the control plane's outbox relay). `submit` waits up to `wait_s`: the result when the job is done (it is then
    forgotten: provision is idempotent, so a later submit just re-checks), None while it runs (HTTP 202; the control
    plane re-submits on its reconcile tick). A ProblemError is raised to one submit and forgotten, so the next submit
    runs again; any other failure is an Upstream error."""

    def __init__(self, workspaces: Workspaces, wait_s: float = 2.0) -> None:
        self.workspaces = workspaces
        self.wait_s = wait_s
        self._jobs: dict[str, asyncio.Task[WorkspaceProvisionResult]] = {}

    async def submit(self, req: WorkspaceProvisionRequest) -> WorkspaceProvisionResult | None:
        wid = checked_id(str(req.workspace_id), "workspaceId")
        job = self._jobs.get(wid)
        if job is None:
            job = asyncio.create_task(self.workspaces.provision(req), name=f"provision-{wid}")
            job.add_done_callback(lambda t: t.cancelled() or t.exception())  # retrieved even if nobody polls again
            self._jobs[wid] = job
        await asyncio.wait({job}, timeout=self.wait_s)
        if not job.done():
            return None
        if self._jobs.get(wid) is job:
            del self._jobs[wid]
        exc = job.exception()
        if exc is None:
            return job.result()
        if isinstance(exc, ProblemError):
            raise exc
        log.error("provisioning workspace %s failed: %r", wid, exc)
        raise Upstream(f"provisioning failed: {type(exc).__name__}") from exc
