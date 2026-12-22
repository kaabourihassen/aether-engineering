"""Startup and periodic reconciliation (doc 11 §9, §10; M3 AC 8).

At startup no exec of this process exists, so every `aether.managed` container and install network is an orphan: all
are removed, even when the control plane is unreachable (a container holds no state that matters; doc 11 §3). Then,
and on every periodic pass, the executor compares Docker and the worktrees on disk with the control plane's workspace
states (`GET /internal/v1/workspaces`):

- a container whose workspace is unknown, DELETED or TEARING_DOWN is removed;
- a worktree on disk that the control plane does not list is an orphan: removed only when its branch has no commits
  that are not on a remote ref and it has no uncommitted changes, otherwise kept and reported (the PO decides);
- a READY or SUSPENDED workspace without a ready worktree is reported missing (the control plane re-provisions it).

A worktree the control plane lists (PROVISIONING and TEARING_DOWN included) is never touched here. Without the
control plane's list, no worktree is touched at all.
"""

from __future__ import annotations

import logging
from typing import Any

import httpx
from aether_contracts import ReconciliationReport, WorkspaceStateList, to_wire

from .errors import NotFound
from .git import Git
from .sandbox import SandboxManager
from .storage import Storage
from .workspace_git import WorkspaceGit
from .workspaces import READY_MARKER, Workspaces

log = logging.getLogger("aether_executor.reconcile")

CONTAINER_LIVE = frozenset({"PROVISIONING", "READY", "IN_USE", "SUSPENDED", "ERROR"})
EXPECTED_ON_DISK = frozenset({"READY", "SUSPENDED"})


class Reconciler:
    def __init__(
        self,
        storage: Storage,
        git: Git,
        workspaces: Workspaces,
        workspace_git: WorkspaceGit,
        sandbox: SandboxManager | None,
        client: httpx.AsyncClient,
        token: str,
        worker_id: str,
    ) -> None:
        self.storage = storage
        self.git = git
        self.workspaces = workspaces
        self.workspace_git = workspace_git
        self.sandbox = sandbox
        self.client = client
        self.token = token
        self.worker_id = worker_id

    async def run(self, *, startup: bool) -> ReconciliationReport | None:
        """One pass. Returns the report, or None when the control plane could not be asked (nothing but the startup
        container sweep happened)."""
        removed = 0
        if startup and self.sandbox is not None:
            removed += await self.sandbox.sweep_all()
        try:
            states = await self._states()
        except (httpx.HTTPError, ValueError) as exc:
            log.warning("reconciliation: control plane unavailable (%s); worktrees left as they are", exc)
            return None
        if self.sandbox is not None and not startup:
            live = {w for w, s in states.items() if s in CONTAINER_LIVE}
            removed += await self.sandbox.remove_orphans(live)
        orphans = [
            await self._orphan(item) for item in await self.workspaces.inventory() if item["workspaceId"] not in states
        ]
        orphans = await self._remove_confirmed(orphans)
        missing = [w for w, s in sorted(states.items()) if s in EXPECTED_ON_DISK and not self._ready_on_disk(w)]
        report = ReconciliationReport.model_validate(
            {
                "workerId": self.worker_id,
                "startup": startup,
                "containersRemoved": removed,
                "missing": missing,
                "orphans": orphans,
            }
        )
        if startup or removed or missing or orphans:
            log.info("reconciliation: %s", to_wire(report))
            await self._post(report)
        return report

    async def _states(self) -> dict[str, str]:
        resp = await self.client.get("/internal/v1/workspaces", headers=self._auth())
        resp.raise_for_status()
        listing = WorkspaceStateList.model_validate(resp.json())
        return {str(i.workspace_id): str(i.status) for i in listing.items}

    async def _post(self, report: ReconciliationReport) -> None:
        try:
            resp = await self.client.post(
                "/internal/v1/workspaces/reconciliation", json=to_wire(report), headers=self._auth()
            )
            resp.raise_for_status()
        except httpx.HTTPError as exc:
            log.warning("reconciliation report not delivered: %s", exc)

    def _auth(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}

    def _ready_on_disk(self, wid: str) -> bool:
        admin = self.git.admin_dir(wid)
        return admin is not None and (admin / READY_MARKER).is_file() and self.storage.workspace(wid).is_dir()

    async def _orphan(self, item: dict[str, str | None]) -> dict[str, Any]:
        wid = str(item["workspaceId"])
        branch, head = item.get("branch"), item.get("headSha")
        unpushed = await self._unpushed(wid, branch)
        dirty = await self._dirty(wid)
        entry: dict[str, Any] = {"workspaceId": wid, "unpushedCommits": unpushed or 0, "dirty": dirty, "action": "kept"}
        if branch:
            entry["branch"] = branch
        if head:
            entry["headSha"] = head
        if branch and unpushed == 0 and not dirty:
            entry["action"] = "removable"  # decided by _remove_confirmed
        else:
            log.warning(
                "reconciliation: kept orphan worktree %s (branch %s, %s unpushed, dirty=%s): PO confirmation needed",
                wid,
                branch,
                unpushed,
                dirty,
            )
        return entry

    async def _remove_confirmed(self, orphans: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Review I1: the first listing may predate a workspace whose worktree was provisioned before the inventory.
        A worktree exists only after its row committed, so a listing taken now names every such workspace: remove only
        what this one does not name either. Without it, nothing is removed."""
        removable = [o for o in orphans if o["action"] == "removable"]
        for o in orphans:
            if o["action"] == "removable":
                o["action"] = "kept"
        if not removable:
            return orphans
        try:
            now = await self._states()
        except (httpx.HTTPError, ValueError) as exc:
            log.warning("reconciliation: control plane unavailable before removal (%s); orphans kept", exc)
            return orphans
        for o in removable:
            wid = o["workspaceId"]
            if wid in now:
                continue  # provisioned during the pass: not an orphan (dropped from the report below)
            await self.workspaces.teardown(wid)  # the branch ref stays in the mirror
            o["action"] = "removed"
            log.info("reconciliation: removed orphan worktree %s (branch %s, nothing unpushed)", wid, o.get("branch"))
        return [o for o in orphans if o["action"] == "removed" or o["workspaceId"] not in now]

    async def _unpushed(self, wid: str, branch: str | None) -> int | None:
        """Commits on the branch that no remote ref has; None when it cannot be told (then the worktree is kept)."""
        admin = self.git.admin_dir(wid)
        if admin is None or not branch:
            return None
        mirror = admin.parent.parent
        out = await self.git.run(
            [f"--git-dir={mirror}", "rev-list", "--count", f"refs/heads/{branch}", "--not", "--remotes"], check=False
        )
        try:
            return int(out.stdout.strip()) if out.returncode == 0 else None
        except ValueError:
            return None

    async def _dirty(self, wid: str) -> bool:
        try:
            return await self.workspace_git.is_dirty(wid)
        except NotFound:
            return True  # not a ready worktree: its state is unknown, so it counts as changed (kept)
