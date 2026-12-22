"""DeveloperAgent: backend, frontend, AI and DevOps developer runs as a LangGraph tool loop (IN-66).

The model works the task with the workspace tools its capabilities allow; the platform then verifies the branch
itself (``graphs.tool_loop.verify``) and only a verified branch gets a report. The report's facts the platform
knows — task id, branch, head and the suite runs — are overwritten with the verified values: the model's own claims
about them are never trusted (doc 12 T5 is judged on the same evidence by the control plane).
"""

from __future__ import annotations

import hashlib
import json
import time
import uuid
from typing import Any

import httpx
from langgraph.errors import GraphRecursionError

from aether_runtime.agents.base import AgentError, RunContext
from aether_runtime.agents.files import AgentFile
from aether_runtime.agents.llm_agent import DEFAULT_CONTEXT_BUDGET_TOKENS, LlmAgent, _Guarded
from aether_runtime.clients.executor import ExecutorClient
from aether_runtime.graphs.tool_loop import LoopDeps, LoopState, build_tool_loop, initial_state, passing_records
from aether_runtime.llm import LlmFatal, ModelClient, ModelRefused, ModelResponse
from aether_runtime.llm.client import ToolCall
from aether_runtime.tools.workspace import ToolOutcome, WorkspaceTools

PREVIEW_MAX = 4000  # ToolCallFinishedEvent.outputPreview maxLength
FINAL_PROMPT = (
    "The platform verified the branch: it is committed, clean, and the suites pass on the current head. "
    "Now reply with only the ImplementationReport JSON object for this task: what you changed and why, each "
    "acceptance criterion with its status and evidence, known limitations and new dependencies."
)


class DeveloperAgent(LlmAgent):
    def __init__(
        self,
        agent: AgentFile,
        constitution: str,
        model: ModelClient,
        *,
        executor_http: httpx.AsyncClient | None,
        context_budget_tokens: int = DEFAULT_CONTEXT_BUDGET_TOKENS,
    ) -> None:
        super().__init__(agent, constitution, model, context_budget_tokens=context_budget_tokens)
        self._executor_http = executor_http

    async def run(self, ctx: RunContext) -> dict[str, Any]:
        workspace = ctx.input.get("workspace")
        workspace_id = workspace.get("id") if isinstance(workspace, dict) else None
        if not isinstance(workspace_id, str) or not workspace_id:
            raise AgentError("failed", "FATAL", "NO_WORKSPACE", "a developer run needs input.workspace.id")
        if self._executor_http is None or ctx.capability_token is None:
            raise AgentError("failed", "FATAL", "EXECUTOR_NOT_CONFIGURED", "the agent runtime has no executor client")
        suites = (
            [s for s in (workspace.get("suites") or []) if isinstance(s, str)] if isinstance(workspace, dict) else []
        )
        client = ExecutorClient(self._executor_http, ctx.capability_token)
        tools = WorkspaceTools(client, workspace_id, list(ctx.spec.allowed_tools))
        specs = tools.specs()
        task_input = {k: v for k, v in ctx.input.items() if k != "context"}
        memory = await self.memory_block(ctx, task_input)
        system = [*self.system(ctx), *memory]

        async def act(messages: list[dict[str, Any]]) -> ModelResponse:
            ctx.next_step()
            model, max_tokens, effort = self.preflight(ctx)
            try:
                resp = await _Guarded(self._model, ctx).complete(
                    model=model,
                    system=system,
                    messages=messages,
                    output_schema=None,
                    max_tokens=max_tokens,
                    effort=effort,
                    tools=specs,
                )
            except ModelRefused as e:
                raise AgentError("needs_human", "AGENT_BLOCKED", "MODEL_REFUSAL", str(e)) from e
            except LlmFatal as e:
                raise AgentError("failed", "FATAL", "LLM_REQUEST_REJECTED", str(e)[:4000]) from e
            await ctx.record_llm_call(resp)
            return resp

        async def run_tool(call: ToolCall) -> ToolOutcome:
            event_id = str(uuid.uuid4())
            digest = hashlib.sha256(json.dumps(call.input, sort_keys=True).encode()).hexdigest()
            await ctx.emit("tool_call_started", toolCallId=event_id, tool=call.name, inputDigest=digest)
            started = time.monotonic()
            outcome = await tools.run(call)
            ctx.usage.tool_calls += 1
            finished: dict[str, Any] = {
                "toolCallId": event_id,
                "ok": not outcome.is_error,
                "durationMs": int((time.monotonic() - started) * 1000),
                "outputPreview": outcome.content[:PREVIEW_MAX],
            }
            if outcome.is_error:
                code = outcome.raw.get("code") if isinstance(outcome.raw, dict) else None
                finished["errorCode"] = str(code or "TOOL_ERROR")
            await ctx.emit("tool_call_finished", **finished)
            return outcome

        async def status() -> dict[str, Any]:
            return await client.call(workspace_id, "git:status", {})

        async def finalize(state: LoopState) -> dict[str, Any]:
            report = await self.complete(ctx, FINAL_PROMPT, extra_system=memory, history=state["messages"], tools=specs)
            verified = state["verified"] or {}
            report["taskId"] = str(ctx.input.get("taskId", report.get("taskId", "")))
            report["branch"] = verified.get("branch", report.get("branch"))
            report["headSha"] = verified.get("headSha", report.get("headSha"))
            passing = passing_records(verified, state["suite_records"])
            report["testsExecuted"] = [{"testRunId": str(r["id"]), "suite": suite} for suite, r in passing.items()]
            return report

        deps = LoopDeps(
            first_message=json.dumps(task_input, ensure_ascii=False),
            act=act,
            run_tool=run_tool,
            status=status,
            finalize=finalize,
            denials=lambda: tools.denials,
            check=ctx.check,
            suites=suites,
        )
        graph = build_tool_loop(deps)
        try:
            state = await graph.ainvoke(initial_state(), {"recursion_limit": ctx.spec.limits.max_steps * 3})
        except GraphRecursionError as e:
            raise ctx.limit_error("MAX_STEPS") from e
        final = state.get("final")
        if not isinstance(final, dict):
            raise AgentError("failed", "FATAL", "NO_REPORT", "the developer graph ended without a report")
        return final
