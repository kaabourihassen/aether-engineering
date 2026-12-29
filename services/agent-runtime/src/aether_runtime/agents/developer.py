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
from collections.abc import Awaitable, Callable
from typing import Any

import httpx
import jsonschema
from aether_contracts import output_schema
from langgraph.errors import GraphRecursionError

from aether_runtime.agents.base import AgentError, RunContext
from aether_runtime.agents.files import AgentFile
from aether_runtime.agents.llm_agent import DEFAULT_CONTEXT_BUDGET_TOKENS, LlmAgent, _Guarded
from aether_runtime.clients.executor import ExecutorClient
from aether_runtime.graphs.tool_loop import (
    SUITE_TOOL,
    LoopDeps,
    LoopState,
    build_tool_loop,
    initial_state,
    missing_evidence,
    passing_records,
)
from aether_runtime.llm import LlmFatal, ModelClient, ModelRefused, ModelResponse
from aether_runtime.llm.client import ToolCall, ToolSpec
from aether_runtime.llm.tool_session import SessionResult, ToolResult, ToolSessionClient
from aether_runtime.tools.workspace import MAX_DENIALS, ToolOutcome, WorkspaceTools

PREVIEW_MAX = 4000  # ToolCallFinishedEvent.outputPreview maxLength
FINAL_PROMPT = (
    "The platform verified the branch: it is committed, clean, and the suites pass on the current head. "
    "Now reply with only the ImplementationReport JSON object for this task: what you changed and why, each "
    "acceptance criterion with its status and evidence, known limitations and new dependencies."
)


class DeveloperAgent(LlmAgent):
    """Hooks for agents built on this loop (IN-92): ``final_prompt``, ``branch_state``, ``missing``, ``finish``."""

    final_prompt = FINAL_PROMPT
    # M5c: the tool whose successful results are collected as the run's evidence records, on both paths.
    record_tool = SUITE_TOOL

    def records_of(self, raw: dict[str, Any]) -> list[dict[str, Any]]:
        return [raw]

    async def branch_state(self, client: ExecutorClient, workspace_id: str) -> dict[str, Any]:
        """The executor's own view of the branch, which verify judges."""
        return await client.call(workspace_id, "git:status", {})

    def missing(self, status: dict[str, Any], records: list[dict[str, Any]], suites: list[str]) -> list[str]:
        return missing_evidence(status, records, suites)

    def report_gaps(self, ctx: RunContext, report: dict[str, Any]) -> list[str]:
        """IN-145: what the report leaves out that the platform would refuse; asked for once more before it is sent."""
        return []

    def _again(self, gaps: list[str]) -> str:
        return "Your report is incomplete: " + "; ".join(gaps) + ". " + self.final_prompt

    def finish(
        self, ctx: RunContext, report: dict[str, Any], verified: dict[str, Any], records: list[dict[str, Any]]
    ) -> dict[str, Any]:
        """The facts the platform knows replace the model's."""
        report["taskId"] = str(ctx.input.get("taskId", report.get("taskId", "")))
        report["branch"] = verified.get("branch", report.get("branch"))
        report["headSha"] = verified.get("headSha", report.get("headSha"))
        passing = passing_records(verified, records)
        report["testsExecuted"] = [{"testRunId": str(r["id"]), "suite": suite} for suite, r in passing.items()]
        return report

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
            raise AgentError("failed", "FATAL", "NO_WORKSPACE", "this run needs input.workspace.id")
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
            return await self.branch_state(client, workspace_id)

        async def finalize(state: LoopState) -> dict[str, Any]:
            report = await self.complete(
                ctx, self.final_prompt, extra_system=memory, history=state["messages"], tools=specs
            )
            if gaps := self.report_gaps(ctx, report):
                report = await self.complete(
                    ctx, self._again(gaps), extra_system=memory, history=state["messages"], tools=specs
                )
            return self.finish(ctx, report, state["verified"] or {}, state["suite_records"])

        if isinstance(self._model, ToolSessionClient):
            return await self._run_in_session(ctx, self._model, task_input, system, tools, run_tool, status, suites)

        deps = LoopDeps(
            first_message=json.dumps(task_input, ensure_ascii=False),
            act=act,
            run_tool=run_tool,
            status=status,
            finalize=finalize,
            denials=lambda: tools.denials,
            check=ctx.check,
            suites=suites,
            missing=self.missing,
            record_tool=self.record_tool,
            records_of=self.records_of,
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

    async def _run_in_session(
        self,
        ctx: RunContext,
        model_client: ToolSessionClient,
        task_input: dict[str, Any],
        system: list[str],
        tools: WorkspaceTools,
        run_tool: Callable[[ToolCall], Awaitable[ToolOutcome]],
        status: Callable[[], Awaitable[dict[str, Any]]],
        suites: list[str],
    ) -> dict[str, Any]:
        """IN-71: Claude Code runs the tool loop; verify, feedback and the verified report stay the platform's."""
        handler = _SessionHandler(ctx, tools, run_tool, self.record_tool, self.records_of)
        model, _max_tokens, effort = self.preflight(ctx)
        report_schema = output_schema(ctx.spec.agent.output_schema)
        session = model_client.open_session(
            model=model,
            system=system,
            effort=effort,
            handler=handler,
            max_tool_calls=ctx.spec.limits.max_steps,
            timeout_s=max(ctx.wall_clock_remaining(), 1.0),
            on_message=ctx.record_llm_call,  # final review I4: each model message is metered and limited as it comes
        )
        async with session:
            prompt = json.dumps(task_input, ensure_ascii=False)
            verified: dict[str, Any] | None = None
            for attempt in range(MAX_VERIFY + 1):
                ctx.check()
                result = await self._session_turn(ctx, session, prompt)
                handler.raise_if_stopped(result.stopped)
                current = await status()
                missing = self.missing(current, handler.records, suites)
                if not missing:
                    verified = current
                    break
                if attempt == MAX_VERIFY:
                    raise AgentError("needs_human", "AGENT_BLOCKED", "VERIFY_FAILED", "; ".join(missing)[:4000])
                prompt = (
                    "The platform checked the branch and the task is not finished: "
                    + "; ".join(missing)
                    + ". Continue with the tools, then stop when it is done."
                )
            assert verified is not None
            ctx.check()
            prompt = self.final_prompt
            for ask in range(2):
                final = await self._session_turn(ctx, session, prompt, output_schema=report_schema)
                handler.raise_if_stopped(final.stopped)
                report = final.structured if isinstance(final.structured, dict) else _parse_object(final.text)
                try:
                    jsonschema.Draft202012Validator(report_schema).validate(report)
                except jsonschema.ValidationError as e:
                    raise AgentError("failed", "OUTPUT_SCHEMA_VIOLATION", "REPORT_INVALID", e.message[:4000]) from e
                gaps = self.report_gaps(ctx, report)
                if not gaps or ask:
                    break
                prompt = self._again(gaps)
        return self.finish(ctx, report, verified, handler.records)

    async def _session_turn(
        self, ctx: RunContext, session: Any, prompt: str, *, output_schema: dict[str, Any] | None = None
    ) -> SessionResult:
        try:
            result: SessionResult = await session.turn(
                prompt, output_schema=output_schema, timeout_s=max(ctx.wall_clock_remaining(), 1.0)
            )
        except ModelRefused as e:
            raise AgentError("needs_human", "AGENT_BLOCKED", "MODEL_REFUSAL", str(e)) from e
        except LlmFatal as e:
            raise AgentError("failed", "FATAL", "LLM_REQUEST_REJECTED", str(e)[:4000]) from e
        return result


MAX_VERIFY = 2


def _parse_object(text: str) -> dict[str, Any]:
    try:
        value = json.loads(text)
    except ValueError as e:
        raise AgentError("failed", "OUTPUT_SCHEMA_VIOLATION", "REPORT_INVALID", "the report is not JSON") from e
    if not isinstance(value, dict):
        raise AgentError("failed", "OUTPUT_SCHEMA_VIOLATION", "REPORT_INVALID", "the report is not an object")
    return value


class _SessionHandler:
    """The session's tools: every call runs here, through WorkspaceTools, with the run's current token (IN-70).

    Anything that must end the run (a directive, the step or cost limit, three denials, a lost lease or the executor
    down) is kept and answered with an error result; the session is then stopped and the error re-raised after the
    turn, outside the bridge's connection handler.
    """

    def __init__(
        self,
        ctx: RunContext,
        tools: WorkspaceTools,
        run_tool: Callable[[ToolCall], Awaitable[ToolOutcome]],
        record_tool: str = SUITE_TOOL,
        records_of: Callable[[dict[str, Any]], list[dict[str, Any]]] = lambda raw: [raw],
    ) -> None:
        self._record_tool = record_tool
        self._records_of = records_of
        self._ctx = ctx
        self._tools = tools
        self._run_tool = run_tool
        self.records: list[dict[str, Any]] = []
        self.error: BaseException | None = None

    def specs(self) -> list[ToolSpec]:
        return self._tools.specs()

    async def call(self, name: str, arguments: dict[str, Any]) -> ToolResult:
        if self.error is not None:
            return ToolResult("The run is ending.", True)
        try:
            self._ctx.check()
            self._ctx.next_step()
            outcome = await self._run_tool(ToolCall(id=str(uuid.uuid4()), name=name, input=arguments))
        except BaseException as e:
            self.error = e
            return ToolResult("The run is ending.", True)
        if name == self._record_tool and not outcome.is_error and isinstance(outcome.raw, dict):
            self.records.extend(self._records_of(outcome.raw))
        if self._tools.denials >= MAX_DENIALS:
            self.error = AgentError(
                "needs_human",
                "POLICY_DENIED",
                "POLICY_DENIALS",
                f"{self._tools.denials} workspace tool calls were denied by policy",
            )
        return ToolResult(outcome.content, outcome.is_error)

    def stop_reason(self) -> str | None:
        return type(self.error).__name__ if self.error is not None else None

    def raise_if_stopped(self, stopped: str) -> None:
        if self.error is not None:
            raise self.error
        if stopped == "max_steps":
            raise self._ctx.limit_error("MAX_STEPS")
        if stopped != "done":
            raise AgentError("failed", "FATAL", "SESSION_STOPPED", f"the Claude Code session stopped: {stopped}")
