"""Aether executor (blueprint 11): trusted workspace and sandbox manager. It has no LLM access and is the only
component allowed to reach the Docker API (through docker-socket-proxy).

M3a: worker registration, per-task worktrees (admin API) and the workspace file tools (capability tokens).
M3b: ws.exec in per-run sandboxes, the install phase through the egress proxy, artifacts.
M3d: sandbox admission, the disk watermark and GC, reconciliation and restart recovery.
"""

from __future__ import annotations

import asyncio
import logging
import os
import shlex
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from aether_contracts import WorkerHeartbeat, to_wire
from fastapi import FastAPI

from .api import ExecutorContext, install
from .artifacts import ArtifactStore
from .auth import CapabilityVerifier, RevocationList, cancel_task
from .disk import Collector, DiskGuard
from .docker_client import SandboxDocker
from .egress import EgressClient
from .evidence import EvidenceClient
from .files import WorkspaceFiles
from .git import Git
from .reconcile import Reconciler
from .sandbox import SandboxManager
from .scanners import DEFAULT_RULES, ScannerSet, refresh_osv_databases
from .scanners import NAMES as SCANNER_NAMES
from .settings import Settings, read_secret
from .storage import Storage
from .workspace_git import WorkspaceGit
from .workspaces import ProvisionJobs, Workspaces

__all__ = ["Settings", "create_app", "read_secret", "run"]

__version__ = "1.0.0"
log = logging.getLogger("aether_executor")


async def heartbeat_meta(sandbox: SandboxManager | None, disk: DiskGuard) -> dict[str, Any]:
    """What the control plane learns at each heartbeat (doc 11 §10: Docker down stops sandbox dispatch; §9: the
    disk watermark alerts the PO). `running` is the number of running sandboxes, 0 when Docker is unreachable."""
    meta: dict[str, Any] = {
        "milestone": "M3",
        "sandboxes": "enabled" if sandbox else "not_configured",
        "docker": "not_configured",
        "running": 0,
    }
    if sandbox is not None:
        try:
            meta["running"] = await sandbox.running_count()
            meta["docker"] = "up"
        except Exception:
            meta["docker"] = "down"
    try:
        meta["diskUsedPct"] = round(disk.used_pct(), 1)
        meta["diskWatermarkPct"] = disk.watermark_pct
    except OSError:
        pass
    return meta


async def heartbeat_loop(
    settings: Settings, token: str, client: httpx.AsyncClient, sandbox: SandboxManager | None, disk: DiskGuard
) -> None:
    while True:
        meta = await heartbeat_meta(sandbox, disk)
        hb = WorkerHeartbeat.model_validate(
            {
                "workerId": settings.worker_id,
                "kind": "executor",
                "version": __version__,
                "capacity": settings.sandbox_capacity,
                "inFlight": meta["running"],
                "meta": meta,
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


async def reconcile_loop(reconciler: Reconciler, interval_seconds: float) -> None:
    """Periodic passes; the startup pass runs in the lifespan, before the reaper and before requests are served."""
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await reconciler.run(startup=False)
        except Exception as exc:
            log.warning("reconciliation pass failed: %s", exc)


async def osv_refresh_loop(scanners: ScannerSet, interval_seconds: float) -> None:
    """IN-152: keeps osv-scanner's cached databases fresh, so a scan never waits for a download."""
    while True:
        try:
            done = await asyncio.to_thread(refresh_osv_databases, scanners)
            if done:
                log.info("osv-scanner databases refreshed: %s", ", ".join(done))
        except Exception as exc:
            log.warning("osv-scanner database refresh failed: %s", exc)
        await asyncio.sleep(interval_seconds)


async def gc_loop(collector: Collector, interval_seconds: float) -> None:
    while True:
        try:
            await collector.run()
        except Exception as exc:
            log.warning("gc pass failed: %s", exc)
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


def scanner_set(settings: Settings) -> ScannerSet:
    """M5c (IN-101): the scanners from the settings. One that is configured but not installed is logged and recorded
    as unavailable on every scan (the control plane then refuses the security report)."""
    names = tuple(n.strip() for n in settings.scanners.split(",") if n.strip())
    bad = [n for n in names if n not in SCANNER_NAMES]
    if bad:
        raise RuntimeError(f"SCANNERS names unknown scanners: {', '.join(bad)}")
    paths = {
        "gitleaks": settings.gitleaks_path,
        "semgrep": settings.semgrep_path,
        "osv-scanner": settings.osv_scanner_path,
    }
    for name in names:
        if not paths[name]:
            log.warning("%s is not installed: security scans will record it as unavailable", name)
    return ScannerSet(
        paths=paths,
        semgrep_rules=Path(settings.semgrep_rules) if settings.semgrep_rules else DEFAULT_RULES,
        osv_args=tuple(shlex.split(settings.osv_scanner_args)),
        timeout_s=settings.scan_timeout_s,
        names=names,
        osv_db_dir=Path(settings.osv_db_dir) if settings.osv_db_dir else None,
        osv_db_max_age_s=settings.osv_db_max_age_s,
        osv_download_timeout_s=settings.osv_download_timeout_s,
    )


def create_app(
    settings: Settings | None = None,
    *,
    start_heartbeats: bool = True,
    http: httpx.AsyncClient | None = None,
    service_token: str | None = None,
    sandbox: SandboxManager | None = None,
    evidence_key: bytes | None = None,
    disk: DiskGuard | None = None,
    scanners: ScannerSet | None = None,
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
    guard = disk or DiskGuard(settings.data_root, settings.disk_watermark_pct)
    workspaces = Workspaces(storage, git, guard)
    collector = Collector(storage, git, guard, manager, settings.disk_gc_target_pct)
    gc_now: set[asyncio.Task[Any]] = set()

    def gc_soon() -> None:
        """A provision refused by the watermark starts a GC pass (the loop's next one may be minutes away)."""
        task = asyncio.get_running_loop().create_task(collector.run())
        gc_now.add(task)
        task.add_done_callback(gc_now.discard)

    workspaces.on_watermark = gc_soon
    if not settings.gitleaks_path:
        log.warning("gitleaks is not installed: commits are scanned with the built-in secret patterns only")
    workspace_git = WorkspaceGit(
        storage,
        git,
        workspaces,
        gitleaks=settings.gitleaks_path,
        max_file_bytes=settings.max_commit_file_bytes,
        commit_email=settings.commit_email,
    )
    reconciler = Reconciler(storage, git, workspaces, workspace_git, manager, client, token, settings.worker_id)
    scanner_cfg = scanners or scanner_set(settings)
    ctx = ExecutorContext(
        storage=storage,
        workspaces=workspaces,
        git_ws=workspace_git,
        files=WorkspaceFiles(storage, git),
        verifier=CapabilityVerifier(client),
        revocations=revocations,
        service_token=token,
        sandbox=manager,
        evidence=EvidenceClient(client, token),
        jobs=ProvisionJobs(workspaces, settings.provision_wait_seconds),
        evidence_key=evidence_key or (read_secret("EVIDENCE_SIGNING_KEY") or "").encode("utf-8") or None,
        scanners=scanner_cfg,
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        tasks: list[asyncio.Task[None]] = []
        if start_heartbeats:
            if not token:
                raise RuntimeError("EXECUTOR_SERVICE_TOKEN_FILE is required")
            try:  # doc 11 §9: a restart's orphans go before anything else runs
                await reconciler.run(startup=True)
            except Exception as exc:
                log.warning("startup reconciliation failed: %s", exc)
            tasks.append(asyncio.create_task(reconcile_loop(reconciler, settings.reconcile_interval_seconds)))
            tasks.append(asyncio.create_task(heartbeat_loop(settings, token, client, manager, guard)))
            tasks.append(asyncio.create_task(gc_loop(collector, settings.gc_interval_seconds)))
            if "osv-scanner" in scanner_cfg.names:
                tasks.append(asyncio.create_task(osv_refresh_loop(scanner_cfg, settings.osv_refresh_interval_s)))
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
        try:
            body["disk"] = {"usedPct": round(guard.used_pct(), 1), "watermarkPct": guard.watermark_pct}
            if guard.above():  # doc 11 §9: provisioning is paused; the PO is alerted
                body["status"] = "degraded"
        except OSError as exc:
            body["status"] = "degraded"
            body["disk"] = {"error": type(exc).__name__}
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
