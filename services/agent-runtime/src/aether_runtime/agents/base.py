"""Agent abstractions (blueprint 04 §3). M1 ships the plumbing; LangGraph-based agents plug in from M2."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, ClassVar, Literal, Protocol

from aether_contracts import RunSpec

if TYPE_CHECKING:
    from aether_runtime.llm.client import ModelResponse
    from aether_runtime.memory import MemoryClient


class RunInterrupted(Exception):
    """Base for control-plane directives that stop an agent at the next safe point."""


class RunCancelled(RunInterrupted):
    pass


class RunPaused(RunInterrupted):
    pass


class LeaseLost(RunInterrupted):
    """The control plane no longer considers this attempt active. Stop without reporting."""


class AgentError(Exception):
    """An agent-level failure with a classified outcome (blueprint 04 §8)."""

    def __init__(
        self, status: Literal["failed", "needs_human", "blocked"], error_class: str, code: str, message: str
    ) -> None:
        super().__init__(message)
        self.status = status
        self.error_class = error_class
        self.code = code


@dataclass
class UsageMeter:
    input_tokens: int = 0
    output_tokens: int = 0
    cached_input_tokens: int = 0
    cache_write_tokens: int = 0
    cost_usd: float = 0.0
    llm_calls: int = 0
    tool_calls: int = 0
    started: float = field(default_factory=time.monotonic)

    def wire(self) -> dict[str, Any]:
        return {
            "inputTokens": self.input_tokens,
            "outputTokens": self.output_tokens,
            "cachedInputTokens": self.cached_input_tokens,
            "cacheWriteTokens": self.cache_write_tokens,
            "costUsd": round(self.cost_usd, 6),
            "llmCalls": self.llm_calls,
            "toolCalls": self.tool_calls,
            "durationMs": int((time.monotonic() - self.started) * 1000),
        }


class DirectiveSource(Protocol):
    def current(self) -> Literal["continue", "pause", "cancel", "lost"]: ...


class RunContext:
    """What an agent sees of its run: input/spec, event emission, usage, and cooperative interruption."""

    def __init__(
        self,
        spec: RunSpec,
        emit: Callable[[dict[str, Any]], Awaitable[None]],
        directives: DirectiveSource,
        *,
        clock: Callable[[], float] = time.monotonic,
        memory: MemoryClient | None = None,
        capability_token: Callable[[], str] | None = None,
    ) -> None:
        self.spec = spec
        # IN-65: the run's current capability token (the lease keeper renews it), for executor calls.
        self.capability_token = capability_token
        # Scoped memory search (IN-27): only for runs allowed memory.search, and only when embeddings are configured.
        self.memory = memory if "memory.search" in spec.allowed_tools else None
        self.step = 0
        self.usage = UsageMeter()
        self._emit = emit
        self._directives = directives
        self._clock = clock
        self._started = clock()
        # Spend of earlier attempts (control plane's llm_calls) counts against this run's limits, never reported again.
        self._prior_cost = spec.spent.cost_usd if spec.spent else 0.0
        self._prior_output_tokens = spec.spent.output_tokens if spec.spent else 0

    def total_cost(self) -> float:
        return self._prior_cost + self.usage.cost_usd

    def total_output_tokens(self) -> int:
        return self._prior_output_tokens + self.usage.output_tokens

    @property
    def input(self) -> dict[str, Any]:
        return self.spec.input

    def check(self) -> None:
        """Raise if the control plane asked this run to stop or its wall clock ran out. Called at every safe point."""
        d = self._directives.current()
        if d == "cancel":
            raise RunCancelled()
        if d == "pause":
            raise RunPaused()
        if d == "lost":
            raise LeaseLost()
        if self.wall_clock_remaining() <= 0:
            raise self.limit_error("WALL_CLOCK")

    def wall_clock_remaining(self) -> float:
        return self.spec.limits.wall_clock_sec - (self._clock() - self._started)

    def limit_error(self, code: Literal["MAX_STEPS", "MAX_COST", "MAX_OUTPUT_TOKENS", "WALL_CLOCK"]) -> AgentError:
        limits = self.spec.limits
        detail = {
            "MAX_STEPS": f"exceeded {limits.max_steps} steps",
            "MAX_COST": f"estimated cost ${self.total_cost():.4f} reached the ${limits.max_cost_usd} limit",
            "MAX_OUTPUT_TOKENS": f"{self.total_output_tokens()} output tokens exceeded {limits.max_output_tokens}",
            "WALL_CLOCK": f"exceeded the {limits.wall_clock_sec} s wall clock",
        }[code]
        return AgentError("needs_human", "LIMIT_EXCEEDED", code, detail)

    def _price(self, model: str) -> dict[str, float] | None:
        pricing = self.spec.pricing or {}
        price = pricing.get(model)
        if price is None and pricing:
            # A served fallback model the claim did not price: estimate with the dearest known price (IN-19).
            price = max(pricing.values(), key=lambda p: p.input_per_mtok + p.output_per_mtok)
        if price is None:
            return None
        return {
            "inputPerMtok": price.input_per_mtok,
            "outputPerMtok": price.output_per_mtok,
            "cachedInputPerMtok": price.cached_input_per_mtok,
        }

    async def record_llm_call(self, resp: ModelResponse) -> None:
        """Meter one model call, emit its llm_call event, then enforce the cost and output-token limits."""
        from aether_runtime.llm.pricing import estimate_cost
        from aether_runtime.telemetry import record_generation

        price = self._price(resp.model)
        cost = estimate_cost(resp, price) if price else 0.0
        agent = self.spec.agent
        models = agent.model_policy.models
        record_generation(
            run_id=str(self.spec.run_id),
            agent_key=agent.key,
            agent_version=agent.version,
            prompt_sha256=agent.prompt_sha256,
            purpose=self.spec.purpose,
            requested_model=models.primary if models else None,
            resp=resp,
            cost_usd=cost,
        )
        u = self.usage
        u.input_tokens += resp.input_tokens
        u.output_tokens += resp.output_tokens
        u.cached_input_tokens += resp.cache_read_tokens
        u.cache_write_tokens += resp.cache_write_tokens
        u.cost_usd += cost
        u.llm_calls += 1
        await self.emit(
            "llm_call",
            model=resp.model,
            usage={
                "inputTokens": resp.input_tokens,
                "outputTokens": resp.output_tokens,
                "cachedInputTokens": resp.cache_read_tokens,
                "cacheWriteTokens": resp.cache_write_tokens,
                "costUsd": round(cost, 6),
                "llmCalls": 1,
                "toolCalls": 0,
                "durationMs": resp.latency_ms,
            },
            latencyMs=resp.latency_ms,
            stopReason=resp.stop_reason,
        )
        limits = self.spec.limits
        if self.total_cost() > limits.max_cost_usd:
            raise self.limit_error("MAX_COST")
        if self.total_output_tokens() > limits.max_output_tokens:
            raise self.limit_error("MAX_OUTPUT_TOKENS")

    async def emit(self, event_type: str, **fields: Any) -> None:
        await self._emit(
            {
                "eventId": str(uuid.uuid4()),
                "at": datetime.now(UTC).isoformat(),
                "step": self.step,
                "type": event_type,
                **fields,
            }
        )

    async def message(self, text: str) -> None:
        await self.emit("message", role="assistant", text=text[:20000])

    @asynccontextmanager
    async def node(self, name: str) -> AsyncIterator[None]:
        await self.emit("node", node=name, phase="enter")
        yield
        await self.emit("node", node=name, phase="exit")

    def next_step(self) -> int:
        self.step += 1
        if self.step > self.spec.limits.max_steps:
            raise self.limit_error("MAX_STEPS")
        return self.step

    async def sleep(self, seconds: float) -> None:
        """Interruptible wait: checks directives at least every 0.25 s."""
        deadline = time.monotonic() + seconds
        while (remaining := deadline - time.monotonic()) > 0:
            self.check()
            await asyncio.sleep(min(0.25, remaining))
        self.check()


class BaseAgent:
    """An agent is identified by key@version and turns a RunContext into a structured output."""

    key: ClassVar[str]
    version: ClassVar[str]

    async def run(self, ctx: RunContext) -> dict[str, Any]:
        raise NotImplementedError
