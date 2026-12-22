"""Disk watermark and garbage collection (doc 11 §9).

Above the watermark (default 85 %) new provisioning is refused (507 DISK_WATERMARK, which the control plane retries
with backoff) and the PO is alerted through the executor's health and heartbeat. The collector removes old tmp spools,
prunes the mirrors (stale worktree entries, `gc --auto`) and, while usage is above the GC target, evicts package
caches least recently used first. Worktrees are never collected here: teardown and reconciliation own them.
"""

from __future__ import annotations

import asyncio
import logging
import shutil
import time
from collections.abc import Callable
from pathlib import Path
from typing import Protocol

from .errors import DiskWatermark
from .git import Git
from .storage import Storage
from .workspaces import remove_tree

log = logging.getLogger("aether_executor.disk")

Usage = Callable[[Path], tuple[int, int, int]]


def cache_marker(cache: Path) -> Path:
    """Touched by every install that mounts the cache: its mtime is the cache's last use. It sits beside the cache,
    out of the sandbox's reach (an install mounts only the cache directory itself)."""
    return cache.parent / f".{cache.name}.aether-used"


class Installs(Protocol):
    def installing_projects(self) -> set[str]: ...


def _disk_usage(root: Path) -> tuple[int, int, int]:
    u = shutil.disk_usage(root)
    return u.total, u.used, u.free


class DiskGuard:
    def __init__(self, root: Path, watermark_pct: float = 85.0, *, usage: Usage = _disk_usage) -> None:
        self.root = root
        self.watermark_pct = float(watermark_pct)
        self._usage = usage

    def used_pct(self) -> float:
        total, used, _free = self._usage(self.root)
        return 100.0 * used / total if total else 0.0

    def above(self) -> bool:
        return self.used_pct() >= self.watermark_pct

    def check(self) -> None:
        pct = self.used_pct()
        if pct >= self.watermark_pct:
            raise DiskWatermark(
                f"the data volume is {pct:.1f}% full (watermark {self.watermark_pct:g}%): provisioning is paused"
            )


class Collector:
    def __init__(
        self,
        storage: Storage,
        git: Git,
        disk: DiskGuard,
        installs: Installs | None,
        target_pct: float = 75.0,
        *,
        tmp_age_s: float = 3600.0,
    ) -> None:
        self.storage = storage
        self.git = git
        self.disk = disk
        self.installs = installs
        self.target_pct = float(target_pct)
        self.tmp_age_s = tmp_age_s
        self._running = asyncio.Lock()

    async def run(self) -> dict[str, int]:
        async with self._running:  # one pass at a time (the loop and a watermark refusal may both ask)
            counts = {"tmpRemoved": await asyncio.to_thread(self._tmp), "mirrorsPruned": await self._mirrors()}
            counts["cachesEvicted"] = await self._caches()
        if any(counts.values()):
            log.info("gc: %s (disk %.1f%%)", counts, self.disk.used_pct())
        return counts

    def _tmp(self) -> int:
        cutoff = time.time() - self.tmp_age_s
        removed = 0
        for entry in self.storage.tmp.iterdir():
            try:
                if entry.lstat().st_mtime >= cutoff:
                    continue
                if entry.is_dir() and not entry.is_symlink():
                    remove_tree(entry)
                else:
                    entry.unlink()
                removed += 1
            except OSError as exc:
                log.warning("gc: cannot remove %s: %s", entry, exc)
        return removed

    async def _mirrors(self) -> int:
        pruned = 0
        for mirror in sorted(p for p in self.storage.mirrors.glob("*.git") if p.is_dir()):
            gd = f"--git-dir={mirror}"
            async with self.git.lock(mirror.name.removesuffix(".git")):
                before = self._worktree_entries(mirror)
                await self.git.run([gd, "worktree", "prune"], check=False)
                await self.git.run([gd, "gc", "--auto", "--quiet"], check=False)
                if self._worktree_entries(mirror) < before:
                    pruned += 1
        return pruned

    @staticmethod
    def _worktree_entries(mirror: Path) -> int:
        wt = mirror / "worktrees"
        return sum(1 for _ in wt.iterdir()) if wt.is_dir() else 0

    async def _caches(self) -> int:
        evicted = 0
        while self.disk.used_pct() > self.target_pct:
            busy = self.installs.installing_projects() if self.installs else set()
            caches = (d for d in self.storage.caches.glob("*/*") if d.is_dir() and not d.is_symlink())
            candidates = [d for d in caches if d.parent.name not in busy]
            if not candidates:
                break
            victim = min(candidates, key=self._last_used)
            log.warning("gc: evicting cache %s (disk %.1f%%)", victim, self.disk.used_pct())
            await asyncio.to_thread(remove_tree, victim)
            cache_marker(victim).unlink(missing_ok=True)
            evicted += 1
        return evicted

    @staticmethod
    def _last_used(cache: Path) -> float:
        try:
            return cache_marker(cache).stat().st_mtime
        except OSError:
            return 0.0  # never used since markers exist: the oldest
