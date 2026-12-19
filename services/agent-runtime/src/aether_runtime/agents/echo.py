"""Deterministic walking-skeleton agent (M1). No LLM, no tools: it exercises claim → heartbeat → events → complete."""

from __future__ import annotations

from typing import Any, ClassVar

from aether_runtime.agents.base import AgentError, BaseAgent, RunContext

MAX_DURATION_SECONDS = 600


class EchoAgent(BaseAgent):
    key: ClassVar[str] = "echo"
    version: ClassVar[str] = "0.1.0"

    async def run(self, ctx: RunContext) -> dict[str, Any]:
        duration = ctx.input.get("durationSeconds", 3)
        if not isinstance(duration, int | float) or not 0 <= duration <= MAX_DURATION_SECONDS:
            raise AgentError(
                "failed", "OUTPUT_SCHEMA_VIOLATION", "INVALID_INPUT", "durationSeconds must be between 0 and 600"
            )
        message = str(ctx.input.get("message", "hello from the walking skeleton"))[:1000]

        async with ctx.node("gather_context"):
            ctx.next_step()
            await ctx.message(f"Echo agent received purpose '{ctx.spec.purpose}'.")

        async with ctx.node("act"):
            ticks = max(1, int(duration))
            for i in range(ticks):
                ctx.next_step()
                await ctx.sleep(duration / ticks)
                await ctx.message(f"Working… {i + 1}/{ticks}")

        async with ctx.node("finalize"):
            ctx.next_step()
        return {"echo": message, "steps": ctx.step}
