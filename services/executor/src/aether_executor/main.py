"""Aether executor (blueprint 11). M1 scope: health endpoint + worker registration with the control plane.

Workspaces, sandboxes, host-side git and evidence capture arrive in M3. This service has no LLM access and, from M3,
is the only component allowed to reach the Docker API (through docker-socket-proxy).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import socket
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from aether_contracts import WorkerHeartbeat, to_wire
from fastapi import FastAPI
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

__version__ = "0.1.0"
log = logging.getLogger("aether_executor")


def read_secret(name: str) -> str | None:
    path = os.environ.get(f"{name}_FILE")
    return (Path(path).read_text(encoding="utf-8").strip() if path else os.environ.get(name)) or None


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore")

    control_plane_url: str = Field(default="http://localhost:3000", alias="CONTROL_PLANE_URL")
    worker_id: str = Field(default_factory=lambda: f"executor-{socket.gethostname()}", alias="WORKER_ID")
    sandbox_capacity: int = Field(default=4, alias="SANDBOX_CAPACITY")
    heartbeat_seconds: float = Field(default=15.0, alias="WORKER_HEARTBEAT_SECONDS")
    otel_endpoint: str | None = Field(default=None, alias="OTEL_EXPORTER_OTLP_ENDPOINT")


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


def create_app(settings: Settings | None = None, *, start_heartbeats: bool = True) -> FastAPI:
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        task: asyncio.Task[None] | None = None
        client = httpx.AsyncClient(base_url=settings.control_plane_url, timeout=10.0)
        if start_heartbeats:
            token = read_secret("EXECUTOR_SERVICE_TOKEN")
            if not token:
                raise RuntimeError("EXECUTOR_SERVICE_TOKEN_FILE is required")
            task = asyncio.create_task(heartbeat_loop(settings, token, client))
        yield
        if task:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        await client.aclose()

    app = FastAPI(title="Aether Executor", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None)

    @app.get("/v1/health")
    async def health() -> dict[str, Any]:
        return {"status": "ok", "version": __version__, "workerId": settings.worker_id, "sandboxes": "not_implemented"}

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
