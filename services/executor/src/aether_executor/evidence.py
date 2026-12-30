"""Signed evidence (doc 11 §8, doc 07 §6, doc 13 TH6).

A TestRunRecord is signed with HMAC-SHA256 over its canonical JSON (keys sorted, no whitespace, UTF-8, members whose
value is None dropped), without the executorSignature member. The control plane computes the same bytes with
`canonicalJson` from @aether/contracts; the shared vector in packages/contracts/fixtures/evidence-signature.json
keeps the two in step.
"""

from __future__ import annotations

import fnmatch
import hashlib
import hmac
import json
import logging
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

import httpx

from .command_policy import PHASE_TIMEOUTS, Decision, install_commands, install_inputs
from .errors import InstallFailed, InvalidInput, Upstream
from .redact import redact

if TYPE_CHECKING:
    from aether_contracts import ExecutionProfile
    from aether_contracts.models import ExecutionSuite

    from .artifacts import ArtifactStore
    from .sandbox import SandboxManager
    from .scanners import ScanOutcome
    from .workspace_git import WorkspaceGit

SIGNATURE_FIELD = "executorSignature"


def _drop_none(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _drop_none(v) for k, v in value.items() if v is not None}
    if isinstance(value, list):
        return [_drop_none(v) for v in value]
    return value


def canonical_json(value: Any) -> bytes:
    return json.dumps(_drop_none(value), sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sign(key: bytes, record: dict[str, Any]) -> str:
    unsigned = {k: v for k, v in record.items() if k != SIGNATURE_FIELD}
    return hmac.new(key, canonical_json(unsigned), hashlib.sha256).hexdigest()


# npm runs these root scripts on its own during an install (`npm ci`), whatever the suite is.
LIFECYCLE_SCRIPTS = ("preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare")
SCRIPT_RUNNERS = {"npm", "pnpm", "yarn"}
NPM_RUN = {"run", "run-script", "rum", "urn"}
NPM_DIRECT = {"test": "test", "t": "test", "tst": "test", "start": "start", "stop": "stop", "restart": "restart"}
TOKEN = re.compile(r"[A-Za-z0-9_:.*@/-]+")


WORKSPACE_FLAGS = ("--workspaces", "--workspace", "-ws", "-w")


def _workspaces_only(args: list[str]) -> bool:
    """`npm run X --workspaces` / `-w <name>` without `--include-workspace-root` (`-iwr`) leaves the root's X alone."""
    flagged = any(a in WORKSPACE_FLAGS or a.startswith(("--workspace=", "--workspaces=", "-w=")) for a in args)
    root = any(a in ("--include-workspace-root", "-iwr") or a.startswith("--include-workspace-root=") for a in args)
    return flagged and not root


def _entry_scripts(argv: list[str]) -> set[str]:
    """The root scripts a suite command names (`npm test`, `npm run lint`, `pnpm lint`, `yarn test`)."""
    if not argv or argv[0] not in SCRIPT_RUNNERS:
        return set()
    if argv[0] == "npm" and _workspaces_only(argv[1:]):
        return set()  # IN-154: npm runs the script in the workspaces, not the root's
    args = [a for a in argv[1:] if not a.startswith("-")]
    if not args:
        return set()
    if args[0] in NPM_RUN:
        return {args[1]} if len(args) > 1 else set()
    if args[0] in NPM_DIRECT:
        return {NPM_DIRECT[args[0]]}
    return set() if argv[0] == "npm" else {args[0]}  # pnpm and yarn run a script by its bare name


def _reached(entry: set[str], names: set[str], bodies: list[dict[str, str]]) -> set[str]:
    """The entry scripts, their pre/post hooks, and every script a reached body names (a glob such as `check:*`
    names all it matches), on either side of the change."""
    seen: set[str] = set()
    todo = [*entry, *LIFECYCLE_SCRIPTS]
    while todo:
        name = todo.pop()
        if name in seen:
            continue
        seen.add(name)
        todo += [hook for hook in (f"pre{name}", f"post{name}") if hook in names]
        for scripts in bodies:
            for token in TOKEN.findall(scripts.get(name, "")):
                todo += [n for n in names if n == token or ("*" in token and fnmatch.fnmatchcase(n, token))]
    return seen


def scripts_changed(base_json: bytes | None, head_json: bytes | None, argv: list[str] | None = None) -> bool:
    """Whether the root package.json scripts a suite runs differ between the workspace's base and HEAD (a suite such
    as `npm test` runs a script the branch can rewrite: reviewers must see that). With the suite's `argv` (IN-151, PO
    decision 2026-12-29), only the scripts it reaches count: the one it names, their pre/post hooks, scripts they
    call, and npm's install lifecycle scripts; a new `build` script leaves `npm test` evidence standing. Without
    `argv`, any change to the scripts counts."""
    from .command_policy import scripts_of

    if base_json is None:
        return False  # IN-135: nothing to change from; a first package.json is scripts_created
    base, head = scripts_of(base_json), (scripts_of(head_json) if head_json is not None else {})
    if argv is None:
        return base != head
    names = set(base) | set(head)
    return any(base.get(n) != head.get(n) for n in _reached(_entry_scripts(argv), names, [base, head]))


def scripts_created(base_json: bytes | None, head_json: bytes | None) -> bool:
    """IN-135: the base has no package.json and HEAD's defines scripts (a new repository's first manifest)."""
    from .command_policy import scripts_of

    return base_json is None and head_json is not None and bool(scripts_of(head_json))


class EvidenceClient:
    """Registers signed evidence with the control plane (doc 09 internal /evidence/test-runs)."""

    def __init__(self, http: httpx.AsyncClient, service_token: str) -> None:
        self.http = http
        self.service_token = service_token

    async def post_test_run(self, record: dict[str, Any]) -> None:
        await self._post("/internal/v1/evidence/test-runs", record, "test run")

    async def post_scanner_run(self, record: dict[str, Any]) -> None:
        await self._post("/internal/v1/evidence/scanner-runs", record, "scanner run")

    async def _post(self, path: str, record: dict[str, Any], what: str) -> None:
        try:
            resp = await self.http.post(path, json=record, headers={"Authorization": f"Bearer {self.service_token}"})
        except httpx.HTTPError as exc:
            raise Upstream(f"the control plane did not take the {what}: {exc}") from exc
        if resp.status_code not in (200, 201):
            raise Upstream(f"the control plane refused the {what} ({resp.status_code}): {resp.text[:300]}")


def artifact_ref(artifacts: ArtifactStore, sha: str) -> dict[str, Any]:
    """Where the store really holds an artifact (review I2: a file is reused from the month it was first written)."""
    path = artifacts.path(sha)
    if path is None:
        raise Upstream(f"artifact {sha} is missing from the store")
    return {
        "sha256": sha,
        "sizeBytes": path.stat().st_size,
        "storagePath": path.relative_to(artifacts.root.parent).as_posix(),
    }


def scanner_run_record(
    outcome: ScanOutcome, *, workspace_id: str, run_id: str, head_sha: str, artifacts: ArtifactStore, key: bytes
) -> dict[str, Any]:
    """M5c (IN-101): one scanner's run on the committed HEAD tree, signed like a TestRunRecord."""
    record: dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "workspaceId": workspace_id,
        "runId": run_id,
        "headSha": head_sha,
        "scanner": outcome.scanner,
        "version": outcome.version,
        "startedAt": outcome.started_at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "durationMs": outcome.duration_ms,
        "exitCode": outcome.exit_code,
        "status": outcome.status,
        "findings": outcome.findings,
        "artifacts": {"report": artifact_ref(artifacts, artifacts.put(outcome.report))},
    }
    signed: dict[str, Any] = _drop_none(record)
    signed[SIGNATURE_FIELD] = sign(key, signed)
    return signed


log = logging.getLogger(__name__)

RM_BATCH = 200


async def _fresh_tree(
    base: str,
    git: WorkspaceGit,
    sandbox: SandboxManager,
    workspace_id: str,
    run_id: str,
    profile: ExecutionProfile,
    project_id: str,
    active: Callable[[], bool],
) -> None:
    """Removes the ignored paths in the sandbox (never host-side: sandbox code may have planted symlinks), as
    `./`-prefixed operands after `--`, then runs the profile's install, all in a new container. Failures stop the
    suite."""
    await sandbox.reset_workspace(workspace_id)  # no process left by an earlier exec survives into the suite
    paths = ["./" + p.rstrip("/") for p in await git.ignored(workspace_id)]
    for i in range(0, len(paths), RM_BATCH):
        rm = Decision(
            argv=["rm", "-rf", "--", *paths[i : i + RM_BATCH]], timeout_s=PHASE_TIMEOUTS["test"], shell_text=None
        )
        result = await sandbox.run(
            workspace_id, run_id, rm, phase="test", cwd=None, profile=profile, project_id=project_id, active=active
        )
        if result.exit_code != 0:
            raise Upstream(f"removing the ignored files failed (exit {result.exit_code})")
    for argv in install_commands(profile):  # IN-126: every install command, in order; the first failure stops it
        inputs = install_inputs(argv)
        if inputs is not None and not await _committed_any(git, workspace_id, ("HEAD", base), inputs):
            log.info(
                "fresh suite: nothing to install for `%s`: none of %s is committed (IN-131)", " ".join(argv), inputs
            )
            continue
        install = Decision(argv=argv, timeout_s=PHASE_TIMEOUTS["install"], shell_text=None)
        result = await sandbox.run(
            workspace_id,
            run_id,
            install,
            phase="install",
            cwd=None,
            profile=profile,
            project_id=project_id,
            active=active,
        )
        if result.exit_code != 0 or result.timed_out:
            raise InstallFailed(
                f"the profile's install `{' '.join(argv)}` failed (exit {result.exit_code}"
                f"{', timed out' if result.timed_out else ''}); stdout artifact {result.artifacts.stdout}"
            )


async def _committed_any(git: WorkspaceGit, workspace_id: str, commits: tuple[str, ...], paths: list[str]) -> bool:
    """IN-131: whether any of `paths` is in any of `commits`. The base counts too, so deleting a manifest or lockfile
    the repository had never turns its install off."""
    for commit in commits:
        for path in paths:
            if await git.exists(workspace_id, commit, path):
                return True
    return False


@dataclass(frozen=True)
class SuiteResult:
    exit_code: int
    timed_out: bool
    duration_ms: int
    stdout: str  # artifact sha256
    stderr: str


FILE_CHECK = "file-check"
FILE_CHECK_IMAGE = "none (read from the git object store)"


def checked_repo_path(path: str) -> str:
    """IN-160: a file path inside the tree, as git names it in `<commit>:<path>`. Anything git would read as a revision
    expression or an escape from the tree is refused rather than resolved."""
    parts = path.split("/")
    if (
        not path
        or path.startswith("/")
        or "\\" in path
        or ":" in path
        or "\x00" in path
        or any(p in ("", ".", "..") for p in parts)
    ):
        raise InvalidInput(f"fileCheck.path {path!r} must be a relative path inside the repository")
    return path


def file_check_lines(data: bytes, contains: str) -> tuple[int, bytes]:
    """IN-160: exit 0 and the matching lines (numbered, tokens masked) when a line contains the text, else exit 1."""
    needle = contains.encode()
    hits = [b"%d:%s\n" % (i, line.rstrip(b"\r")) for i, line in enumerate(data.split(b"\n"), 1) if needle in line]
    if not hits:
        return 1, f"no line contains {contains!r}\n".encode()
    return 0, redact(b"".join(hits))


async def file_check_record(
    *,
    git: WorkspaceGit,
    artifacts: ArtifactStore,
    workspace_id: str,
    run_id: str,
    path: str,
    contains: str,
    key: bytes,
) -> dict[str, Any]:
    """IN-160: the built-in `file-check` suite. The committed HEAD's copy of `path` is read from the object store (no
    sandbox, nothing installed or run), so the record shows what the branch says, never an uncommitted edit."""
    path = checked_repo_path(path)
    head0, dirty0 = await git.head(workspace_id), await git.is_dirty(workspace_id)
    started = datetime.now(UTC)
    data = await git.show(workspace_id, head0, path)
    if data is None:
        code, out = 1, f"{path} is not in {head0} (or is larger than 1 MiB)\n".encode()
    else:
        code, out = file_check_lines(data, contains)
    head1, dirty1 = await git.head(workspace_id), await git.is_dirty(workspace_id)
    duration = int((datetime.now(UTC) - started).total_seconds() * 1000)
    record: dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "workspaceId": workspace_id,
        "runId": run_id,
        "headSha": head0,
        "suite": FILE_CHECK,
        "argv": [FILE_CHECK, path, "--contains", contains],
        "sandboxImage": FILE_CHECK_IMAGE,
        "startedAt": started.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "durationMs": max(0, duration),
        "exitCode": code,
        "timedOut": False,
        "dirty": dirty0 or dirty1 or head0 != head1,
        "scriptsChanged": False,
        "scriptsCreated": False,
        "freshInstall": False,
        "artifacts": {
            "stdout": _artifact_ref(artifacts, artifacts.put(out)),
            "stderr": _artifact_ref(artifacts, artifacts.put(b"")),
        },
    }
    record[SIGNATURE_FIELD] = sign(key, record)
    return record


def _artifact_ref(artifacts: ArtifactStore, sha: str) -> dict[str, Any]:
    path = artifacts.path(sha)
    if path is None:
        raise Upstream(f"artifact {sha} is missing from the store")
    return {
        "sha256": sha,
        "sizeBytes": path.stat().st_size,
        "storagePath": path.relative_to(artifacts.root.parent).as_posix(),
    }


async def run_suite_record(
    *,
    git: WorkspaceGit,
    sandbox: SandboxManager,
    artifacts: ArtifactStore,
    workspace_id: str,
    run_id: str,
    suite_name: str,
    suite: ExecutionSuite,
    profile: ExecutionProfile,
    base: str,
    project_id: str,
    key: bytes,
    active: Callable[[], bool] = lambda: True,
    fresh: bool = True,
) -> dict[str, Any]:
    """doc 11 §8: runs the profile's suite in the sandbox, bracketed by head and dirty checks, and returns the signed
    TestRunRecord. The head is read before and after: a commit or an uncommitted change on either side marks it
    dirty. `fresh` (M3d, I3) first removes every gitignored path inside the sandbox and runs the profile's install,
    so ignored files an agent changed (node_modules, build output) cannot shape the result."""
    head0, dirty0 = await git.head(workspace_id), await git.is_dirty(workspace_id)
    if fresh:
        await _fresh_tree(base, git, sandbox, workspace_id, run_id, profile, project_id, active)
    argv = [a.root for a in suite.argv]
    decision = Decision(argv=argv, timeout_s=suite.timeout_sec or PHASE_TIMEOUTS["test"], shell_text=None)
    started = datetime.now(UTC)
    requires = getattr(suite.requires, "root", suite.requires)
    # IN-148: the suite applies to a file this head does not have; nothing to run, and the record says so.
    not_applicable = bool(requires) and await git.show(workspace_id, head0, str(requires)) is None
    if not_applicable:
        note = f"not applicable: {requires} is not in {head0}, so `{' '.join(argv)}` was not run\n".encode()
        result = SuiteResult(0, False, 0, artifacts.put(note), artifacts.put(b""))
    else:
        ran = await sandbox.run(
            workspace_id,
            run_id,
            decision,
            phase="test",
            cwd=None,
            profile=profile,
            project_id=project_id,
            active=active,
        )
        result = SuiteResult(
            ran.exit_code, ran.timed_out, ran.duration_ms, str(ran.artifacts.stdout), str(ran.artifacts.stderr)
        )
    head1, dirty1 = await git.head(workspace_id), await git.is_dirty(workspace_id)
    base_manifest = await git.show(workspace_id, base, "package.json")
    head_manifest = await git.show(workspace_id, head0, "package.json")
    changed = scripts_changed(base_manifest, head_manifest, argv)
    created = scripts_created(base_manifest, head_manifest)

    def ref(sha: str) -> dict[str, Any]:
        # Review I2: the store reuses a file from whatever month it was first written; record where it really is.
        path = artifacts.path(sha)
        if path is None:
            raise Upstream(f"artifact {sha} is missing from the store")
        return {
            "sha256": sha,
            "sizeBytes": path.stat().st_size,
            "storagePath": path.relative_to(artifacts.root.parent).as_posix(),
        }

    record: dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "workspaceId": workspace_id,
        "runId": run_id,
        "headSha": head0,
        "suite": suite_name,
        "argv": argv,
        "sandboxImage": sandbox.image_for(profile),
        "startedAt": started.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "durationMs": result.duration_ms,
        "exitCode": result.exit_code,
        "timedOut": result.timed_out,
        **({"notApplicable": True} if not_applicable else {}),
        "dirty": dirty0 or dirty1 or head0 != head1,
        "scriptsChanged": changed,
        "scriptsCreated": created,
        "freshInstall": fresh,
        "artifacts": {"stdout": ref(result.stdout), "stderr": ref(result.stderr)},
    }
    record[SIGNATURE_FIELD] = sign(key, record)
    return record
