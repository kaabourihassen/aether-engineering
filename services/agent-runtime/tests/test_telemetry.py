"""M2 AC 7, Langfuse half (IN-41): one usage-only `llm.generation` span per model call, no prompt or completion text."""

from __future__ import annotations

import json
from typing import Any

import pytest
from aether_runtime import telemetry
from aether_runtime.agents.base import RunContext
from aether_runtime.llm.client import ModelResponse
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from runtime_fakes import PM_CONTEXT, make_spec

SECRET_TEXT = "the completion text must never leave the runtime"
PRICING = {"claude-opus-5-5": {"inputPerMtok": 4, "outputPerMtok": 20, "cachedInputPerMtok": 0.4}}


class Continue:
    def current(self) -> str:
        return "continue"


def response() -> ModelResponse:
    return ModelResponse(
        text=SECRET_TEXT,
        model="claude-opus-5-5",
        stop_reason="end_turn",
        input_tokens=12345,
        output_tokens=678,
        cache_read_tokens=9000,
        cache_write_tokens=100,
        latency_ms=4200,
    )


def context() -> RunContext:
    spec = make_spec("project-manager", input_=PM_CONTEXT, pricing=PRICING)

    async def emit(_e: dict[str, Any]) -> None:
        return None

    return RunContext(spec, emit, Continue())  # type: ignore[arg-type]


@pytest.fixture
def exporter(monkeypatch: pytest.MonkeyPatch) -> InMemorySpanExporter:
    exp = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exp))
    monkeypatch.setattr(telemetry, "_tracer", lambda: provider.get_tracer("test"))
    return exp


async def test_generation_span_carries_usage_and_prompt_version(exporter: InMemorySpanExporter) -> None:
    ctx = context()
    await ctx.record_llm_call(response())
    spans = [s for s in exporter.get_finished_spans() if s.name == "llm.generation"]
    assert len(spans) == 1
    span = spans[0]
    a = dict(span.attributes or {})
    assert a["gen_ai.system"] == "anthropic"
    assert a["gen_ai.response.model"] == "claude-opus-5-5"
    assert a["gen_ai.usage.input_tokens"] == 12345
    assert a["gen_ai.usage.output_tokens"] == 678
    assert a["langfuse.observation.type"] == "generation"
    assert a["langfuse.observation.model.name"] == "claude-opus-5-5"
    assert json.loads(str(a["langfuse.observation.usage_details"])) == {
        "input": 12345,
        "output": 678,
        "cache_read_input_tokens": 9000,
        "cache_creation_input_tokens": 100,
    }
    assert json.loads(str(a["langfuse.observation.cost_details"]))["total"] == pytest.approx(ctx.usage.cost_usd)
    assert ctx.usage.cost_usd > 0
    assert a["langfuse.observation.metadata.prompt_sha256"] == ctx.spec.agent.prompt_sha256
    assert a["langfuse.observation.metadata.agent_version"] == ctx.spec.agent.version
    assert a["langfuse.observation.metadata.agent_key"] == "project-manager"
    assert a["langfuse.observation.metadata.run_id"] == str(ctx.spec.run_id)
    assert a["aether.run_id"] == str(ctx.spec.run_id)
    assert span.end_time is not None and span.start_time is not None
    assert span.end_time - span.start_time == pytest.approx(4200 * 1_000_000, rel=0.05)


async def test_generation_span_has_no_text(exporter: InMemorySpanExporter) -> None:
    await context().record_llm_call(response())
    for span in exporter.get_finished_spans():
        for value in (span.attributes or {}).values():
            assert SECRET_TEXT not in str(value)


async def test_no_tracer_no_error() -> None:
    ctx = context()
    await ctx.record_llm_call(response())
    assert ctx.usage.llm_calls == 1
