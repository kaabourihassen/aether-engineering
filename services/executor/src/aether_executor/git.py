"""Host-side git (doc 11 §5, D-06). git never runs in a sandbox and never with hooks, fsmonitor or file:// transport.

Every command gets the hardening options and a scrubbed environment: no system or global config, no credential
prompts, a HOME inside the data root. Callers pass explicit --git-dir / --work-tree; nothing trusts a worktree's .git
file, which sandbox code could rewrite.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
from collections import defaultdict
from pathlib import Path

from .errors import Upstream
from .storage import Storage

HARDENING = [
    "-c",
    f"core.hooksPath={os.devnull}",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.file.allow=never",
    "-c",
    "credential.helper=",
    "-c",
    "submodule.recurse=false",
]
UPSTREAM_REFSPECS = ("+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*")


class Git:
    def __init__(self, storage: Storage, timeout: float = 120.0) -> None:
        self.storage = storage
        self.timeout = timeout
        exe = shutil.which("git")
        if not exe:
            raise RuntimeError("git is not installed")
        self.exe = exe
        self._locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)

    def lock(self, repository_id: str) -> asyncio.Lock:
        """One lock per repository: fetches and worktree changes on a mirror never interleave."""
        return self._locks[repository_id]

    def env(self) -> dict[str, str]:
        home = self.storage.tmp
        keep = {k: v for k, v in os.environ.items() if k in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "LANG")}
        return {
            **keep,
            "HOME": str(home),
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_ASKPASS": "",
            "SSH_ASKPASS": "",
        }

    async def run(
        self,
        argv: list[str],
        *,
        allow_file: bool = False,
        check: bool = True,
        timeout_s: float | None = None,
        cwd: Path | None = None,
        stdin: str | None = None,
    ) -> subprocess.CompletedProcess[str]:
        cmd = [self.exe, *HARDENING, *(["-c", "protocol.file.allow=always"] if allow_file else []), *argv]
        try:
            raw = await asyncio.to_thread(
                subprocess.run,  # argv only, never a shell; bytes in and out, so no newline translation
                cmd,
                capture_output=True,
                env=self.env(),
                timeout=timeout_s or self.timeout,
                check=False,
                cwd=cwd,
                input=stdin.encode("utf-8") if stdin is not None else None,
            )
        except subprocess.TimeoutExpired as exc:
            raise Upstream(f"git {argv[0] if argv else ''} timed out") from exc
        proc = subprocess.CompletedProcess(
            raw.args, raw.returncode, raw.stdout.decode("utf-8", "replace"), raw.stderr.decode("utf-8", "replace")
        )
        if check and proc.returncode != 0:
            raise Upstream(f"git failed ({proc.returncode}): {proc.stderr.strip()[-500:]}")
        return proc

    async def mirror_fetch(self, repository_id: str, source: str, *, allow_file: bool) -> Path:
        """Creates the repository's bare mirror on first use (atomically), then fetches.

        The caller holds lock(repository_id). Upstream branches land in refs/remotes/origin/*, so `fetch --prune`
        never touches the task branches in refs/heads.
        """
        mirror = self.storage.mirror(repository_id)
        if not mirror.exists():
            staging = self.storage.tmp / f"{repository_id}-{os.urandom(6).hex()}.git"
            try:
                await self.run(["init", "--bare", "--quiet", str(staging)])
                await self.run([f"--git-dir={staging}", "remote", "add", "origin", source])
                await self.run(
                    [f"--git-dir={staging}", "config", "--replace-all", "remote.origin.fetch", UPSTREAM_REFSPECS[0]]
                )
                await self.run([f"--git-dir={staging}", "config", "--add", "remote.origin.fetch", UPSTREAM_REFSPECS[1]])
                await self._fetch(staging, allow_file=allow_file)
                await asyncio.to_thread(os.replace, staging, mirror)
            finally:
                if staging.exists():
                    await asyncio.to_thread(shutil.rmtree, staging, True)
        else:
            await self.run([f"--git-dir={mirror}", "remote", "set-url", "origin", source])
            await self._fetch(mirror, allow_file=allow_file)
        return mirror

    async def _fetch(self, git_dir: Path, *, allow_file: bool) -> None:
        await self.run(
            [f"--git-dir={git_dir}", "fetch", "--prune", "--no-recurse-submodules", "--quiet", "origin"],
            allow_file=allow_file,
            timeout_s=600,
        )

    def admin_dir(self, workspace_id: str) -> Path | None:
        """The worktree's admin directory inside its mirror (trusted executor state), found without reading the
        worktree's own .git file."""
        found = [p for p in self.storage.mirrors.glob(f"*.git/worktrees/{workspace_id}") if p.is_dir()]
        return found[0] if found else None

    def worktree(self, repository_id: str, workspace_id: str) -> list[str]:
        """The argv prefix of a git command on one workspace: its admin dir in the mirror and its work tree."""
        mirror = self.storage.mirror(repository_id)
        return [
            f"--git-dir={mirror / 'worktrees' / workspace_id}",
            f"--work-tree={self.storage.workspace(workspace_id)}",
        ]
