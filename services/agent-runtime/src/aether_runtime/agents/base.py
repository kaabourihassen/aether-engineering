"""Agent abstractions (blueprint 04 §3). M1 ships the plumbing; LangGraph-based agents plug in from M2."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, ClassVar, Literal, Protocol

from aether_contracts import RunSpec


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
    cost_usd: float = 0.0
    llm_calls: int = 0
    tool_calls: int = 0
    started: float = field(default_factory=time.monotonic)

    def wire(self) -> dict[str, Any]:
        return {
            "inputTokens": self.input_tokens,
            "outputTokens": self.output_tokens,
            "cachedInputTokens": self.cached_input_tokens,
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
        self, spec: RunSpec, emit: Callable[[dict[str, Any]], Awaitable[None]], directives: DirectiveSource
    ) -> None:
        self.spec = spec
        self.step = 0
        self.usage = UsageMeter()
        self._emit = emit
        self._directives = directives

    @property
    def input(self) -> dict[str, Any]:
        return self.spec.input

    def check(self) -> None:
        """Raise if the control plane asked this run to stop. Agents call this at every safe point."""
        d = self._directives.current()
        if d == "cancel":
            raise RunCancelled()
        if d == "pause":
            raise RunPaused()
        if d == "lost":
            raise LeaseLost()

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
            raise AgentError(
                "needs_human", "LIMIT_EXCEEDED", "MAX_STEPS", f"exceeded {self.spec.limits.max_steps} steps"
            )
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
