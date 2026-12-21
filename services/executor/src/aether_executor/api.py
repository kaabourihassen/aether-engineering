"""Executor HTTP API (doc 09): /v1/admin for the control plane (service token), /v1/workspaces for the runtime
(run capability token). Every error is problem+json; every body is the contract model with unknown fields refused."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Annotated, Any

from aether_contracts import (
    FilesListRequest,
    FilesPatchRequest,
    FilesReadRequest,
    FilesSearchRequest,
    FilesWriteRequest,
    WorkspaceProvisionRequest,
    to_wire,
)
from fastapi import APIRouter, Depends, FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from .auth import Capability, CapabilityVerifier, RevocationList, require, service_token_matches
from .errors import InvalidInput, ProblemError, Unauthenticated
from .files import WorkspaceFiles
from .storage import Storage, checked_id
from .workspaces import Workspaces

PROBLEM = "application/problem+json"


@dataclass
class ExecutorContext:
    storage: Storage
    workspaces: Workspaces
    files: WorkspaceFiles
    verifier: CapabilityVerifier
    revocations: RevocationList
    service_token: str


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
        return JSONResponse(exc.body(), status_code=exc.status, media_type=PROBLEM)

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

    @adm.post("/workspaces")
    async def provision(body: WorkspaceProvisionRequest) -> dict[str, Any]:
        return to_wire(await ctx.workspaces.provision(body))

    @adm.delete("/workspaces/{workspace_id}", status_code=204)
    async def teardown(workspace_id: str) -> Response:
        await ctx.workspaces.teardown(workspace_id)
        return Response(status_code=204)

    @adm.get("/workspaces")
    async def listing() -> dict[str, Any]:
        return {"items": await ctx.workspaces.inventory()}

    ws = APIRouter(prefix="/v1/workspaces/{workspace_id}")

    @ws.post("/files:read")
    async def read(workspace_id: str, body: FilesReadRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.read", cap, workspace_id)
        return to_wire(await ctx.files.read(wid, body.path, body.start_line, body.end_line))

    @ws.post("/files:write")
    async def write(workspace_id: str, body: FilesWriteRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.write", cap, workspace_id)
        return {"sha256": await ctx.files.write(wid, body.path, body.content, body.expected_sha256)}

    @ws.post("/files:patch")
    async def patch(workspace_id: str, body: FilesPatchRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.write", cap, workspace_id)
        return to_wire(await ctx.files.patch(wid, body.unified_diff))

    @ws.post("/files:list")
    async def list_files(workspace_id: str, body: FilesListRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.read", cap, workspace_id)
        return to_wire(await ctx.files.list(wid, body.path, bool(body.recursive)))

    @ws.post("/files:search")
    async def search(workspace_id: str, body: FilesSearchRequest, cap: Cap) -> dict[str, Any]:
        wid = allowed("ws.read", cap, workspace_id)
        return to_wire(await ctx.files.search(wid, body.pattern, body.max_results, body.glob))

    app.include_router(adm)
    app.include_router(ws)
