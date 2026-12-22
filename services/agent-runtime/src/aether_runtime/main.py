"""Runtime entry point: consumes the `agent-runs` BullMQ queue and registers this worker with the control plane."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import signal
from pathlib import Path
from typing import Any

import httpx
from aether_contracts import WorkerHeartbeat
from bullmq import Job, Worker

from aether_runtime import __version__
from aether_runtime.agents.registry import DEFAULT_AGENTS_DIR, AgentRegistry
from aether_runtime.clients.control_plane import ControlPlaneClient
from aether_runtime.clients.executor import TIMEOUT as EXECUTOR_TIMEOUT
from aether_runtime.llm import AnthropicModelClient, ModelClient, ScriptedModelClient
from aether_runtime.llm.claude_code import ClaudeCodeModelClient
from aether_runtime.memory import MemoryIndexer, TeiEmbedder
from aether_runtime.redaction import setup_logging
from aether_runtime.settings import Settings
from aether_runtime.telemetry import setup_tracing, shutdown_tracing
from aether_runtime.worker.run_executor import RunExecutor

log = logging.getLogger("aether_runtime")
QUEUE = "agent-runs"
MEMORY_INDEX_QUEUE = "memory-index"


async def _worker_heartbeats(client: ControlPlaneClient, settings: Settings, executor: RunExecutor) -> None:
    while True:
        try:
            await client.worker_heartbeat(
                WorkerHeartbeat.model_validate(
                    {
                        "workerId": settings.worker_id,
                        "kind": "agent_runtime",
                        "version": __version__,
                        "capacity": settings.concurrency,
                        "inFlight": executor.in_flight,
                    }
                )
            )
            await asyncio.to_thread(Path(settings.health_file).touch)
        except Exception as exc:
            log.warning("worker heartbeat failed: %s", exc)
        await asyncio.sleep(settings.worker_heartbeat_seconds)


def build_model(settings: Settings) -> ModelClient | None:
    """The model client LLM agents use: scripted (tests), Claude Code (D-20) or the Anthropic API."""
    if settings.llm_fake_script:
        log.warning("scripted LLM: test use only (LLM_FAKE_SCRIPT=%s)", settings.llm_fake_script)
        return ScriptedModelClient.load(settings.llm_fake_script)
    if settings.llm_provider == "claude-code":
        if not settings.claude_code_oauth_token:
            log.warning(
                "LLM_PROVIDER=claude-code without CLAUDE_CODE_OAUTH_TOKEN: calls fail until `claude setup-token`"
            )
        log.info("LLM provider: Claude Code (%s)", settings.claude_code_bin)
        return ClaudeCodeModelClient.from_settings(settings.claude_code_bin, settings.claude_code_oauth_token)
    if not settings.anthropic_api_key:
        log.warning("no LLM API key configured: LLM agents will end needs_human / LLM_NOT_CONFIGURED")
        return None
    return AnthropicModelClient(settings.anthropic_api_key)


async def main() -> None:
    settings = Settings.load()
    setup_logging(settings.log_level)
    setup_tracing("aether-agent-runtime", settings.otel_endpoint)
    client = ControlPlaneClient(settings.control_plane_url, settings.service_token)
    model = build_model(settings)
    # IN-66: developer agents call the executor workspace API with each run's capability token.
    executor_http = httpx.AsyncClient(base_url=settings.executor_url, timeout=EXECUTOR_TIMEOUT)
    registry = AgentRegistry.load(
        settings.agents_dir or DEFAULT_AGENTS_DIR,
        model=model,
        context_budget_tokens=settings.context_budget_tokens,
        executor_http=executor_http,
    )
    embedder = (
        TeiEmbedder(settings.embeddings_url, settings.embedding_model, settings.embedding_query_prefix)
        if settings.embeddings_url
        else None
    )
    if embedder is None:
        log.warning("EMBEDDINGS_URL not set: memory is not indexed; runs that search memory fail as MEMORY_UNAVAILABLE")
    executor = RunExecutor(client, settings.worker_id, settings.event_flush_seconds, registry, embedder=embedder)

    async def processor(job: Job, _token: str) -> str:
        return await executor.process(job.data)

    connection: dict[str, Any] = {
        "host": settings.redis_host,
        "port": settings.redis_port,
        "password": settings.redis_password,
    }
    worker = Worker(
        QUEUE,
        processor,
        {
            "connection": connection,
            "concurrency": settings.concurrency,
            "autorun": False,
            "name": settings.worker_id,
            # Runs are leased by the control plane; BullMQ's lock only guards job delivery.
            "lockDuration": 60_000,
        },
    )

    memory_worker: Worker | None = None
    if embedder is not None:
        indexer = MemoryIndexer(client, embedder)

        async def index(job: Job, _token: str) -> str:
            return await indexer.process(job.data)  # raises while the embedding server is down: BullMQ retries

        memory_worker = Worker(
            MEMORY_INDEX_QUEUE,
            index,
            {
                "connection": connection,
                "concurrency": settings.memory_index_concurrency,
                "autorun": False,
                "name": f"{settings.worker_id}-memory",
                "lockDuration": 120_000,  # a large document embeds on CPU for a while
            },
        )

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError):  # not available on Windows event loops
            loop.add_signal_handler(sig, stop.set)

    heartbeat_task = asyncio.create_task(_worker_heartbeats(client, settings, executor))
    run_task = asyncio.create_task(worker.run())
    memory_task = asyncio.create_task(memory_worker.run()) if memory_worker else None
    log.info("agent runtime %s started as %s (concurrency %d)", __version__, settings.worker_id, settings.concurrency)
    await stop.wait()
    log.info("shutting down: finishing in-flight runs")
    await worker.close()
    if memory_worker is not None:
        await memory_worker.close()
    heartbeat_task.cancel()
    run_task.cancel()
    if memory_task is not None:
        memory_task.cancel()
    if embedder is not None:
        await embedder.aclose()
    await executor_http.aclose()
    await client.aclose()
    shutdown_tracing()


def run() -> None:
    asyncio.run(main())


if __name__ == "__main__":
    run()
