"""OpenTelemetry for the runtime. Trace context arrives in the job's `traceparent` and leaves on every httpx call."""

from __future__ import annotations

import json
import time
from typing import TYPE_CHECKING

from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

if TYPE_CHECKING:
    from aether_runtime.llm.client import ModelResponse

_propagator = TraceContextTextMapPropagator()


def _tracer() -> trace.Tracer:
    return trace.get_tracer("aether-agent-runtime")


def setup_tracing(service_name: str, endpoint: str | None) -> None:
    if not endpoint:
        return
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    provider = TracerProvider(resource=Resource.create({"service.name": service_name}))
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=f"{endpoint.rstrip('/')}/v1/traces")))
    trace.set_tracer_provider(provider)
    HTTPXClientInstrumentor().instrument()


def shutdown_tracing() -> None:
    provider = trace.get_tracer_provider()
    shutdown = getattr(provider, "shutdown", None)
    if callable(shutdown):
        shutdown()


def context_from_traceparent(traceparent: str | None) -> Context | None:
    if not traceparent:
        return None
    return _propagator.extract({"traceparent": traceparent})


def record_generation(
    *,
    run_id: str,
    agent_key: str,
    agent_version: str,
    prompt_sha256: str,
    purpose: str,
    requested_model: str | None,
    resp: ModelResponse,
    cost_usd: float,
) -> None:
    """
    One Langfuse generation (IN-41) for one model call, as a child of the current ``agent_run`` span: model,
    prompt version, tokens, cost and latency. Usage only: prompt and completion text are never exported
    (doc 13, until trace redaction exists). With no SDK provider configured the tracer is a no-op.
    """
    end_ns = time.time_ns()
    span = _tracer().start_span("llm.generation", start_time=end_ns - resp.latency_ms * 1_000_000)
    span.set_attributes(
        {
            "gen_ai.system": "anthropic",
            "gen_ai.request.model": requested_model or resp.model,
            "gen_ai.response.model": resp.model,
            "gen_ai.usage.input_tokens": resp.input_tokens,
            "gen_ai.usage.output_tokens": resp.output_tokens,
            "langfuse.observation.type": "generation",
            "langfuse.observation.model.name": resp.model,
            "langfuse.observation.usage_details": json.dumps(
                {
                    "input": resp.input_tokens,
                    "output": resp.output_tokens,
                    "cache_read_input_tokens": resp.cache_read_tokens,
                    "cache_creation_input_tokens": resp.cache_write_tokens,
                }
            ),
            "langfuse.observation.cost_details": json.dumps({"total": cost_usd}),
            "langfuse.observation.metadata.agent_key": agent_key,
            "langfuse.observation.metadata.agent_version": agent_version,
            "langfuse.observation.metadata.prompt_sha256": prompt_sha256,
            "langfuse.observation.metadata.purpose": purpose,
            "langfuse.observation.metadata.run_id": run_id,
            "langfuse.observation.metadata.stop_reason": resp.stop_reason,
            "aether.run_id": run_id,
        }
    )
    span.end(end_time=end_ns)
