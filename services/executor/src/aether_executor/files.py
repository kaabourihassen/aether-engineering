"""Workspace file tools (doc 07 §6). Paths are relative POSIX paths confined to the worktree: no `..`, no absolute
paths, nothing under `.git`, and no symlink anywhere on the way (a symlink is listed, never followed)."""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
from pathlib import Path

from aether_contracts import (
    FileEntry,
    FilesListResult,
    FilesPatchResult,
    FilesReadResult,
    FilesSearchResult,
    SearchMatch,
)

from .errors import Conflict, InvalidInput, NotFound, PolicyDenied
from .git import Git
from .storage import Storage, checked_id

MAX_READ_BYTES = 1024 * 1024
MAX_LIST_ENTRIES = 5_000
SEARCH_TIMEOUT_SECONDS = 30
DRIVE = re.compile(r"^[A-Za-z]:")
DIFF_PATH_LINES = re.compile(r"^(?:\+\+\+ |--- |rename from |rename to |copy from |copy to )(.*)$", re.MULTILINE)
DIFF_GIT_LINE = re.compile(r"^diff --git (\S+) (\S+)$", re.MULTILINE)


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _parts(rel: str) -> list[str]:
    if not rel or "\x00" in rel or "\\" in rel or rel.startswith("/") or DRIVE.match(rel):
        raise PolicyDenied(f"path {rel!r} must be relative to the workspace")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if not parts or ".." in parts:
        raise PolicyDenied(f"path {rel!r} leaves the workspace")
    if any(p.lower() == ".git" for p in parts):
        raise PolicyDenied(f"path {rel!r} is inside .git")
    return parts


def confine(root: Path, rel: str) -> Path:
    """Resolves `rel` under `root`, refusing any symlink on the way and anything that resolves outside."""
    current = root
    for part in _parts(rel):
        current = current / part
        if current.is_symlink():
            raise PolicyDenied(f"path {rel!r} goes through a symbolic link")
    real_root = os.path.realpath(root)
    real = os.path.realpath(current)
    if real != real_root and not real.startswith(real_root + os.sep):
        raise PolicyDenied(f"path {rel!r} resolves outside the workspace")
    return current


class WorkspaceFiles:
    def __init__(self, storage: Storage, git: Git) -> None:
        self.storage = storage
        self.git = git

    def _root(self, workspace_id: str) -> Path:
        root = self.storage.workspace(checked_id(workspace_id, "workspaceId"))
        if not root.is_dir():
            raise NotFound(f"workspace {workspace_id} does not exist")
        return root

    async def read(
        self, workspace_id: str, path: str, start_line: int | None = None, end_line: int | None = None
    ) -> FilesReadResult:
        return await asyncio.to_thread(self._read, workspace_id, path, start_line, end_line)

    def _read(self, workspace_id: str, path: str, start_line: int | None, end_line: int | None) -> FilesReadResult:
        target = confine(self._root(workspace_id), path)
        if not target.exists():
            raise NotFound(f"{path} does not exist")
        if not target.is_file():
            raise InvalidInput(f"{path} is not a file")
        if target.stat().st_size > MAX_READ_BYTES:
            raise InvalidInput(f"{path} is larger than 1 MiB")
        data = target.read_bytes()
        if b"\x00" in data:
            raise InvalidInput(f"{path} is binary")
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise InvalidInput(f"{path} is binary (not UTF-8)") from exc
        lines = text.splitlines(keepends=True)
        if start_line is not None or end_line is not None:
            first = (start_line or 1) - 1
            text = "".join(lines[first : end_line if end_line is not None else len(lines)])
        return FilesReadResult.model_validate({"content": text, "sha256": _sha256(data), "totalLines": len(lines)})

    async def write(self, workspace_id: str, path: str, content: str, expected_sha256: str | None = None) -> str:
        return await asyncio.to_thread(self._write, workspace_id, path, content, expected_sha256)

    def _write(self, workspace_id: str, path: str, content: str, expected_sha256: str | None) -> str:
        root = self._root(workspace_id)
        target = confine(root, path)
        if target.exists() and not target.is_file():
            raise InvalidInput(f"{path} is not a file")
        if expected_sha256 is not None:
            if not target.exists():
                raise Conflict(f"{path} does not exist (expected sha256 {expected_sha256})")
            if _sha256(target.read_bytes()) != expected_sha256:
                raise Conflict(f"{path} changed since it was read")
        target.parent.mkdir(parents=True, exist_ok=True)
        confine(root, path)  # the parents just created are plain directories; re-check before opening
        data = content.encode("utf-8")
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        fd = os.open(target, flags, 0o644)
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        return _sha256(data)

    async def list(self, workspace_id: str, path: str | None = None, recursive: bool = False) -> FilesListResult:
        return await asyncio.to_thread(self._list, workspace_id, path, recursive)

    def _list(self, workspace_id: str, path: str | None, recursive: bool) -> FilesListResult:
        root = self._root(workspace_id)
        base = confine(root, path) if path else root
        if not base.is_dir():
            raise InvalidInput(f"{path} is not a directory")
        entries: list[FileEntry] = []
        pending = [base]
        while pending:
            directory = pending.pop(0)
            with os.scandir(directory) as it:
                children = sorted(it, key=lambda e: e.name)
            for child in children:
                if child.name.lower() == ".git":
                    continue
                if len(entries) >= MAX_LIST_ENTRIES:
                    return FilesListResult(entries=entries, truncated=True)
                rel = Path(child.path).relative_to(root).as_posix()
                if child.is_symlink():
                    entries.append(FileEntry(path=rel, type="symlink", size=child.stat(follow_symlinks=False).st_size))
                elif child.is_dir(follow_symlinks=False):
                    entries.append(FileEntry(path=rel, type="dir", size=0))
                    if recursive:
                        pending.append(Path(child.path))
                else:
                    entries.append(FileEntry(path=rel, type="file", size=child.stat(follow_symlinks=False).st_size))
        return FilesListResult(entries=entries, truncated=False)

    async def search(
        self, workspace_id: str, pattern: str, max_results: int, glob: str | None = None
    ) -> FilesSearchResult:
        """git grep (POSIX ERE, tracked and untracked files, binary skipped) under a timeout: a hostile pattern
        cannot hang the executor the way a backtracking regex engine could."""
        root = self._root(workspace_id)
        admin = self.git.admin_dir(workspace_id)
        if admin is None:
            raise NotFound(f"workspace {workspace_id} has no worktree")
        if glob is not None:
            _parts(glob.replace("*", "x").replace("?", "x"))
        argv = [
            f"--git-dir={admin}",
            f"--work-tree={root}",
            "grep",
            "--untracked",
            "-I",
            "-n",
            "-z",
            "--no-color",
            "-E",
            "-e",
            pattern,
            "--",
            f":(glob){glob}" if glob else ".",
        ]
        out = await self.git.run(argv, cwd=root, check=False, timeout_s=SEARCH_TIMEOUT_SECONDS)
        if out.returncode == 1:
            return FilesSearchResult(matches=[], truncated=False)
        if out.returncode != 0:
            raise InvalidInput(f"search failed: {out.stderr.strip()[-300:]}")
        matches: list[SearchMatch] = []
        for line in out.stdout.splitlines():
            fields = line.split("\x00", 2)
            if len(fields) != 3:
                continue
            if len(matches) >= max_results:
                return FilesSearchResult(matches=matches, truncated=True)
            matches.append(SearchMatch(path=fields[0], line=int(fields[1]), text=fields[2][:2000]))
        return FilesSearchResult(matches=matches, truncated=False)

    async def patch(self, workspace_id: str, unified_diff: str) -> FilesPatchResult:
        root = self._root(workspace_id)
        admin = self.git.admin_dir(workspace_id)
        if admin is None:
            raise NotFound(f"workspace {workspace_id} has no worktree")
        named = [m.group(1) for m in DIFF_PATH_LINES.finditer(unified_diff)]
        for a, b in (m.groups() for m in DIFF_GIT_LINE.finditer(unified_diff)):
            named += [a, b]
        paths = {_strip_prefix(p) for p in named if p.strip() and p.strip() != "/dev/null"}
        if not paths:
            raise InvalidInput("unifiedDiff changes no files")
        for p in paths:
            confine(root, p)
        prefix = [f"--git-dir={admin}", f"--work-tree={root}", "apply"]
        summary = await self.git.run(
            [*prefix, "--summary", "--numstat", "-z", "-"], cwd=root, check=False, stdin=unified_diff
        )
        if summary.returncode != 0:
            raise InvalidInput(f"unifiedDiff does not parse: {summary.stderr.strip()[-300:]}")
        if "120000" in summary.stdout:
            raise PolicyDenied("patches may not create symbolic links")
        changed = _numstat_paths(summary.stdout)
        for p in changed:
            confine(root, p)
        check = await self.git.run([*prefix, "--check", "-"], cwd=root, check=False, stdin=unified_diff)
        if check.returncode != 0:
            raise Conflict(f"unifiedDiff does not apply: {check.stderr.strip()[-300:]}")
        await self.git.run([*prefix, "-"], cwd=root, stdin=unified_diff)
        return FilesPatchResult.model_validate({"filesChanged": changed})


def _strip_prefix(p: str) -> str:
    p = p.strip().split("\t", 1)[0]
    return p[2:] if p.startswith(("a/", "b/")) else p


def _numstat_paths(out: str) -> list[str]:
    """`git apply --numstat -z`: "add\\tdel\\tpath\\0", or "add\\tdel\\t\\0old\\0new\\0" for a rename."""
    tokens = out.split("\x00")
    paths: list[str] = []
    i = 0
    while i < len(tokens):
        token = tokens[i]
        fields = token.split("\t")
        if len(fields) == 3 and fields[0].replace("-", "0").isdigit():
            if fields[2]:
                paths.append(fields[2])
                i += 1
            else:
                paths += [tokens[i + 1], tokens[i + 2]]
                i += 3
        else:
            i += 1
    return sorted(dict.fromkeys(paths))
