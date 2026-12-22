"""Host-side git for one worktree (doc 11 §5, doc 07 §6).

Every command names the worktree's admin dir and work tree explicitly (`--git-dir`, `--work-tree`), on top of the
hardening prefix in git.Git, so a `.git` file rewritten by sandbox code is never read. Output is bounded: status
lists at most MAX_STATUS_FILES entries, diffs are cut at MAX_DIFF_BYTES.
"""

from __future__ import annotations

from pathlib import Path

from aether_contracts import GitDiffResult, GitStatusResult

from .errors import InvalidInput, NotFound
from .git import Git
from .storage import Storage, checked_id
from .workspaces import SHA, Workspaces

MAX_DIFF_BYTES = 1024 * 1024
MAX_STATUS_FILES = 5000
MAX_STATUS_BYTES = 8 * 1024 * 1024
QUOTE = ["-c", "core.quotepath=false"]


class WorkspaceGit:
    def __init__(self, storage: Storage, git: Git, workspaces: Workspaces) -> None:
        self.storage = storage
        self.git = git
        self.workspaces = workspaces

    def tree_args(self, workspace_id: str) -> list[str]:
        wid = checked_id(workspace_id, "workspaceId")
        self.workspaces.base_of(wid)  # NotFound unless provisioned and ready
        admin = self.git.admin_dir(wid)
        root = self.storage.workspace(wid)
        if admin is None or not root.is_dir():
            raise NotFound(f"workspace {wid} is not ready")
        return [*QUOTE, f"--git-dir={admin}", f"--work-tree={root}"]

    def _root(self, workspace_id: str) -> Path:
        return self.storage.workspace(checked_id(workspace_id, "workspaceId"))

    async def _out(self, wid: str, *argv: str) -> str:
        proc = await self.git.run([*self.tree_args(wid), *argv], cwd=self._root(wid))
        return proc.stdout

    async def head(self, workspace_id: str) -> str:
        return (await self._out(workspace_id, "rev-parse", "--verify", "HEAD")).strip()

    async def _porcelain(self, wid: str) -> tuple[list[tuple[str, str]], bool]:
        data, cut = await self.git.capped(
            [*self.tree_args(wid), "status", "--porcelain=v1", "-z", "--untracked-files=all"],
            cwd=self._root(wid),
            max_bytes=MAX_STATUS_BYTES,
        )
        entries: list[tuple[str, str]] = []
        records = data.split(b"\0")
        if cut:
            records = records[:-1]  # the last record may be partial
        i = 0
        while i < len(records):
            rec = records[i]
            i += 1
            if len(rec) < 4:
                continue
            code, path = rec[:2].decode("ascii", "replace"), rec[3:].decode("utf-8", "replace")
            if code[0] in "RC":
                i += 1  # a rename/copy is followed by its source path
            entries.append((code, path))
        return entries, cut

    async def is_dirty(self, workspace_id: str) -> bool:
        entries, cut = await self._porcelain(checked_id(workspace_id, "workspaceId"))
        return cut or bool(entries)

    async def status(self, workspace_id: str) -> GitStatusResult:
        wid = checked_id(workspace_id, "workspaceId")
        base = self.workspaces.base_of(wid)
        head = await self.head(wid)
        branch = (await self._out(wid, "symbolic-ref", "--quiet", "--short", "HEAD")).strip()
        ahead = int((await self._out(wid, "rev-list", "--count", f"{base}..HEAD")).strip() or 0)
        entries, cut = await self._porcelain(wid)
        truncated = cut or len(entries) > MAX_STATUS_FILES
        return GitStatusResult.model_validate(
            {
                "branch": branch,
                "headSha": head,
                "baseSha": base,
                "ahead": ahead,
                "dirty": bool(entries) or cut,
                "files": [{"path": p, "status": c} for c, p in entries[:MAX_STATUS_FILES]],
                "truncated": truncated,
            }
        )

    async def _commit_of(self, wid: str, against: str) -> str:
        if against == "base":
            return self.workspaces.base_of(wid)
        if against == "HEAD":
            return await self.head(wid)
        if not SHA.match(against):
            raise InvalidInput("against must be base, HEAD or a 40-hex commit SHA")
        probe = await self.git.run(
            [*self.tree_args(wid), "cat-file", "-e", f"{against}^{{commit}}"], cwd=self._root(wid), check=False
        )
        if probe.returncode != 0:
            raise InvalidInput(f"{against} is not a commit of this repository")
        return against

    async def diff(self, workspace_id: str, against: str) -> GitDiffResult:
        """The work tree (tracked files, committed or not) against a commit."""
        wid = checked_id(workspace_id, "workspaceId")
        commit = await self._commit_of(wid, against)
        tree = self.tree_args(wid)
        data, cut = await self.git.capped(
            [*tree, "diff", "--no-color", "--no-ext-diff", "--no-textconv", commit, "--"],
            cwd=self._root(wid),
            max_bytes=MAX_DIFF_BYTES,
        )
        numstat, _ = await self.git.capped(
            [*tree, "diff", "--numstat", "-z", "--no-ext-diff", commit, "--"],
            cwd=self._root(wid),
            max_bytes=MAX_DIFF_BYTES,
        )
        files = insertions = deletions = 0
        for rec in numstat.split(b"\0"):
            parts = rec.split(b"\t")
            if len(parts) < 3:
                continue
            files += 1
            insertions += int(parts[0]) if parts[0].isdigit() else 0  # "-" for binary files
            deletions += int(parts[1]) if parts[1].isdigit() else 0
        text = data.decode("utf-8", "ignore") if cut else data.decode("utf-8", "replace")
        return GitDiffResult.model_validate(
            {
                "diff": text,
                "truncated": cut,
                "stats": {"filesChanged": files, "insertions": insertions, "deletions": deletions},
            }
        )
