"""Executor HTTP API (doc 09): /v1/admin for the control plane (service token), /v1/workspaces for the runtime
(run capability token). Every error is problem+json; every body is the contract model with unknown fields refused."""

from __future__ import annotations

import asyncio
import contextlib
import re
import tempfile
from collections import Counter
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated, Any

from aether_contracts import (
    ExecRequest,
    ExecutionProfile,
    FilesListRequest,
    FilesPatchRequest,
    FilesReadRequest,
    FilesSearchRequest,
    FilesWriteRequest,
    GitCommitRequest,
    GitDiffRequest,
    GitPushRequest,
    RunSuiteRequest,
    SecurityScanRequest,
    WorkspaceProvisionRequest,
    to_wire,
)
from fastapi import APIRouter, Depends, FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse

from .artifacts import ArtifactStore
from .auth import Capability, CapabilityVerifier, RevocationList, require, service_token_matches
from .command_policy import check, validate_profile
from .errors import ArtifactRecent, Conflict, Forbidden, InvalidInput, NotFound, ProblemError, Unauthenticated, Upstream
from .evidence import FILE_CHECK, EvidenceClient, file_check_record, run_suite_record, scanner_run_record
from .files import WorkspaceFiles
from .push import Pusher
from .sandbox import SandboxManager
from .scanners import ScannerSet, neutralise_suppressions, run_scanner
from .storage import Storage, checked_id
from .update_base import BaseUpdater, UpdateBaseRequest
from .workspace_git import WorkspaceGit
from .workspaces import ProvisionJobs, Workspaces

ARTIFACT_DELETE_MIN_AGE_S = 86_400  # M7b: bytes stored (again) within a day are kept (U-16 retention)

PROBLEM = "application/problem+json"


@dataclass
class ExecutorContext:
    storage: Storage
    workspaces: Workspaces
    files: WorkspaceFiles
    verifier: CapabilityVerifier
    revocations: RevocationList
    service_token: str
    sandbox: SandboxManager | None = None
    git_ws: WorkspaceGit | None = None
    evidence: EvidenceClient | None = None
    evidence_key: bytes | None = None
    scanners: ScannerSet | None = None  # M5c (IN-101)
    jobs: ProvisionJobs | None = None  # I-4a; built from `workspaces` when absent
    # Review C2: a suite runs alone. Mutating calls get 409 while one runs, and a suite gets 409 while any is in
    # flight, so the tree a record describes cannot be changed and restored under it. Single-threaded asyncio: the
    # check and the update below have no await between them.
    _suites: set[str] = field(default_factory=set)
    _mutations: Counter[str] = field(default_factory=Counter)

    @contextlib.asynccontextmanager
    async def mutation(self, workspace_id: str) -> AsyncIterator[None]:
        if workspace_id in self._suites:
            raise Conflict("a test suite is running in this workspace; retry when it has finished")
        self._mutations[workspace_id] += 1
        try:
            yield
        finally:
            self._mutations[workspace_id] -= 1
            if self._mutations[workspace_id] <= 0:
                del self._mutations[workspace_id]

    @contextlib.asynccontextmanager
    async def suite_running(self, workspace_id: str) -> AsyncIterator[None]:
        if workspace_id in self._suites or self._mutations.get(workspace_id):
            raise Conflict("the workspace is busy (a write, exec, commit or suite is in progress); retry")
        self._suites.add(workspace_id)
        try:
            yield
        finally:
            self._suites.discard(workspace_id)

    @contextlib.asynccontextmanager
    async def sandbox_paused(self, workspace_id: str) -> AsyncIterator[None]:
        """Host-side writes run with the workspace's sandboxes frozen (no symlink swaps under git apply)."""
        if self.sandbox is None:
            yield
            return
        async with self.sandbox.paused(workspace_id):
            yield


def _bearer(request: Request) -> str | None:
    header = request.headers.get("authorization", "")
    return header[7:].strip() if header.lower().startswith("bearer ") else None


def _ctx(request: Request) -> ExecutorContext:
    ctx: ExecutorContext = request.app.state.executor
    return ctx


async def _admin(request: Request) -> None:
    if not service_token_matches(_bearer(request), _ctx(request).service_token):
        raise Unauthenticated("Executor service token required")


async def _capability(request: Request) -> Capability:
    ctx = _ctx(request)
    token = _bearer(request)
    if not token or service_token_matches(token, ctx.service_token):
        raise Unauthenticated("Run capability token required")
    return await ctx.verifier.verify(token)


Cap = Annotated[Capability, Depends(_capability)]


def install(app: FastAPI, ctx: ExecutorContext) -> None:
    app.state.executor = ctx

    @app.exception_handler(ProblemError)
    async def problem(_: Request, exc: ProblemError) -> JSONResponse:
        return JSONResponse(exc.body(), status_code=exc.status, media_type=PROBLEM, headers=exc.headers)

    @app.exception_handler(RequestValidationError)
    async def invalid(_: Request, exc: RequestValidationError) -> JSONResponse:
        detail = (
            "; ".join(f"{'.'.join(str(p) for p in e['loc'][1:])}: {e['msg']}" for e in exc.errors()) or "invalid body"
        )
        return JSONResponse(InvalidInput(detail).body(), status_code=400, media_type=PROBLEM)

    def allowed(tool: str, cap: Capability, workspace_id: str) -> str:
        wid = checked_id(workspace_id, "workspaceId")
        require(cap, tool, wid, ctx.revocations)
        return wid

    adm = APIRouter(prefix="/v1/admin", dependencies=[Depends(_admin)])

    jobs = ctx.jobs or ProvisionJobs(ctx.workspaces)

    @adm.post("/workspaces", response_model=None)
    async def provision(body: WorkspaceProvisionRequest) -> dict[str, Any] | JSONResponse:
        """I-4a: 200 with the result once the worktree is ready, 202 while the job runs (POST again to poll)."""
        result = await jobs.submit(body)
        if result is None:
            return JSONResponse({"workspaceId": str(body.workspace_id), "status": "PROVISIONING"}, status_code=202)
        return to_wire(result)

    @adm.delete("/workspaces/{workspace_id}", status_code=204)
    async def teardown(workspace_id: str) -> Response:
        if ctx.sandbox is not None:
            # First the containers (they mount the worktree), then the worktree. A Docker outage fails the call and
            # the control plane retries, rather than leaving containers on a deleted worktree.
            await ctx.sandbox.remove_workspace(checked_id(workspace_id, "workspaceId"))
        await ctx.workspaces.teardown(workspace_id)
        return Response(status_code=204)

    @adm.put("/workspaces/{workspace_id}/execution-profile", status_code=204)
    async def replace_profile(workspace_id: str, body: ExecutionProfile) -> Response:
        """IN-136: the control plane pushes a repository's changed profile to its live workspaces."""
        validate_profile(body)
        await ctx.workspaces.replace_profile(workspace_id, body)
        return Response(status_code=204)

    @adm.get("/workspaces")
    async def listing() -> dict[str, Any]:
        return {"items": await ctx.workspaces.inventory()}

    @adm.get("/artifacts/{sha}", response_model=None)
    async def artifact(sha: str) -> FileResponse:
        """M6c: a stored artifact's bytes (redacted when stored), for the control plane's download route."""
        path = ArtifactStore(ctx.storage).path(sha)
        if path is None:
            raise NotFound("no artifact with this sha256")
        return FileResponse(path, media_type="application/octet-stream")

    @adm.delete("/artifacts/{sha}")
    async def delete_artifact(sha: str) -> Response:
        """M7b (U-16): the retention job removes an expired artifact's bytes (its row stays in the control plane)."""
        outcome = ArtifactStore(ctx.storage).delete(sha, min_age_s=ARTIFACT_DELETE_MIN_AGE_S)
        if outcome == "absent":
            raise NotFound("no artifact with this sha256")
        if outcome == "recent":
            raise ArtifactRecent("the artifact was stored again within a day; it is kept")
        return Response(status_code=204)

    ws = APIRouter(prefix="/v1/workspaces/{workspace_id}")

    @ws.post("/files:read")
    async def read(workspace_id: str, body: FilesReadRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.read", cap, workspace_id)
        return to_wire(await ctx.files.read(wid, body.path, body.start_line, body.end_line))

    @ws.post("/files:write")
    async def write(workspace_id: str, body: FilesWriteRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.write", cap, workspace_id)
        async with ctx.mutation(wid), ctx.sandbox_paused(wid):
            return {"sha256": await ctx.files.write(wid, body.path, body.content, body.expected_sha256)}

    @ws.post("/files:patch")
    async def patch(workspace_id: str, body: FilesPatchRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.write", cap, workspace_id)
        async with ctx.mutation(wid), ctx.sandbox_paused(wid):
            return to_wire(await ctx.files.patch(wid, body.unified_diff))

    @ws.post("/files:list")
    async def list_files(workspace_id: str, body: FilesListRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.read", cap, workspace_id)
        return to_wire(await ctx.files.list(wid, body.path, bool(body.recursive)))

    @ws.post("/files:search")
    async def search(workspace_id: str, body: FilesSearchRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.read", cap, workspace_id)
        return to_wire(await ctx.files.search(wid, body.pattern, body.max_results, body.glob))

    def git_ws() -> WorkspaceGit:
        if ctx.git_ws is None:
            raise Upstream("host-side git is not configured on this executor")
        return ctx.git_ws

    @adm.get("/workspaces/{workspace_id}/git")
    async def admin_git_state(workspace_id: str) -> dict[str, Any]:
        """M3e (T5 evidence): the current head, commits ahead of base and dirtiness, for the control plane."""
        state = to_wire(await git_ws().status(checked_id(workspace_id, "workspaceId")))
        return {**state, "files": [], "truncated": False}

    pusher = Pusher(ctx.storage, ctx.workspaces.git, ctx.workspaces)

    @adm.post("/workspaces/{workspace_id}/git:push")
    async def admin_git_push(workspace_id: str, body: GitPushRequest) -> dict[str, Any]:
        """IN-78: the control plane's policy-checked push of the task branch (409 names the rule refused)."""
        wid = checked_id(workspace_id, "workspaceId")
        async with ctx.mutation(wid):
            return to_wire(await pusher.push(wid, body))

    @adm.get("/workspaces/{workspace_id}/workflow-changes")
    async def admin_workflow_changes(workspace_id: str, headSha: str) -> dict[str, Any]:
        """IN-163: the task's .github/workflows changes at headSha, for the Product Owner's approval."""
        wid = checked_id(workspace_id, "workspaceId")
        if not re.fullmatch(r"[0-9a-f]{40}", headSha):
            raise InvalidInput("headSha must be a 40-character commit id")
        return to_wire(await pusher.workflow_changes(wid, headSha))

    @adm.post("/workspaces/{workspace_id}/git:update-base")
    async def admin_update_base(workspace_id: str, body: UpdateBaseRequest) -> dict[str, Any]:
        """IN-144: merge the default branch into the task branch (a conflict changes nothing and is reported)."""
        wid = checked_id(workspace_id, "workspaceId")
        email = ctx.git_ws.commit_email if ctx.git_ws is not None else "aether-bot@users.noreply.aether.local"
        async with ctx.mutation(wid):
            result = await BaseUpdater(ctx.storage, ctx.workspaces.git, ctx.workspaces, commit_email=email).update(
                wid, body
            )
        return result.model_dump(mode="json", by_alias=True)

    @ws.post("/git:status")
    async def git_status(workspace_id: str, cap: Cap) -> dict[str, Any]:
        """doc 07 §6: host-side git status of the workspace (explicit git-dir; the sandbox has no git)."""
        wid = allowed("ws.git_status", cap, workspace_id)
        return to_wire(await git_ws().status(wid))

    @ws.post("/git:diff")
    async def git_diff(workspace_id: str, body: GitDiffRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.git_diff", cap, workspace_id)
        return to_wire(await git_ws().diff(wid, str(getattr(body.against, "root", body.against))))

    @ws.post("/git:commit")
    async def git_commit(workspace_id: str, body: GitCommitRequest, cap: Cap) -> dict[str, Any]:
        """doc 11 §5, doc 10 §6: a local commit on the task branch with the Aether-* trailers, after the pre-commit
        checks and the secret scan; the sandbox is frozen so the tree cannot change under the checks."""
        wid = allowed("ws.git_commit", cap, workspace_id)
        task = ctx.workspaces.task_key_of(wid) or cap.tsk
        if not task or not cap.agt:
            raise Forbidden("the token names no task or agent for the commit trailers")
        paths = [str(getattr(p, "root", p)) for p in body.paths] if body.paths else None
        async with ctx.mutation(wid), ctx.sandbox_paused(wid):
            sha = await git_ws().commit(
                wid, message=body.message, paths=paths, task=task, run_id=cap.run_id, agent=cap.agt
            )
        return {"sha": sha}

    @ws.post("/qa:run-suite")
    async def run_suite(workspace_id: str, body: RunSuiteRequest, cap: Cap) -> dict[str, Any]:
        """doc 11 §8: the profile's suite (never an agent's command line), bracketed by head and dirty checks; the
        record is signed and registered as evidence before the agent gets its copy."""
        wid = allowed("qa.run_suite", cap, workspace_id)
        if ctx.sandbox is None or ctx.evidence is None or not ctx.evidence_key:
            raise Upstream("test evidence is not configured on this executor (sandbox and signing key)")
        if str(body.suite) == FILE_CHECK or body.file_check is not None:
            if str(body.suite) != FILE_CHECK or body.file_check is None:
                raise InvalidInput(f"fileCheck goes with suite {FILE_CHECK!r}, and that suite needs fileCheck")
            async with ctx.suite_running(wid):
                record = await file_check_record(
                    git=git_ws(),
                    artifacts=ArtifactStore(ctx.storage),
                    workspace_id=wid,
                    run_id=cap.run_id,
                    path=str(getattr(body.file_check.path, "root", body.file_check.path)),
                    contains=body.file_check.contains,
                    key=ctx.evidence_key,
                )
            await ctx.evidence.post_test_run(record)
            return record
        profile = ctx.workspaces.profile(wid)
        suite = profile.suites.get(str(body.suite))
        if suite is None:
            raise NotFound(f"the execution profile has no suite {body.suite!r}")
        async with ctx.suite_running(wid):
            record = await run_suite_record(
                git=git_ws(),
                sandbox=ctx.sandbox,
                artifacts=ArtifactStore(ctx.storage),
                workspace_id=wid,
                run_id=cap.run_id,
                suite_name=str(body.suite),
                suite=suite,
                profile=profile,
                base=ctx.workspaces.base_of(wid),
                project_id=ctx.workspaces.project_of(wid),
                key=ctx.evidence_key,
                active=lambda: not ctx.revocations.is_revoked(cap.run_id, cap.iat),
                fresh=body.fresh is not False,  # M3d (I3): absent means fresh
            )
        await ctx.evidence.post_test_run(record)
        return record

    @ws.post("/security:scan")
    async def security_scan(workspace_id: str, body: SecurityScanRequest, cap: Cap) -> dict[str, Any]:
        """M5c (IN-101; doc 05 §5.9): the configured scanners on the committed HEAD tree. Each run is signed and
        registered as evidence before the agent gets its copy; a scanner that is missing or fails is recorded as such,
        never skipped."""
        wid = allowed("security.scan", cap, workspace_id)
        if ctx.scanners is None or ctx.evidence is None or not ctx.evidence_key:
            raise Upstream("security scans are not configured on this executor (scanners and signing key)")
        names = [str(getattr(n, "root", n)) for n in body.scanners] if body.scanners else list(ctx.scanners.names)
        unknown = [n for n in names if n not in ctx.scanners.names]
        if unknown:
            raise InvalidInput(f"this executor does not run {', '.join(unknown)}")
        ctx.storage.tmp.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="scan-", dir=ctx.storage.tmp) as tmp:
            tree = Path(tmp) / "tree"
            async with ctx.mutation(wid):
                head = await git_ws().export_head(wid, tree)
            await asyncio.to_thread(neutralise_suppressions, tree)  # final review C-1
            outcomes = [await asyncio.to_thread(run_scanner, name, tree, ctx.scanners) for name in names]
        store = ArtifactStore(ctx.storage)
        records = []
        for outcome in outcomes:
            record = scanner_run_record(
                outcome, workspace_id=wid, run_id=cap.run_id, head_sha=head, artifacts=store, key=ctx.evidence_key
            )
            await ctx.evidence.post_scanner_run(record)
            records.append(record)
        return {"headSha": head, "records": records}

    @ws.post("/exec")
    async def exec_(workspace_id: str, body: ExecRequest, cap: Cap) -> dict[str, Any]:
        """doc 07 §6, doc 11 §6-7: argv in the workspace's sandbox, under the phase's command policy and network."""
        wid = allowed("ws.exec", cap, workspace_id)
        if ctx.sandbox is None:
            raise Upstream("the sandbox runtime is not configured on this executor")
        profile = ctx.workspaces.profile(wid)
        project = ctx.workspaces.project_of(wid)
        cwd = ctx.files.directory(wid, str(body.cwd)) if body.cwd else None
        scripts = await ctx.files.package_scripts(wid, cwd)
        argv = [a.root for a in body.argv]
        phase = str(body.phase)
        decision = check(argv, phase, profile, scripts, body.timeout_sec)
        async with ctx.mutation(wid):
            result = await ctx.sandbox.run(
                wid,
                cap.run_id,
                decision,
                phase=phase,
                cwd=cwd,
                profile=profile,
                project_id=project,
                # Re-checked under the workspace lock: a run revoked while this request waited starts nothing (I2).
                active=lambda: not ctx.revocations.is_revoked(cap.run_id, cap.iat),
            )
        return to_wire(result)

    app.include_router(adm)
    app.include_router(ws)
