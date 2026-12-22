"""Signed evidence (doc 11 §8, doc 07 §6, doc 13 TH6).

A TestRunRecord is signed with HMAC-SHA256 over its canonical JSON (keys sorted, no whitespace, UTF-8, members whose
value is None dropped), without the executorSignature member. The control plane computes the same bytes with
`canonicalJson` from @aether/contracts; the shared vector in packages/contracts/fixtures/evidence-signature.json
keeps the two in step.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

import httpx

from .command_policy import PHASE_TIMEOUTS, Decision
from .errors import InstallFailed, Upstream

if TYPE_CHECKING:
    from aether_contracts import ExecutionProfile
    from aether_contracts.models import ExecutionSuite

    from .artifacts import ArtifactStore
    from .sandbox import SandboxManager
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


def scripts_changed(base_json: bytes | None, head_json: bytes | None) -> bool:
    """Whether the root package.json scripts differ between the workspace's base and HEAD (a suite such as `npm
    test` runs a script the branch can rewrite: reviewers must see that)."""
    from .command_policy import scripts_of

    def scripts(data: bytes | None) -> dict[str, str] | None:
        return None if data is None else scripts_of(data)

    return scripts(base_json) != scripts(head_json)


class EvidenceClient:
    """Registers signed evidence with the control plane (doc 09 internal /evidence/test-runs)."""

    def __init__(self, http: httpx.AsyncClient, service_token: str) -> None:
        self.http = http
        self.service_token = service_token

    async def post_test_run(self, record: dict[str, Any]) -> None:
        try:
            resp = await self.http.post(
                "/internal/v1/evidence/test-runs",
                json=record,
                headers={"Authorization": f"Bearer {self.service_token}"},
            )
        except httpx.HTTPError as exc:
            raise Upstream(f"the control plane did not take the test run: {exc}") from exc
        if resp.status_code not in (200, 201):
            raise Upstream(f"the control plane refused the test run ({resp.status_code}): {resp.text[:300]}")


RM_BATCH = 200


async def _fresh_tree(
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
    if profile.install is None:
        return
    install = Decision(
        argv=[a.root for a in profile.install.argv], timeout_s=PHASE_TIMEOUTS["install"], shell_text=None
    )
    result = await sandbox.run(
        workspace_id, run_id, install, phase="install", cwd=None, profile=profile, project_id=project_id, active=active
    )
    if result.exit_code != 0 or result.timed_out:
        raise InstallFailed(
            f"the profile's install failed (exit {result.exit_code}{', timed out' if result.timed_out else ''}); "
            f"stdout artifact {result.artifacts.stdout}"
        )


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
        await _fresh_tree(git, sandbox, workspace_id, run_id, profile, project_id, active)
    argv = [a.root for a in suite.argv]
    decision = Decision(argv=argv, timeout_s=suite.timeout_sec or PHASE_TIMEOUTS["test"], shell_text=None)
    started = datetime.now(UTC)
    result = await sandbox.run(
        workspace_id, run_id, decision, phase="test", cwd=None, profile=profile, project_id=project_id, active=active
    )
    head1, dirty1 = await git.head(workspace_id), await git.is_dirty(workspace_id)
    changed = scripts_changed(
        await git.show(workspace_id, base, "package.json"), await git.show(workspace_id, head0, "package.json")
    )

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
        "dirty": dirty0 or dirty1 or head0 != head1,
        "scriptsChanged": changed,
        "freshInstall": fresh,
        "artifacts": {"stdout": ref(str(result.artifacts.stdout)), "stderr": ref(str(result.artifacts.stderr))},
    }
    record[SIGNATURE_FIELD] = sign(key, record)
    return record
