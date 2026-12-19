"""A generic LLM-backed agent (M2b): one schema-forced completion (+ bounded repair) per step. Tools come in M2c/M2d."""

from __future__ import annotations

import asyncio
import json
from typing import Any

from aether_contracts import output_schema

from aether_runtime.agents.base import AgentError, BaseAgent, RunContext
from aether_runtime.agents.files import AgentFile
from aether_runtime.agents.template import TemplateError, render
from aether_runtime.llm import LlmFatal, ModelClient, ModelRefused, ModelResponse, structured_complete
from aether_runtime.llm.anthropic_adapter import MAX_TOKENS_NON_STREAMING

DEFAULT_EFFORT = "medium"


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
    def __init__(self, agent: AgentFile, constitution: str, model: ModelClient) -> None:
        self.agent = agent
        self.constitution = constitution
        self._model = model

    async def run(self, ctx: RunContext) -> dict[str, Any]:
        task_input = {k: v for k, v in ctx.input.items() if k != "context"}
        return await self.complete(ctx, json.dumps(task_input, ensure_ascii=False))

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

    async def complete(self, ctx: RunContext, user: str) -> dict[str, Any]:
        ctx.next_step()
        system = self.system(ctx)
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
        try:
            return await structured_complete(
                _Guarded(self._model, ctx),
                model=model,
                system=system,
                user=user,
                schema=output_schema(ctx.spec.agent.output_schema),
                max_tokens=min(MAX_TOKENS_NON_STREAMING, remaining),
                effort=policy.effort or DEFAULT_EFFORT,
                on_call=ctx.record_llm_call,
            )
        except ModelRefused as e:
            raise AgentError("needs_human", "AGENT_BLOCKED", "MODEL_REFUSAL", str(e)) from e
        except LlmFatal as e:
            raise AgentError("failed", "FATAL", "LLM_REQUEST_REJECTED", str(e)[:4000]) from e
