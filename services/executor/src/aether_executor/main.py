"""Aether executor (blueprint 11): trusted workspace and sandbox manager. It has no LLM access and is the only
component allowed to reach the Docker API (through docker-socket-proxy).

M3a: worker registration, per-task worktrees (admin API) and the workspace file tools (capability tokens).
M3b: ws.exec in per-run sandboxes, the install phase through the egress proxy, artifacts.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import httpx
from aether_contracts import WorkerHeartbeat, to_wire
from fastapi import FastAPI

from .api import ExecutorContext, install
from .artifacts import ArtifactStore
from .auth import CapabilityVerifier, RevocationList, cancel_task
from .docker_client import SandboxDocker
from .egress import EgressClient
from .evidence import EvidenceClient
from .files import WorkspaceFiles
from .git import Git
from .sandbox import SandboxManager
from .settings import Settings, read_secret
from .storage import Storage
from .workspace_git import WorkspaceGit
from .workspaces import Workspaces

__all__ = ["Settings", "create_app", "read_secret", "run"]

__version__ = "0.1.0"
log = logging.getLogger("aether_executor")


async def _running(sandbox: SandboxManager | None) -> int:
    if sandbox is None:
        return 0
    try:
        return await sandbox.running_count()
    except Exception:  # Docker unreachable: reported as 0 here, and as an error by /v1/health
        return 0


async def heartbeat_loop(
    settings: Settings, token: str, client: httpx.AsyncClient, sandbox: SandboxManager | None = None
) -> None:
    while True:
        hb = WorkerHeartbeat.model_validate(
            {
                "workerId": settings.worker_id,
                "kind": "executor",
                "version": __version__,
                "capacity": settings.sandbox_capacity,
                "inFlight": await _running(sandbox),
                "meta": {"milestone": "M3", "sandboxes": "enabled" if sandbox else "not_configured"},
            }
        )
        try:
            resp = await client.post(
                "/internal/v1/workers/heartbeat", json=to_wire(hb), headers={"Authorization": f"Bearer {token}"}
            )
            resp.raise_for_status()
        except httpx.HTTPError as exc:
            log.warning("worker heartbeat failed: %s", exc)
        await asyncio.sleep(settings.heartbeat_seconds)


async def reaper_loop(sandbox: SandboxManager, interval_seconds: float = 60.0) -> None:
    """Idle run containers and orphaned install resources; the first pass runs at startup (a crash's leftovers)."""
    while True:
        try:
            await sandbox.reap_idle()
        except Exception as exc:
            log.warning("idle sandbox reaping failed: %s", exc)
        await asyncio.sleep(interval_seconds)


def build_sandbox(settings: Settings, storage: Storage) -> tuple[SandboxManager | None, httpx.AsyncClient | None]:
    """The sandbox runtime, when Docker (through docker-socket-proxy) and the images are configured."""
    if not settings.docker_host or not settings.sandbox_images:
        return None, None
    docker = SandboxDocker.connect(
        settings.docker_host, allowed_images=set(settings.sandbox_images.values()), data_volume=settings.data_volume
    )
    egress_http: httpx.AsyncClient | None = None
    egress: EgressClient | None = None
    egress_token = read_secret("EGRESS_ADMIN_TOKEN")
    if settings.egress_admin_url and settings.egress_proxy_container and egress_token:
        egress_http = httpx.AsyncClient(base_url=settings.egress_admin_url, timeout=10.0)
        egress = EgressClient(egress_http, egress_token)
    manager = SandboxManager(
        docker,
        storage,
        ArtifactStore(storage),
        egress,
        images=settings.sandbox_images,
        data_volume=settings.data_volume,
        proxy_container=settings.egress_proxy_container if egress else None,
        idle_seconds=settings.idle_container_seconds,
        capacity=settings.sandbox_capacity,
        max_per_project=settings.sandbox_max_per_project,
        memory_budget_bytes=settings.sandbox_memory_budget_mb * 1024 * 1024,
        cpu_budget_nanos=int(settings.sandbox_cpu_budget * 1_000_000_000),
    )
    return manager, egress_http


def create_app(
    settings: Settings | None = None,
    *,
    start_heartbeats: bool = True,
    http: httpx.AsyncClient | None = None,
    service_token: str | None = None,
    sandbox: SandboxManager | None = None,
    evidence_key: bytes | None = None,
) -> FastAPI:
    settings = settings or Settings()
    client = http or httpx.AsyncClient(base_url=settings.control_plane_url, timeout=10.0)
    token = service_token or read_secret("EXECUTOR_SERVICE_TOKEN") or ""
    storage = Storage(settings.data_root)
    storage.ensure_layout()
    git = Git(storage)
    egress_http: httpx.AsyncClient | None = None
    if sandbox is None:
        sandbox, egress_http = build_sandbox(settings, storage)
    manager = sandbox
    revocations = RevocationList(client, token, on_revoked=manager.remove_run if manager else None)
    workspaces = Workspaces(storage, git)
    if not settings.gitleaks_path:
        log.warning("gitleaks is not installed: commits are scanned with the built-in secret patterns only")
    ctx = ExecutorContext(
        storage=storage,
        workspaces=workspaces,
        git_ws=WorkspaceGit(
            storage,
            git,
            workspaces,
            gitleaks=settings.gitleaks_path,
            max_file_bytes=settings.max_commit_file_bytes,
            commit_email=settings.commit_email,
        ),
        files=WorkspaceFiles(storage, git),
        verifier=CapabilityVerifier(client),
        revocations=revocations,
        service_token=token,
        sandbox=manager,
        evidence=EvidenceClient(client, token),
        evidence_key=evidence_key or (read_secret("EVIDENCE_SIGNING_KEY") or "").encode("utf-8") or None,
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        tasks: list[asyncio.Task[None]] = []
        if start_heartbeats:
            if not token:
                raise RuntimeError("EXECUTOR_SERVICE_TOKEN_FILE is required")
            tasks.append(asyncio.create_task(heartbeat_loop(settings, token, client, manager)))
            tasks.append(asyncio.create_task(revocations.run_forever(settings.revocation_poll_seconds)))
            if manager is not None:
                tasks.append(asyncio.create_task(reaper_loop(manager)))
        yield
        for task in tasks:
            await cancel_task(task)
        if http is None:
            await client.aclose()
        if egress_http is not None:
            await egress_http.aclose()

    app = FastAPI(
        title="Aether Executor", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
    )

    @app.get("/v1/health")
    async def health() -> dict[str, Any]:
        body: dict[str, Any] = {"status": "ok", "version": __version__, "workerId": settings.worker_id}
        if manager is None:
            body["sandboxes"] = "not_configured"
            return body
        try:
            body["sandboxes"] = await manager.running_count()
        except Exception as exc:  # doc 11 §10: Docker down shows here; the scheduler stops dispatching sandbox runs
            body["status"] = "degraded"
            body["sandboxes"] = None
            body["docker"] = f"unreachable: {type(exc).__name__}"
        return body

    install(app, ctx)
    return app


def run() -> None:
    import uvicorn

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    settings = Settings()
    if settings.otel_endpoint:
        from opentelemetry import trace
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor

        provider = TracerProvider(resource=Resource.create({"service.name": "aether-executor"}))
        provider.add_span_processor(
            BatchSpanProcessor(OTLPSpanExporter(endpoint=f"{settings.otel_endpoint.rstrip('/')}/v1/traces"))
        )
        trace.set_tracer_provider(provider)
        app = create_app(settings)
        FastAPIInstrumentor.instrument_app(app)
    else:
        app = create_app(settings)
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")))  # noqa: S104 (internal network only)


if __name__ == "__main__":
    run()
