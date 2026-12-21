"""Aether executor (blueprint 11): trusted workspace and sandbox manager. It has no LLM access and is the only
component allowed to reach the Docker API (through docker-socket-proxy).

M3a: worker registration, per-task worktrees (admin API) and the workspace file tools (capability tokens).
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
from .auth import CapabilityVerifier, RevocationList, cancel_task
from .files import WorkspaceFiles
from .git import Git
from .settings import Settings, read_secret
from .storage import Storage
from .workspaces import Workspaces

__all__ = ["Settings", "create_app", "read_secret", "run"]

__version__ = "0.1.0"
log = logging.getLogger("aether_executor")


async def heartbeat_loop(settings: Settings, token: str, client: httpx.AsyncClient) -> None:
    hb = WorkerHeartbeat.model_validate(
        {
            "workerId": settings.worker_id,
            "kind": "executor",
            "version": __version__,
            "capacity": settings.sandbox_capacity,
            "inFlight": 0,
            "meta": {"milestone": "M1", "sandboxes": "not_implemented"},
        }
    )
    while True:
        try:
            resp = await client.post(
                "/internal/v1/workers/heartbeat", json=to_wire(hb), headers={"Authorization": f"Bearer {token}"}
            )
            resp.raise_for_status()
        except httpx.HTTPError as exc:
            log.warning("worker heartbeat failed: %s", exc)
        await asyncio.sleep(settings.heartbeat_seconds)


def create_app(
    settings: Settings | None = None,
    *,
    start_heartbeats: bool = True,
    http: httpx.AsyncClient | None = None,
    service_token: str | None = None,
) -> FastAPI:
    settings = settings or Settings()
    client = http or httpx.AsyncClient(base_url=settings.control_plane_url, timeout=10.0)
    token = service_token or read_secret("EXECUTOR_SERVICE_TOKEN") or ""
    storage = Storage(settings.data_root)
    storage.ensure_layout()
    git = Git(storage)
    revocations = RevocationList(client, token)
    ctx = ExecutorContext(
        storage=storage,
        workspaces=Workspaces(storage, git),
        files=WorkspaceFiles(storage, git),
        verifier=CapabilityVerifier(client),
        revocations=revocations,
        service_token=token,
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        tasks: list[asyncio.Task[None]] = []
        if start_heartbeats:
            if not token:
                raise RuntimeError("EXECUTOR_SERVICE_TOKEN_FILE is required")
            tasks.append(asyncio.create_task(heartbeat_loop(settings, token, client)))
            tasks.append(asyncio.create_task(revocations.run_forever(settings.revocation_poll_seconds)))
        yield
        for task in tasks:
            await cancel_task(task)
        if http is None:
            await client.aclose()

    app = FastAPI(
        title="Aether Executor", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
    )

    @app.get("/v1/health")
    async def health() -> dict[str, Any]:
        return {"status": "ok", "version": __version__, "workerId": settings.worker_id, "sandboxes": "not_implemented"}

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
