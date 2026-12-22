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
import tempfile
import threading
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
    # A nested repository's own config (filters, fsmonitor) runs when git checks a submodule for changes: never do.
    "-c",
    "diff.ignoreSubmodules=all",
]
UPSTREAM_REFSPECS = ("+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*")
# IN-78: GitHub's installation-token convention. The helper reads the token from the environment of the one git
# process that needs it (never argv, a file or the executor's own environment); HARDENING's empty helper resets the
# list first, so no other helper is ever asked.
TOKEN_ENV = "AETHER_GIT_TOKEN"  # noqa: S105 (the variable name, not a secret)
CREDENTIAL_HELPER = f'!f() {{ echo username=x-access-token; echo "password=${TOKEN_ENV}"; }}; f'


def without_token(text: str, token: str | None) -> str:
    return text.replace(token, "[REDACTED]") if token else text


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
        token: str | None = None,
    ) -> subprocess.CompletedProcess[str]:
        auth = ["-c", f"credential.helper={CREDENTIAL_HELPER}"] if token else []
        cmd = [self.exe, *HARDENING, *auth, *(["-c", "protocol.file.allow=always"] if allow_file else []), *argv]
        env = self.env() | ({TOKEN_ENV: token} if token else {})
        try:
            raw = await asyncio.to_thread(
                subprocess.run,  # argv only, never a shell; bytes in and out, so no newline translation
                cmd,
                capture_output=True,
                env=env,
                timeout=timeout_s or self.timeout,
                check=False,
                cwd=cwd,
                input=stdin.encode("utf-8") if stdin is not None else None,
            )
        except subprocess.TimeoutExpired as exc:
            raise Upstream(f"git {argv[0] if argv else ''} timed out") from exc
        proc = subprocess.CompletedProcess(
            raw.args,
            raw.returncode,
            without_token(raw.stdout.decode("utf-8", "replace"), token),
            without_token(raw.stderr.decode("utf-8", "replace"), token),
        )
        if check and proc.returncode != 0:
            raise Upstream(f"git failed ({proc.returncode}): {proc.stderr.strip()[-500:]}")
        return proc

    async def records(
        self,
        argv: list[str],
        *,
        cwd: Path,
        timeout_s: float,
        max_records: int,
        max_record_bytes: int,
    ) -> tuple[list[bytes], bool, int, str]:
        """Runs git and reads its newline-separated output incrementally, keeping at most `max_records` records of at
        most `max_record_bytes` each; the process is killed as soon as one more record arrives. Memory stays bounded
        whatever git prints. Returns (records, more, returncode, stderr tail)."""
        return await asyncio.to_thread(self._records, argv, cwd, timeout_s, max_records, max_record_bytes)

    def _records(
        self, argv: list[str], cwd: Path, timeout_s: float, max_records: int, max_record_bytes: int
    ) -> tuple[list[bytes], bool, int, str]:
        records: list[bytes] = []
        current = bytearray()
        more = False
        timed_out = threading.Event()
        with tempfile.TemporaryFile() as err:
            proc = subprocess.Popen(  # noqa: S603 (argv only, never a shell)
                [self.exe, *HARDENING, *argv], stdout=subprocess.PIPE, stderr=err, env=self.env(), cwd=cwd
            )

            def kill_on_timeout() -> None:
                timed_out.set()
                proc.kill()

            timer = threading.Timer(timeout_s, kill_on_timeout)
            timer.start()
            try:
                assert proc.stdout is not None
                while not more:
                    chunk = os.read(proc.stdout.fileno(), 64 * 1024)
                    if not chunk:
                        break
                    for i, piece in enumerate(chunk.split(b"\n")):
                        if i > 0:  # a newline ended the current record
                            if len(records) >= max_records:
                                more = True
                                break
                            records.append(bytes(current))
                            current.clear()
                        room = max_record_bytes - len(current)
                        if room > 0:
                            current += piece[:room]
                if more:
                    proc.kill()
                code = proc.wait()
            finally:
                timer.cancel()
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
            if timed_out.is_set():
                raise Upstream(f"git {argv[0] if argv else ''} timed out")
            err.seek(0, os.SEEK_END)
            err.seek(max(0, err.tell() - 500))
            tail = err.read().decode("utf-8", "replace")
        return records, more, (0 if more else code), tail

    async def capped(
        self, argv: list[str], *, cwd: Path | None = None, timeout_s: float = 60.0, max_bytes: int
    ) -> tuple[bytes, bool]:
        """Runs git and reads stdout incrementally, killing it once more than `max_bytes` arrived. Returns the first
        `max_bytes` and whether output was cut. A failure (non-zero exit, not because of the cut) is Upstream."""
        return await asyncio.to_thread(self._capped, argv, cwd, timeout_s, max_bytes)

    def _capped(self, argv: list[str], cwd: Path | None, timeout_s: float, max_bytes: int) -> tuple[bytes, bool]:
        out = bytearray()
        cut = False
        timed_out = threading.Event()
        with tempfile.TemporaryFile() as err:
            proc = subprocess.Popen(  # noqa: S603 (argv only, never a shell)
                [self.exe, *HARDENING, *argv], stdout=subprocess.PIPE, stderr=err, env=self.env(), cwd=cwd
            )

            def kill_on_timeout() -> None:
                timed_out.set()
                proc.kill()

            timer = threading.Timer(timeout_s, kill_on_timeout)
            timer.start()
            try:
                assert proc.stdout is not None
                while True:
                    chunk = os.read(proc.stdout.fileno(), 64 * 1024)
                    if not chunk:
                        break
                    out += chunk
                    if len(out) > max_bytes:
                        cut = True
                        proc.kill()
                        break
                code = proc.wait()
            finally:
                timer.cancel()
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
            if timed_out.is_set():
                raise Upstream(f"git {argv[0] if argv else ''} timed out")
            if not cut and code != 0:
                err.seek(0, os.SEEK_END)
                err.seek(max(0, err.tell() - 500))
                raise Upstream(f"git failed ({code}): {err.read().decode('utf-8', 'replace').strip()}")
        return bytes(out[:max_bytes]), cut

    async def mirror_fetch(
        self, repository_id: str, source: str, *, allow_file: bool, token: str | None = None
    ) -> Path:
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
                await self._fetch(staging, allow_file=allow_file, token=token)
                await asyncio.to_thread(os.replace, staging, mirror)
            finally:
                if staging.exists():
                    await asyncio.to_thread(shutil.rmtree, staging, True)
        else:
            await self.run([f"--git-dir={mirror}", "remote", "set-url", "origin", source])
            await self._fetch(mirror, allow_file=allow_file, token=token)
        return mirror

    async def _fetch(self, git_dir: Path, *, allow_file: bool, token: str | None = None) -> None:
        await self.run(
            [f"--git-dir={git_dir}", "fetch", "--prune", "--no-recurse-submodules", "--quiet", "origin"],
            allow_file=allow_file,
            timeout_s=600,
            token=token,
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
