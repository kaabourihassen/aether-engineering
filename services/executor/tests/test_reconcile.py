"""Startup and periodic reconciliation (doc 11 §9, §10; M3 AC 8).

Orphan containers are removed; orphan worktrees with unpushed commits or changes are kept and reported; worktrees the
control plane expects but the disk lacks are reported missing."""

from __future__ import annotations

import json
from typing import Any

import httpx
from aether_executor.git import Git
from aether_executor.reconcile import Reconciler
from aether_executor.storage import Storage
from aether_executor.workspace_git import WorkspaceGit
from aether_executor.workspaces import Workspaces
from executor_fixtures import SERVICE_TOKEN, git, new_id
from test_sandbox import PRJ, FakeDocker, manager, run
from test_workspaces import request


class ControlPlane:
    def __init__(self, states: dict[str, str] | None = None, *, down: bool = False) -> None:
        self.states = states or {}
        self.down = down
        self.reports: list[dict[str, Any]] = []

    def __call__(self, req: httpx.Request) -> httpx.Response:
        assert req.headers["authorization"] == f"Bearer {SERVICE_TOKEN}"
        if self.down:
            raise httpx.ConnectError("control plane unreachable")
        if req.method == "GET" and req.url.path == "/internal/v1/workspaces":
            items = [{"workspaceId": w, "status": s} for w, s in self.states.items()]
            return httpx.Response(200, json={"items": items})
        if req.method == "POST" and req.url.path == "/internal/v1/workspaces/reconciliation":
            self.reports.append(json.loads(req.content))
            return httpx.Response(204)
        return httpx.Response(404)


def setup(storage: Storage, cp: ControlPlane) -> tuple[Reconciler, Workspaces, FakeDocker, Any]:
    g = Git(storage)
    ws = Workspaces(storage, g)
    d = FakeDocker()
    sandbox = manager(storage, d)
    client = httpx.AsyncClient(base_url="http://cp", transport=httpx.MockTransport(cp))
    wg = WorkspaceGit(storage, g, ws, gitleaks=None, max_file_bytes=10 * 1024 * 1024, commit_email="bot@x.local")
    rec = Reconciler(storage, g, ws, wg, sandbox, client, SERVICE_TOKEN, "executor-test")
    return rec, ws, d, sandbox


async def provisioned(ws: Workspaces, url: str) -> str:
    wid = new_id()
    await ws.provision(request(url, wid))
    return wid


async def test_startup_removes_all_managed_containers(storage: Storage, source_url: str) -> None:
    cp = ControlPlane()
    rec, ws, d, sandbox = setup(storage, cp)
    wid = await provisioned(ws, source_url)
    cp.states[wid] = "READY"
    await run(sandbox, wid, new_id(), ["npm", "test"])
    await run(sandbox, new_id(), new_id(), ["npm", "test"], project_id=PRJ)
    assert len(d.containers) == 2
    report = await rec.run(startup=True)
    assert d.containers == {}
    assert report is not None and report.containers_removed == 2 and report.startup is True
    assert cp.reports and cp.reports[0]["containersRemoved"] == 2
    assert storage.workspace(wid).is_dir()  # a live worktree is untouched


async def test_startup_sweep_without_control_plane(storage: Storage, source_url: str) -> None:
    cp = ControlPlane(down=True)
    rec, ws, d, sandbox = setup(storage, cp)
    wid = await provisioned(ws, source_url)  # unknown to the (unreachable) control plane: still never touched
    await run(sandbox, wid, new_id(), ["npm", "test"])
    assert await rec.run(startup=True) is None
    assert d.containers == {}
    assert storage.workspace(wid).is_dir()


async def test_orphan_worktree_with_unpushed_commit_is_kept(storage: Storage, source_url: str) -> None:
    cp = ControlPlane()
    rec, ws, _, _ = setup(storage, cp)
    wid = await provisioned(ws, source_url)
    root = storage.workspace(wid)
    (root / "feature.txt").write_bytes(b"work\n")
    git("add", "feature.txt", cwd=root)
    git("-c", "user.name=t", "-c", "user.email=t@x", "commit", "-qm", "agent work", cwd=root)
    report = await rec.run(startup=False)
    assert report is not None
    [orphan] = report.orphans
    assert (str(orphan.workspace_id), orphan.unpushed_commits, orphan.dirty, orphan.action) == (wid, 1, False, "kept")
    assert root.is_dir() and (root / "feature.txt").is_file()
    assert cp.reports[0]["orphans"][0]["action"] == "kept"


async def test_dirty_orphan_is_kept(storage: Storage, source_url: str) -> None:
    rec, ws, _, _ = setup(storage, ControlPlane())
    wid = await provisioned(ws, source_url)
    (storage.workspace(wid) / "scratch.txt").write_text("uncommitted\n", encoding="utf-8")
    report = await rec.run(startup=False)
    assert report is not None
    [orphan] = report.orphans
    assert (orphan.unpushed_commits, orphan.dirty, orphan.action) == (0, True, "kept")
    assert storage.workspace(wid).is_dir()


async def test_clean_pushed_orphan_is_removed(storage: Storage, source_url: str) -> None:
    rec, ws, _, _ = setup(storage, ControlPlane())
    wid = await provisioned(ws, source_url)  # at the base: nothing unpushed, nothing changed
    report = await rec.run(startup=False)
    assert report is not None
    [orphan] = report.orphans
    assert (orphan.unpushed_commits, orphan.dirty, orphan.action) == (0, False, "removed")
    assert not storage.workspace(wid).exists()


async def test_reconcile_leaves_provisioning_and_tearing_down_worktrees(storage: Storage, source_url: str) -> None:
    cp = ControlPlane()
    rec, ws, d, sandbox = setup(storage, cp)
    provisioning, tearing = await provisioned(ws, source_url), await provisioned(ws, source_url)
    cp.states.update({provisioning: "PROVISIONING", tearing: "TEARING_DOWN"})
    await run(sandbox, tearing, new_id(), ["npm", "test"])
    await run(sandbox, provisioning, new_id(), ["npm", "test"], project_id=PRJ)
    report = await rec.run(startup=False)
    assert storage.workspace(provisioning).is_dir() and storage.workspace(tearing).is_dir()
    assert report is not None and report.orphans == [] and report.missing == []
    # Containers: a TEARING_DOWN workspace's go; a live one's stay.
    assert [c["Labels"]["aether.workspace"] for c in d.containers.values()] == [provisioning]


async def test_missing_ready_workspace_is_reported(storage: Storage) -> None:
    gone, provisioning = new_id(), new_id()
    cp = ControlPlane({gone: "READY", provisioning: "PROVISIONING"})
    rec, _, _, _ = setup(storage, cp)
    report = await rec.run(startup=False)
    assert report is not None and [str(m) for m in report.missing] == [gone]
    assert cp.reports[0]["missing"] == [gone]


async def test_container_of_deleted_workspace_removed_periodically(storage: Storage, source_url: str) -> None:
    cp = ControlPlane()
    rec, ws, d, sandbox = setup(storage, cp)
    live = await provisioned(ws, source_url)
    cp.states[live] = "READY"
    await run(sandbox, live, new_id(), ["npm", "test"])
    await run(sandbox, new_id(), new_id(), ["npm", "test"], project_id=PRJ)  # workspace unknown to the control plane
    report = await rec.run(startup=False)
    assert report is not None and report.containers_removed == 1
    assert [c["Labels"]["aether.workspace"] for c in d.containers.values()] == [live]


async def test_quiet_periodic_pass_posts_nothing(storage: Storage, source_url: str) -> None:
    cp = ControlPlane()
    rec, ws, _, _ = setup(storage, cp)
    cp.states[await provisioned(ws, source_url)] = "READY"
    report = await rec.run(startup=False)
    assert report is not None and report.orphans == [] and report.containers_removed == 0
    assert cp.reports == []


class SnapshotRace(ControlPlane):
    """Review I1: the workspace row commits after the pass's first listing and its worktree appears before the
    inventory; any listing after that names it."""

    def __init__(self, wid: str) -> None:
        super().__init__()
        self.wid = wid
        self.gets = 0

    def __call__(self, req: httpx.Request) -> httpx.Response:
        if req.method == "GET":
            self.gets += 1
            if self.gets > 1:
                self.states[self.wid] = "PROVISIONING"
        return super().__call__(req)


async def test_worktree_provisioned_after_the_listing_is_not_removed(storage: Storage, source_url: str) -> None:
    g = Git(storage)
    ws = Workspaces(storage, g)
    wid = await provisioned(ws, source_url)  # clean, nothing unpushed: removable if it were a real orphan
    cp = SnapshotRace(wid)
    rec, *_ = setup(storage, cp)
    report = await rec.run(startup=False)
    assert storage.workspace(wid).is_dir()
    assert report is not None and report.orphans == []  # not an orphan once it is listed
    assert cp.gets == 2
