"""Disk watermark and GC (doc 11 §9): provisioning stops above the watermark; tmp, mirrors and caches are collected."""

from __future__ import annotations

import os
import time
from pathlib import Path

import pytest
from aether_executor.disk import Collector, DiskGuard, cache_marker
from aether_executor.errors import DiskWatermark
from aether_executor.git import Git
from aether_executor.storage import Storage
from aether_executor.workspaces import Workspaces, remove_tree
from executor_fixtures import new_id
from test_workspaces import request

GIB = 1024**3
P1 = "0193f2c1-7b2a-7cc0-8f00-0000000000c1"
P2 = "0193f2c1-7b2a-7cc0-8f00-0000000000c2"


def fixed(pct: float):  # type: ignore[no-untyped-def]
    return lambda _root: (100 * GIB, int(pct * GIB), int((100 - pct) * GIB))


class NoInstalls:
    def __init__(self, projects: set[str] | None = None) -> None:
        self.projects = projects or set()

    def installing_projects(self) -> set[str]:
        return set(self.projects)


def test_check_raises_at_watermark(tmp_path: Path) -> None:
    guard = DiskGuard(tmp_path, watermark_pct=85, usage=fixed(86))
    assert guard.used_pct() == pytest.approx(86)
    with pytest.raises(DiskWatermark) as exc:
        guard.check()
    assert (exc.value.status, exc.value.code) == (507, "DISK_WATERMARK")
    DiskGuard(tmp_path, watermark_pct=85, usage=fixed(84.9)).check()


def _cache(storage: Storage, project: str, eco: str, used_at: float | None) -> Path:
    d = storage.caches / project / eco
    d.mkdir(parents=True)
    (d / "blob").write_bytes(b"x")
    if used_at is not None:
        marker = cache_marker(d)
        marker.write_text("")
        os.utime(marker, (used_at, used_at))
    return d


def _shrinking(storage: Storage, start_pct: float, per_cache: float):  # type: ignore[no-untyped-def]
    """Usage that drops by `per_cache` points for every cache directory removed."""
    initial = sum(1 for _ in storage.caches.glob("*/*"))

    def usage(_root: Path) -> tuple[int, int, int]:
        gone = initial - sum(1 for _ in storage.caches.glob("*/*"))
        pct = start_pct - gone * per_cache
        return 100 * GIB, int(pct * GIB), int((100 - pct) * GIB)

    return usage


async def test_collector_removes_old_tmp_only(storage: Storage) -> None:
    old, new = storage.tmp / "old-spool", storage.tmp / "new-spool"
    old.write_bytes(b"x")
    new.write_bytes(b"x")
    two_hours_ago = time.time() - 7200
    os.utime(old, (two_hours_ago, two_hours_ago))
    c = Collector(storage, Git(storage), DiskGuard(storage.root, 85, usage=fixed(10)), NoInstalls(), target_pct=75)
    counts = await c.run()
    assert not old.exists() and new.exists()
    assert counts["tmpRemoved"] == 1


async def test_collector_evicts_lru_caches_until_target(storage: Storage) -> None:
    now = time.time()
    oldest = _cache(storage, P1, "npm", now - 300)
    unmarked = _cache(storage, P2, "pip", None)  # never used since M3d: the oldest of all
    newest = _cache(storage, P2, "npm", now - 10)
    middle = _cache(storage, P1, "uv", now - 100)
    guard = DiskGuard(storage.root, 85, usage=_shrinking(storage, 80, 2.5))
    counts = await Collector(storage, Git(storage), guard, NoInstalls(), target_pct=75).run()
    assert not unmarked.exists() and not oldest.exists()  # 80 → 77.5 → 75: two evictions reach the target
    assert middle.exists() and newest.exists()
    assert counts["cachesEvicted"] == 2


async def test_collector_skips_installing_project(storage: Storage) -> None:
    now = time.time()
    busy = _cache(storage, P1, "npm", now - 300)
    other = _cache(storage, P2, "npm", now - 10)
    guard = DiskGuard(storage.root, 85, usage=_shrinking(storage, 90, 1))
    await Collector(storage, Git(storage), guard, NoInstalls({P1}), target_pct=75).run()
    assert busy.exists() and not other.exists()


async def test_collector_leaves_caches_below_target(storage: Storage) -> None:
    cache = _cache(storage, P1, "npm", time.time() - 9999)
    await Collector(storage, Git(storage), DiskGuard(storage.root, 85, usage=fixed(50)), NoInstalls(), 75).run()
    assert cache.exists()


async def test_collector_prunes_mirrors(storage: Storage, source_url: str) -> None:
    git = Git(storage)
    ws = Workspaces(storage, git)
    wid = new_id()
    await ws.provision(request(source_url, wid))
    admin = git.admin_dir(wid)
    assert admin is not None and admin.is_dir()
    remove_tree(storage.workspace(wid))  # the worktree went away behind git's back
    counts = await Collector(storage, git, DiskGuard(storage.root, 85, usage=fixed(10)), NoInstalls(), 75).run()
    assert not admin.exists()
    assert counts["mirrorsPruned"] == 1
