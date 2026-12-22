"""Workspace file tools (doc 07 §6). Paths are relative POSIX paths confined to the worktree: no `..`, no absolute
paths, nothing under `.git`, and no symlink anywhere on the way (a symlink is listed, never followed)."""

from __future__ import annotations

import asyncio
import errno
import hashlib
import os
import re
import stat
from pathlib import Path

from aether_contracts import (
    FileEntry,
    FilesListResult,
    FilesPatchResult,
    FilesReadResult,
    FilesSearchResult,
    SearchMatch,
)

from .command_policy import scripts_of
from .errors import Conflict, InvalidInput, NotFound, PolicyDenied
from .git import Git
from .storage import Storage, checked_id

MAX_READ_BYTES = 1024 * 1024
MAX_LIST_ENTRIES = 5_000
SEARCH_TIMEOUT_SECONDS = 30
MAX_MATCH_RECORD_BYTES = 8 * 1024  # path + line number + matched line; the line is cut to 2 000 characters anyway
SEARCH_BATCH_CHARS = 16_000  # command-line budget per git grep (Windows caps a command line at 32 767 characters)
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


# Linux (the executor's platform): every component is opened relative to its parent with O_NOFOLLOW, so a path
# swapped for a symlink between the check and the use (sandbox code shares the worktree) is refused, never followed.
FD_WALK = os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_DIRECTORY")
_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_LEAF_FLAGS = getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)  # a FIFO never blocks the open
_DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | _NOFOLLOW | getattr(os, "O_CLOEXEC", 0)


def _refusal(name: str, parent_fd: int, rel: str, exc: OSError) -> Exception:
    if isinstance(exc, FileNotFoundError):
        return NotFound(f"{rel} does not exist")
    try:
        if stat.S_ISLNK(os.stat(name, dir_fd=parent_fd, follow_symlinks=False).st_mode):
            return PolicyDenied(f"path {rel!r} goes through a symbolic link")
    except OSError:
        pass
    if exc.errno in (errno.ELOOP, errno.EMLINK):
        return PolicyDenied(f"path {rel!r} goes through a symbolic link")
    if isinstance(exc, (NotADirectoryError, FileExistsError)):
        return InvalidInput(f"a parent of {rel} is not a directory")
    return InvalidInput(f"{rel} cannot be opened: {exc.strerror}")


def _open_leaf(root: Path, rel: str, flags: int, *, create_parents: bool = False) -> int:
    """Opens `rel` under `root` one component at a time, never following a symlink; returns the leaf's fd."""
    parts = _parts(rel)
    fd = os.open(root, _DIR_FLAGS)
    try:
        for part in parts[:-1]:
            if create_parents:
                try:
                    os.mkdir(part, 0o755, dir_fd=fd)
                except FileExistsError:
                    pass
                except OSError as exc:
                    raise _refusal(part, fd, rel, exc) from exc
            try:
                child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            except OSError as exc:
                raise _refusal(part, fd, rel, exc) from exc
            os.close(fd)
            fd = child
        try:
            return os.open(parts[-1], flags | _NOFOLLOW | _LEAF_FLAGS, 0o644, dir_fd=fd)
        except OSError as exc:
            raise _refusal(parts[-1], fd, rel, exc) from exc
    finally:
        os.close(fd)


def _read_regular(fd: int, rel: str) -> bytes:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        raise InvalidInput(f"{rel} is not a file")
    chunks: list[bytes] = []
    size = 0
    while size <= MAX_READ_BYTES:
        chunk = os.read(fd, MAX_READ_BYTES + 1 - size)
        if not chunk:
            break
        chunks.append(chunk)
        size += len(chunk)
    if size > MAX_READ_BYTES:
        raise InvalidInput(f"{rel} is larger than 1 MiB")
    return b"".join(chunks)


def _searchable(root: Path, listed: list[str]) -> list[str]:
    """The listed paths that are regular files (not symlinks) of at most 1 MiB, in order, without duplicates."""
    seen: set[str] = set()
    out: list[str] = []
    for rel in listed:
        if not rel or rel in seen:
            continue
        seen.add(rel)
        try:
            st = os.lstat(root / rel)
        except OSError:
            continue
        if stat.S_ISREG(st.st_mode) and st.st_size <= MAX_READ_BYTES:
            out.append(rel)
    return out


def _batches(paths: list[str]) -> list[list[str]]:
    batches: list[list[str]] = []
    current: list[str] = []
    size = 0
    for p in paths:
        if current and size + len(p) + 12 > SEARCH_BATCH_CHARS:
            batches.append(current)
            current, size = [], 0
        current.append(p)
        size += len(p) + 12
    if current:
        batches.append(current)
    return batches


class WorkspaceFiles:
    def __init__(self, storage: Storage, git: Git) -> None:
        self.storage = storage
        self.git = git

    def _root(self, workspace_id: str) -> Path:
        root = self.storage.workspace(checked_id(workspace_id, "workspaceId"))
        if not root.is_dir():
            raise NotFound(f"workspace {workspace_id} does not exist")
        return root

    def directory(self, workspace_id: str, rel: str) -> str:
        """An exec working directory: an existing directory under the worktree, reached without symlinks.
        Returns it normalised (POSIX, relative)."""
        root = self._root(workspace_id)
        if not confine(root, rel).is_dir():
            raise InvalidInput(f"cwd {rel!r} is not a directory of the workspace")
        return "/".join(_parts(rel))

    async def package_scripts(self, workspace_id: str, cwd: str | None) -> dict[str, str]:
        """The scripts of `<cwd>/package.json`, for the command policy; {} when it is absent or not a plain small
        regular file. Read like files:read (no symlink followed, a FIFO never blocks), off the event loop: sandbox
        code can swap the file at any moment."""
        return await asyncio.to_thread(self._package_scripts, workspace_id, cwd)

    def _package_scripts(self, workspace_id: str, cwd: str | None) -> dict[str, str]:
        rel = f"{cwd}/package.json" if cwd else "package.json"
        root = self._root(workspace_id)
        try:
            if FD_WALK:
                fd = _open_leaf(root, rel, os.O_RDONLY)
                try:
                    data = _read_regular(fd, rel)
                finally:
                    os.close(fd)
            else:  # Windows development hosts: no FIFOs; a symlink is refused by the lstat
                target = confine(root, rel)
                st = target.lstat()
                if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_READ_BYTES:
                    return {}
                with target.open("rb") as fh:
                    data = fh.read(MAX_READ_BYTES + 1)
                if len(data) > MAX_READ_BYTES:
                    return {}
        except (OSError, InvalidInput, NotFound, PolicyDenied):
            return {}
        return scripts_of(data)

    async def read(
        self, workspace_id: str, path: str, start_line: int | None = None, end_line: int | None = None
    ) -> FilesReadResult:
        return await asyncio.to_thread(self._read, workspace_id, path, start_line, end_line)

    def _read(self, workspace_id: str, path: str, start_line: int | None, end_line: int | None) -> FilesReadResult:
        root = self._root(workspace_id)
        target = confine(root, path)
        if FD_WALK:
            fd = _open_leaf(root, path, os.O_RDONLY)
            try:
                data = _read_regular(fd, path)
            finally:
                os.close(fd)
        else:  # hosts without openat (Windows development): path-based, after the checks in confine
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
        data = content.encode("utf-8")
        if not FD_WALK:
            return self._write_by_path(root, target, path, data, expected_sha256)
        flags = os.O_RDWR if expected_sha256 is not None else os.O_RDWR | os.O_CREAT
        try:
            fd = _open_leaf(root, path, flags, create_parents=expected_sha256 is None)
        except NotFound as exc:
            if expected_sha256 is not None:
                raise Conflict(f"{path} does not exist (expected sha256 {expected_sha256})") from exc
            raise
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise InvalidInput(f"{path} is not a file")
            if expected_sha256 is not None:
                digest = hashlib.sha256()
                while chunk := os.read(fd, 1024 * 1024):
                    digest.update(chunk)
                if digest.hexdigest() != expected_sha256:
                    raise Conflict(f"{path} changed since it was read")
            os.ftruncate(fd, 0)
            os.lseek(fd, 0, os.SEEK_SET)
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view) :]
        finally:
            os.close(fd)
        return _sha256(data)

    def _write_by_path(self, root: Path, target: Path, path: str, data: bytes, expected_sha256: str | None) -> str:
        if target.exists() and not target.is_file():
            raise InvalidInput(f"{path} is not a file")
        if expected_sha256 is not None:
            if not target.exists():
                raise Conflict(f"{path} does not exist (expected sha256 {expected_sha256})")
            if _sha256(target.read_bytes()) != expected_sha256:
                raise Conflict(f"{path} changed since it was read")
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
        except (FileExistsError, NotADirectoryError) as exc:
            raise InvalidInput(f"a parent of {path} is not a directory") from exc
        confine(root, path)  # the parents just created are plain directories; re-check before opening
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0)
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
        """git grep (POSIX ERE, binary skipped) under a timeout, so a hostile pattern cannot hang the executor the way a
        backtracking regex engine could. Only regular files of at most 1 MiB, tracked or untracked and not ignored,
        are searched; git's output is read incrementally and the search stops at `max_results`."""
        root = self._root(workspace_id)
        admin = self.git.admin_dir(workspace_id)
        if admin is None:
            raise NotFound(f"workspace {workspace_id} has no worktree")
        if glob is not None:
            _parts(glob.replace("*", "x").replace("?", "x"))
        tree = [f"--git-dir={admin}", f"--work-tree={root}"]
        listed = await self.git.run(
            [
                *tree,
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
                "--",
                f":(glob){glob}" if glob else ".",
            ],
            cwd=root,
            check=False,
            timeout_s=SEARCH_TIMEOUT_SECONDS,
        )
        if listed.returncode != 0:
            raise InvalidInput(f"search failed: {listed.stderr.strip()[-300:]}")
        candidates = await asyncio.to_thread(_searchable, root, listed.stdout.split("\x00"))
        matches: list[SearchMatch] = []
        for batch in _batches(candidates):
            records, more, code, err = await self.git.records(
                [
                    *tree,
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
                    *(f":(literal){c}" for c in batch),
                ],
                cwd=root,
                timeout_s=SEARCH_TIMEOUT_SECONDS,
                max_records=max_results - len(matches),
                max_record_bytes=MAX_MATCH_RECORD_BYTES,
            )
            if code not in (0, 1):
                raise InvalidInput(f"search failed: {err.strip()[-300:]}")
            for record in records:
                fields = record.split(b"\x00", 2)
                if len(fields) == 3 and fields[1].isdigit():
                    text = fields[2].removesuffix(b"\r").decode("utf-8", "replace")[:2000]
                    matches.append(
                        SearchMatch(path=fields[0].decode("utf-8", "replace"), line=int(fields[1]), text=text)
                    )
            if more or len(matches) >= max_results:
                return FilesSearchResult(matches=matches[:max_results], truncated=True)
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
