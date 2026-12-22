"""A generic LLM-backed agent (M2b): one schema-forced completion (+ bounded repair) per step."""

from __future__ import annotations

import asyncio
import json
from typing import Any

from aether_contracts import output_schema

from aether_runtime.agents.base import AgentError, BaseAgent, RunContext
from aether_runtime.agents.files import AgentFile
from aether_runtime.agents.template import TemplateError, render
from aether_runtime.llm import LlmFatal, ModelClient, ModelRefused, ModelResponse, ToolSpec, structured_complete
from aether_runtime.llm.anthropic_adapter import MAX_TOKENS_NON_STREAMING
from aether_runtime.memory.context import build_memory_block, memory_query

DEFAULT_EFFORT = "medium"
DEFAULT_CONTEXT_BUDGET_TOKENS = 100_000


class _Guarded:
    """Checks directives and limits before every model call (repairs included) and bounds each by the wall clock."""

    def __init__(self, inner: ModelClient, ctx: RunContext) -> None:
        self._inner = inner
        self._ctx = ctx

    async def complete(self, **kwargs: Any) -> ModelResponse:
        self._ctx.check()
        try:
            return await asyncio.wait_for(self._inner.complete(**kwargs), timeout=self._ctx.wall_clock_remaining())
        except TimeoutError as e:
            raise self._ctx.limit_error("WALL_CLOCK") from e


class LlmAgent(BaseAgent):
    def __init__(
        self,
        agent: AgentFile,
        constitution: str,
        model: ModelClient,
        *,
        context_budget_tokens: int = DEFAULT_CONTEXT_BUDGET_TOKENS,
    ) -> None:
        self.agent = agent
        self.constitution = constitution
        self._model = model
        self.context_budget_tokens = context_budget_tokens

    async def run(self, ctx: RunContext) -> dict[str, Any]:
        task_input = {k: v for k, v in ctx.input.items() if k != "context"}
        return await self.complete(
            ctx, json.dumps(task_input, ensure_ascii=False), extra_system=await self.memory_block(ctx, task_input)
        )

    async def memory_block(self, ctx: RunContext, task_input: dict[str, Any]) -> list[str]:
        """IN-37: a budgeted memory block after the prompt, for runs allowed memory.search with a purpose query."""
        if ctx.memory is None:
            return []
        query = memory_query(ctx.spec.purpose, task_input)
        if not query:
            return []
        block = await build_memory_block(
            ctx.memory, query, budget_tokens=self.context_budget_tokens, has_task=ctx.spec.task_id is not None
        )
        return [block] if block else []

    def system(self, ctx: RunContext) -> list[str]:
        d = self.agent.definition
        context = ctx.input.get("context", {})
        if not isinstance(context, dict):
            raise AgentError("failed", "FATAL", "PROMPT_RENDER_ERROR", "run input 'context' must be an object")
        values = {
            **context,
            "agent": {
                "key": d.key,
                "version": d.version,
                "display_name": d.display_name,
                "output_schema": ctx.spec.agent.output_schema,
            },
        }
        try:
            return [render(self.constitution, values), render(self.agent.prompt, values)]
        except TemplateError as e:
            raise AgentError("failed", "FATAL", "PROMPT_RENDER_ERROR", str(e)) from e

    def preflight(self, ctx: RunContext) -> tuple[str, int, str]:
        """The model, max_tokens and effort of the next call, after the price, cost and output-token checks."""
        policy = ctx.spec.agent.model_policy
        if policy.models is None:
            raise AgentError("failed", "FATAL", "MODEL_NOT_RESOLVED", f"no model resolved for alias {policy.primary}")
        model = policy.models.primary
        if ctx.spec.limits.max_cost_usd > 0 and model not in (ctx.spec.pricing or {}):
            # Without a price the cost limit could not be enforced (IN-21): refuse rather than fail open.
            raise AgentError("needs_human", "POLICY_DENIED", "MODEL_UNPRICED", f"no price for {model} in the run spec")
        if ctx.spec.limits.max_cost_usd > 0 and ctx.total_cost() >= ctx.spec.limits.max_cost_usd:
            raise ctx.limit_error("MAX_COST")
        remaining = ctx.spec.limits.max_output_tokens - ctx.total_output_tokens()
        if remaining <= 0:
            raise ctx.limit_error("MAX_OUTPUT_TOKENS")
        return model, min(MAX_TOKENS_NON_STREAMING, remaining), policy.effort or DEFAULT_EFFORT

    async def complete(
        self,
        ctx: RunContext,
        user: str,
        *,
        extra_system: list[str] | None = None,
        history: list[dict[str, Any]] | None = None,
        tools: list[ToolSpec] | None = None,
    ) -> dict[str, Any]:
        ctx.next_step()
        system = [*self.system(ctx), *(extra_system or [])]
        model, max_tokens, effort = self.preflight(ctx)
        try:
            return await structured_complete(
                _Guarded(self._model, ctx),
                model=model,
                system=system,
                user=user,
                schema=output_schema(ctx.spec.agent.output_schema),
                max_tokens=max_tokens,
                effort=effort,
                on_call=ctx.record_llm_call,
                history=history,
                tools=tools,
            )
        except ModelRefused as e:
            raise AgentError("needs_human", "AGENT_BLOCKED", "MODEL_REFUSAL", str(e)) from e
        except LlmFatal as e:
            raise AgentError("failed", "FATAL", "LLM_REQUEST_REJECTED", str(e)[:4000]) from e
