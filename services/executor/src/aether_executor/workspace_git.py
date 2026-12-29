"""Host-side git for one worktree (doc 11 §5, doc 07 §6).

Every command names the worktree's admin dir and work tree explicitly (`--git-dir`, `--work-tree`), on top of the
hardening prefix in git.Git, so a `.git` file rewritten by sandbox code is never read. Output is bounded: status
lists at most MAX_STATUS_FILES entries, diffs are cut at MAX_DIFF_BYTES.
"""

from __future__ import annotations

import asyncio
import re
from collections import defaultdict
from pathlib import Path

from aether_contracts import GitDiffResult, GitStatusResult

from .commit_checks import StagedEntry, check_staged
from .errors import Conflict, InvalidInput, NotFound, PolicyDenied, Upstream
from .git import Git
from .scanners import extract_tree
from .secret_scan import scan_diff
from .storage import Storage, checked_id
from .workspaces import SHA, Workspaces

MAX_DIFF_BYTES = 1024 * 1024
MAX_STATUS_FILES = 5000
MAX_STATUS_BYTES = 8 * 1024 * 1024
MAX_IGNORED = 10_000  # ignored entries a fresh suite removes (directories count once)
QUOTE = ["-c", "core.quotepath=false"]
MAX_COMMIT_FILE_BYTES = 10 * 1024 * 1024
MAX_STAGED_DIFF_BYTES = 32 * 1024 * 1024
MAX_EXPORT_BYTES = 512 * 1024 * 1024  # M5c: the tar of HEAD a scan reads
MAX_LISTING_BYTES = 64 * 1024 * 1024
COMMIT_EMAIL = "aether-bot@users.noreply.aether.local"
# git reads trailer keys case-insensitively: an agent's message may not carry any Aether-* trailer line.
FORGED_TRAILER = re.compile(r"^\s*aether-[a-z-]+\s*:", re.IGNORECASE | re.MULTILINE)


# IN-149: an added line that is a git conflict marker (<<<<<<< ours, =======, >>>>>>> theirs).
CONFLICT_MARKER = re.compile(rb"^(?:<{7}(?: |$)|={7}$|>{7}(?: |$))", re.MULTILINE)


def _has_marker(path: Path) -> bool:
    try:
        return path.is_file() and not path.is_symlink() and bool(CONFLICT_MARKER.search(path.read_bytes()))
    except OSError:
        return False


class WorkspaceGit:
    def __init__(
        self,
        storage: Storage,
        git: Git,
        workspaces: Workspaces,
        *,
        gitleaks: str | None = None,
        max_file_bytes: int = MAX_COMMIT_FILE_BYTES,
        commit_email: str = COMMIT_EMAIL,
    ) -> None:
        self.storage = storage
        self.git = git
        self.workspaces = workspaces
        self.gitleaks = gitleaks
        self.max_file_bytes = max_file_bytes
        self.commit_email = commit_email
        self._commit_locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)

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

    async def ignored(self, workspace_id: str) -> list[str]:
        """The gitignored paths of the worktree (an ignored directory is one entry, ending in `/`), which a fresh
        suite removes (M3d, I3). Paths come back as git prints them, relative to the worktree root."""
        wid = checked_id(workspace_id, "workspaceId")
        data, cut = await self.git.capped(
            [*self.tree_args(wid), "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
            cwd=self._root(wid),
            max_bytes=MAX_STATUS_BYTES,
        )
        paths = [p.decode("utf-8", "surrogateescape") for p in data.split(b"\0") if p]
        if cut or len(paths) > MAX_IGNORED:
            raise Conflict(f"more than {MAX_IGNORED} ignored paths: clean the worktree before a fresh suite")
        return paths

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
        merging = await self.merge_conflicts(wid)
        return GitStatusResult.model_validate(
            {
                **({"mergeConflicts": merging} if merging is not None else {}),
                "branch": branch,
                "headSha": head,
                "baseSha": base,
                "ahead": ahead,
                "dirty": bool(entries) or cut,
                "files": [{"path": p, "status": c} for c, p in entries[:MAX_STATUS_FILES]],
                "truncated": truncated,
            }
        )

    async def merge_conflicts(self, workspace_id: str) -> list[str] | None:
        """IN-149: the paths still unmerged while a merge is in progress; None when there is no merge."""
        wid = checked_id(workspace_id, "workspaceId")
        tree, root = self.tree_args(wid), self._root(wid)
        probe = await self.git.run([*tree, "rev-parse", "-q", "--verify", "MERGE_HEAD"], cwd=root, check=False)
        if probe.returncode != 0:
            return None
        listed = await self.git.run([*tree, "diff", "--name-only", "--diff-filter=U"], cwd=root, check=False)
        return [p for p in listed.stdout.splitlines() if p][:50]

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

    async def exists(self, workspace_id: str, commit: str, path: str) -> bool:
        """Whether `path` is a file in `commit`'s tree (IN-131: a committed manifest or lockfile). A git failure
        raises: it never reads as "not there", which would skip an install."""
        out = await self._out(checked_id(workspace_id, "workspaceId"), "ls-tree", "-z", commit, "--", path)
        for entry in (e for e in out.split("\0") if e):
            meta, _, name = entry.partition("\t")
            if name == path and meta.split(" ")[1] == "blob":
                return True
        return False

    async def show(self, workspace_id: str, commit: str, path: str, *, max_bytes: int = 1024 * 1024) -> bytes | None:
        """A file's content at a commit, or None when it does not exist there (bounded)."""
        wid = checked_id(workspace_id, "workspaceId")
        tree = self.tree_args(wid)
        probe = await self.git.run([*tree, "cat-file", "-e", f"{commit}:{path}"], cwd=self._root(wid), check=False)
        if probe.returncode != 0:
            return None
        data, cut = await self.git.capped(
            [*tree, "cat-file", "blob", f"{commit}:{path}"], cwd=self._root(wid), max_bytes=max_bytes
        )
        return None if cut else data

    async def export_head(self, workspace_id: str, dest: Path) -> str:
        """M5c (IN-101): writes HEAD's regular files under `dest` for the scanners and returns the commit. `git
        archive` does the bulk; every blob `ls-tree` lists that the archive left out (an in-tree `export-ignore`) is
        then written from the object store, so a branch cannot hide a file from a scan. Symlinks and gitlinks are
        never written; untracked and ignored files are not in HEAD."""
        wid = checked_id(workspace_id, "workspaceId")
        tree, root = self.tree_args(wid), self._root(wid)
        head = await self.head(wid)
        listing, cut = await self.git.capped(
            [*tree, "ls-tree", "-r", "-z", "--full-tree", head], cwd=root, max_bytes=MAX_LISTING_BYTES
        )
        if cut:
            raise Upstream("the tree has too many files to scan")
        blobs: dict[str, str] = {}
        for entry in listing.split(b"\0"):
            if not entry:
                continue
            meta, _, raw_path = entry.partition(b"\t")
            mode, kind, sha = meta.decode().split()
            if kind == "blob" and mode in ("100644", "100755"):
                blobs[raw_path.decode("utf-8", "surrogateescape")] = sha
        data, cut = await self.git.capped(
            [*tree, "archive", "--format=tar", head], cwd=root, timeout_s=300, max_bytes=MAX_EXPORT_BYTES
        )
        if cut:
            raise Upstream(f"the tree is over {MAX_EXPORT_BYTES} bytes, too large to scan")
        await asyncio.to_thread(extract_tree, data, dest)
        for path in await asyncio.to_thread(_missing_blobs, dest, list(blobs)):
            blob, cut = await self.git.capped(
                [*tree, "cat-file", "blob", blobs[path]], cwd=root, max_bytes=self.max_file_bytes
            )
            if not cut:  # over the commit size limit: no agent commit can hold such a file
                await asyncio.to_thread(_write_into, dest, path, blob)
        return head

    # --- commit -----------------------------------------------------------------------------------------------------

    async def commit(
        self, workspace_id: str, *, message: str, paths: list[str] | None, task: str, run_id: str, agent: str
    ) -> str:
        """Stages `paths` (default: every change), refuses the commit on any pre-commit check or secret finding
        (leaving nothing staged), else commits with the Aether-* trailers and the agent's identity. Returns HEAD."""
        wid = checked_id(workspace_id, "workspaceId")
        if "\0" in message or FORGED_TRAILER.search(message):
            raise InvalidInput("the message may not contain NUL or Aether-* trailer lines; the executor adds them")
        specs = [f":(literal){_checked_path(p)}" for p in paths] if paths else ["."]
        tree = self.tree_args(wid)
        root = self._root(wid)
        async with self._commit_locks[wid]:
            # IN-149: before staging (a reset would end the merge): an unmerged file still holding a marker refuses it.
            unmerged = await self.merge_conflicts(wid) or []
            marked = [p for p in unmerged if _has_marker(root / p)]
            if marked:
                raise Conflict(f"conflict markers remain in {', '.join(marked)}: resolve every conflict first")
            # `add` checks gitlinks already in the index for changes, which runs their config: leave them out.
            gitlinks = await self._gitlinks(tree, root)
            excludes = [f":(exclude,literal){p}" for p in gitlinks]
            await self.git.run([*tree, "add", "-A", "--", *specs, *excludes], cwd=root)
            try:
                entries = await self._staged(tree, root)
                if not entries:
                    raise Conflict("nothing to commit")
                check_staged(entries, max_file_bytes=self.max_file_bytes)
                diff, cut = await self.git.capped(
                    [*tree, "diff", "--cached", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "-U0"],
                    cwd=root,
                    max_bytes=MAX_STAGED_DIFF_BYTES,
                )
                if cut:
                    raise PolicyDenied("the staged diff is too large to scan for secrets", reason="FILE_TOO_LARGE")
                findings = await scan_diff(diff, gitleaks=self.gitleaks)
                if findings:
                    raise PolicyDenied(
                        "secrets in the staged changes: " + "; ".join(findings[:10]), reason="SECRET_DETECTED"
                    )
            except BaseException:
                await self.git.run([*tree, "reset", "-q"], cwd=root, check=False)
                raise
            text = f"{message.rstrip()}\n\nAether-Task: {task}\nAether-Run: {run_id}\nAether-Agent: {agent}\n"
            identity = ["-c", f"user.name=Aether {agent}", "-c", f"user.email={self.commit_email}"]
            await self.git.run(
                [
                    *identity,
                    "-c",
                    "commit.gpgsign=false",
                    *tree,
                    "commit",
                    "--no-verify",
                    "--cleanup=strip",
                    "-q",
                    "-F",
                    "-",
                ],
                cwd=root,
                stdin=text,
            )
            return await self.head(wid)

    async def _gitlinks(self, tree: list[str], root: Path) -> list[str]:
        raw, cut = await self.git.capped([*tree, "ls-files", "-s", "-z"], cwd=root, max_bytes=MAX_STATUS_BYTES)
        if cut:
            raise PolicyDenied("too many files in the index for one commit", reason="FILE_TOO_LARGE")
        links = []
        for entry in raw.split(b"\0"):
            meta, _, path = entry.partition(b"\t")
            if meta.startswith(b"160000 "):
                links.append(path.decode("utf-8", "replace"))
        return links

    async def _staged(self, tree: list[str], root: Path) -> list[StagedEntry]:
        raw, cut = await self.git.capped(
            [*tree, "diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev"],
            cwd=root,
            max_bytes=MAX_STATUS_BYTES,
        )
        if cut:
            raise PolicyDenied("too many staged changes for one commit", reason="FILE_TOO_LARGE")
        fields = raw.split(b"\0")
        staged: list[tuple[str, str, str, bool]] = []  # path, mode, blob sha, deleted
        for i in range(0, len(fields) - 1, 2):
            meta = fields[i].decode("ascii", "replace").lstrip(":").split()
            if len(meta) < 5:
                continue
            staged.append((fields[i + 1].decode("utf-8", "replace"), meta[1], meta[3], meta[4].startswith("D")))
        live = [sha for _, _, sha, deleted in staged if not deleted]
        sizes: dict[str, int] = {}
        if live:
            batch = await self.git.run([*tree, "cat-file", "--batch-check"], cwd=root, stdin="\n".join(live) + "\n")
            for line in batch.stdout.splitlines():
                parts = line.split()
                if len(parts) == 3 and parts[2].isdigit():
                    sizes[parts[0]] = int(parts[2])
        entries: list[StagedEntry] = []
        for path, mode, sha, deleted in staged:
            target = None
            if mode == "120000" and not deleted:
                target = (await self.git.run([*tree, "cat-file", "blob", sha], cwd=root)).stdout
            entries.append(StagedEntry(path, mode, 0 if deleted else sizes.get(sha, 0), target, deleted))
        return entries


def _missing_blobs(dest: Path, paths: list[str]) -> list[str]:
    base = dest.resolve()
    return [p for p in paths if (dest / p).resolve().is_relative_to(base) and not (dest / p).resolve().is_file()]


def _write_into(dest: Path, path: str, data: bytes) -> None:
    target = (dest / path).resolve()
    if target.is_relative_to(dest.resolve()):
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)


def _checked_path(path: str) -> str:
    parts = path.split("/")
    if not path or path.startswith("/") or "\\" in path or ":" in path or any(p in ("", ".", "..") for p in parts):
        raise InvalidInput(f"{path!r} is not a relative path inside the workspace")
    if ".git" in parts:
        raise PolicyDenied(f"{path}: changes under .git are not committed", reason="GIT_PATH")
    return path
