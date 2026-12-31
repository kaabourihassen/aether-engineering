"""Executes one agent run end-to-end: claim → lease → agent → events → complete (blueprint 01 §6, 04 §7)."""

from __future__ import annotations

import logging
from typing import Any, Literal

from aether_contracts import AgentRunJob, AgentRunResult, RunError, RunFailureReport
from opentelemetry import trace

from aether_runtime import __version__
from aether_runtime.agents.base import AgentError, LeaseLost, RunCancelled, RunContext, RunPaused
from aether_runtime.agents.registry import DEFAULT_AGENTS_DIR, AgentRegistry
from aether_runtime.clients.control_plane import ControlPlaneClient, ControlPlaneError, ControlPlaneUnavailable
from aether_runtime.clients.executor import ExecutorUnavailable
from aether_runtime.llm import LlmUnavailable
from aether_runtime.memory import Embedder, MemoryClient, MemoryUnavailable, UnconfiguredEmbedder
from aether_runtime.telemetry import context_from_traceparent
from aether_runtime.worker.events import EventSink
from aether_runtime.worker.lease import LeaseKeeper

log = logging.getLogger(__name__)
tracer = trace.get_tracer("aether-agent-runtime")

Outcome = Literal["completed", "skipped", "abandoned", "requeued"]


class RunExecutor:
    def __init__(
        self,
        client: ControlPlaneClient,
        worker_id: str,
        event_flush_seconds: float = 1.0,
        registry: AgentRegistry | None = None,
        embedder: Embedder | None = None,
    ) -> None:
        self._client = client
        self._worker_id = worker_id
        self._flush = event_flush_seconds
        self._registry = registry or AgentRegistry.load(DEFAULT_AGENTS_DIR, model=None)
        self._embedder: Embedder = embedder or UnconfiguredEmbedder()
        self.in_flight = 0

    async def process(self, job_data: dict[str, Any]) -> Outcome:
        job = AgentRunJob.model_validate(job_data)
        ctx = context_from_traceparent(job.traceparent)
        with tracer.start_as_current_span("agent_run", context=ctx, attributes={"aether.run_id": str(job.run_id)}):
            self.in_flight += 1
            try:
                return await self._execute(str(job.run_id))
            finally:
                self.in_flight -= 1

    async def _execute(self, run_id: str) -> Outcome:
        extra = {"run_id": run_id, "worker_id": self._worker_id}
        try:
            claim = await self._client.claim(run_id, self._worker_id, __version__)
        except ControlPlaneError as exc:
            if exc.code == "RUN_NOT_CLAIMABLE":
                log.info("run %s not claimable (%s); dropping job", run_id, exc.detail, extra=extra)
                return "skipped"
            raise
        # ControlPlaneUnavailable propagates: the queue retries the job and the run is still QUEUED.

        spec = claim.run
        lease: LeaseKeeper
        sink = EventSink(self._client, run_id, lambda: lease.token, self._flush)
        ctx_holder: dict[str, RunContext] = {}

        def progress() -> tuple[int, dict[str, Any]]:
            c = ctx_holder.get("ctx")
            return (c.step, c.usage.wire()) if c else (0, _zero_usage())

        lease = LeaseKeeper(
            self._client, run_id, claim.capability_token, float(claim.lease.heartbeat_interval_sec), progress
        )
        memory = MemoryClient(self._client, lambda: lease.token, self._embedder)
        ctx = RunContext(spec, sink.emit, lease, memory=memory, capability_token=lambda: lease.token)
        ctx_holder["ctx"] = ctx

        await lease.beat()  # first heartbeat immediately: CLAIMED → RUNNING
        lease.start()
        sink.start()
        log.info(
            "run %s started (agent %s@%s, attempt %s)",
            run_id,
            spec.agent.key,
            spec.agent.version,
            spec.attempt,
            extra=extra,
        )

        status: Literal["succeeded", "failed", "needs_human", "blocked", "cancelled", "paused"]
        output: dict[str, Any] | None = None
        error: RunError | None = None
        try:
            agent = self._registry.create(spec)  # refuses PROMPT_MISMATCH before any model call (IN-17)
            ctx.check()
            output = await agent.run(ctx)
            status = "succeeded"
        except LeaseLost:
            # IN-162: the executor refuses a run whose token a cancel or pause revoked before the next heartbeat
            # carries the directive. Ask the control plane once: only a lease it no longer honours is abandoned.
            if lease.current() != "lost":
                await lease.beat()
            directive = lease.current()
            if directive == "cancel":
                status = "cancelled"
            elif directive == "pause":
                status = "paused"
            else:
                log.warning("run %s lease lost; abandoning attempt without reporting", run_id, extra=extra)
                await _stop(lease, sink)
                return "abandoned"
        except RunCancelled:
            status = "cancelled"
        except RunPaused:
            status = "paused"
        except AgentError as exc:
            status = exc.status
            error = RunError.model_validate({"class": exc.error_class, "code": exc.code, "message": str(exc)[:4000]})
        except ControlPlaneUnavailable as exc:
            await _stop(lease, sink)
            return await self._report_infra_failure(run_id, lease.token, "CONTROL_PLANE_UNAVAILABLE", str(exc), extra)
        except LlmUnavailable as exc:
            await _stop(lease, sink)
            return await self._report_infra_failure(run_id, lease.token, "LLM_UNAVAILABLE", str(exc), extra)
        except MemoryUnavailable as exc:
            await _stop(lease, sink)
            return await self._report_infra_failure(run_id, lease.token, "MEMORY_UNAVAILABLE", str(exc), extra)
        except ExecutorUnavailable as exc:
            await _stop(lease, sink)
            return await self._report_infra_failure(run_id, lease.token, "EXECUTOR_UNAVAILABLE", str(exc), extra)
        except Exception as exc:
            log.exception("run %s crashed", run_id, extra=extra)
            status = "failed"
            error = RunError.model_validate({"class": "FATAL", "code": type(exc).__name__, "message": str(exc)[:4000]})

        await _stop(lease, sink)
        if lease.current() == "lost":
            return "abandoned"
        result = AgentRunResult.model_validate(
            {
                "schemaVersion": "1",
                "status": status,
                **({"output": output, "outputSchema": spec.agent.output_schema} if output is not None else {}),
                "handoffs": [],
                "escalations": [],
                "usage": ctx.usage.wire(),
                **({"error": error.model_dump(mode="json", by_alias=True)} if error else {}),
            }
        )
        try:
            await self._client.complete(run_id, lease.token, result)
        except ControlPlaneError as exc:
            if exc.code in {"LEASE_LOST", "RUN_NOT_ACTIVE"}:
                return "abandoned"
            raise
        log.info(
            "run %s finished: %s (%d events, %d heartbeats)", run_id, status, sink.sent, lease.heartbeats, extra=extra
        )
        return "completed"

    async def _report_infra_failure(
        self, run_id: str, token: str, code: str, message: str, extra: dict[str, str]
    ) -> Outcome:
        report = RunFailureReport.model_validate(
            {
                "workerId": self._worker_id,
                "error": {"class": "TRANSIENT_INFRA", "code": code, "message": message[:4000]},
            }
        )
        try:
            await self._client.fail(run_id, token, report)
            return "requeued"
        except (ControlPlaneError, ControlPlaneUnavailable):
            log.error(
                "could not report infra failure for run %s; the lease reaper will recover it", run_id, extra=extra
            )
            return "abandoned"


async def _stop(lease: LeaseKeeper, sink: EventSink) -> None:
    await lease.stop()
    await sink.stop()


def _zero_usage() -> dict[str, Any]:
    return {
        "inputTokens": 0,
        "outputTokens": 0,
        "cachedInputTokens": 0,
        "costUsd": 0,
        "llmCalls": 0,
        "toolCalls": 0,
        "durationMs": 0,
    }
