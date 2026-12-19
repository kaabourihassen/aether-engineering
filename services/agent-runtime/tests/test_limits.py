"""AC 8: per-run limits stop a looping LLM agent with LIMIT_EXCEEDED, one limit at a time, with every call accounted."""

from __future__ import annotations

from typing import Any

import pytest
from aether_runtime.agents.base import AgentError, RunContext
from aether_runtime.agents.llm_agent import LlmAgent
from aether_runtime.agents.registry import AgentRegistry
from runtime_fakes import AGENTS_DIR, PM_CONTEXT, FakeModel, events_of, fixture_output, make_spec


class LoopingAgent(LlmAgent):
    """Test-only: asks the model again and again, never finishing on its own."""

    async def run(self, ctx: RunContext) -> dict[str, Any]:
        while True:
            await self.complete(ctx, "{}")


def plan_model(**kw: Any) -> FakeModel:
    """Always answers with a valid ProjectPlan, so each complete() is exactly one call (no repairs)."""
    return FakeModel(fixture_output("ProjectPlan"), **kw)


class Continue:
    def current(self) -> str:
        return "continue"


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


LIMITS = {"maxSteps": 1000, "maxCostUsd": 1000, "wallClockSec": 3600, "maxOutputTokens": 1_000_000}
PRICING = {"claude-opus-5-5": {"inputPerMtok": 1000, "outputPerMtok": 0, "cachedInputPerMtok": 0}}


async def run_until_stopped(
    model: FakeModel, limits: dict[str, Any], clock: FakeClock | None = None
) -> tuple[AgentError, RunContext, list[dict[str, Any]]]:
    spec = make_spec("project-manager", input_=PM_CONTEXT, limits={**LIMITS, **limits}, pricing=PRICING)
    emitted: list[dict[str, Any]] = []

    async def emit(e: dict[str, Any]) -> None:
        emitted.append(e)

    ctx = RunContext(spec, emit, Continue(), clock=clock or FakeClock())  # type: ignore[arg-type]
    base = AgentRegistry.load(AGENTS_DIR, model=model).create(spec)
    assert isinstance(base, LlmAgent)
    agent = LoopingAgent(base.agent, base.constitution, model)
    with pytest.raises(AgentError) as exc:
        await agent.run(ctx)
    assert (exc.value.status, exc.value.error_class) == ("needs_human", "LIMIT_EXCEEDED")
    return exc.value, ctx, emitted


def assert_every_call_accounted(model: FakeModel, ctx: RunContext, emitted: list[dict[str, Any]], n: int) -> None:
    assert len(model.calls) == n
    assert ctx.usage.llm_calls == n
    assert len(events_of(emitted, "llm_call")) == n
    assert ctx.usage.input_tokens == n * model.input_tokens
    assert ctx.usage.wire()["llmCalls"] == n


async def test_max_steps() -> None:
    model = plan_model()
    err, ctx, emitted = await run_until_stopped(model, {"maxSteps": 5})
    assert err.code == "MAX_STEPS"
    assert_every_call_accounted(model, ctx, emitted, 5)
    assert ctx.step == 6


async def test_max_cost_stops_on_the_call_that_crosses_it() -> None:
    model = plan_model(input_tokens=1000)  # 1000 tokens x $1000/Mtok = $1.00 per call
    err, ctx, emitted = await run_until_stopped(model, {"maxCostUsd": 2.5})
    assert err.code == "MAX_COST"
    assert_every_call_accounted(model, ctx, emitted, 3)
    assert ctx.usage.cost_usd == pytest.approx(3.0)


async def test_max_output_tokens() -> None:
    model = plan_model(output_tokens=5)
    err, ctx, emitted = await run_until_stopped(model, {"maxOutputTokens": 12})
    assert err.code == "MAX_OUTPUT_TOKENS"
    assert_every_call_accounted(model, ctx, emitted, 3)
    assert ctx.usage.output_tokens == 15


async def test_wall_clock() -> None:
    clock = FakeClock()

    def tick() -> None:
        clock.now += 0.6

    model = plan_model(on_call=tick)
    err, ctx, emitted = await run_until_stopped(model, {"wallClockSec": 1}, clock)
    assert err.code == "WALL_CLOCK"
    assert_every_call_accounted(model, ctx, emitted, 2)


async def test_output_token_budget_caps_each_call() -> None:
    model = plan_model(output_tokens=5)
    await run_until_stopped(model, {"maxOutputTokens": 12})
    assert [c["max_tokens"] for c in model.calls] == [12, 7, 2]
