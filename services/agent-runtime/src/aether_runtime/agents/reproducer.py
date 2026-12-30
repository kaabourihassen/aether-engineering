"""Scripted bug reproduction (IN-97, M5 AC 4): no model. Re-runs each bug's failing suite fresh in the sandbox.

The executor signs each run and registers it as evidence; the control plane decides from that record whether the
bug reproduced. This agent only reports which signed run belongs to which bug.
"""

from __future__ import annotations

from typing import Any, ClassVar

import httpx

from aether_runtime.agents.base import AgentError, BaseAgent, RunContext
from aether_runtime.clients.executor import ExecutorClient


class BugReproducerAgent(BaseAgent):
    key: ClassVar[str] = "bug-reproducer"
    version: ClassVar[str] = "1.0.0"

    def __init__(self, executor_http: httpx.AsyncClient | None) -> None:
        self._executor_http = executor_http

    async def run(self, ctx: RunContext) -> dict[str, Any]:
        workspace = ctx.input.get("workspace")
        workspace_id = workspace.get("id") if isinstance(workspace, dict) else None
        if not isinstance(workspace_id, str) or not workspace_id:
            raise AgentError("failed", "FATAL", "NO_WORKSPACE", "a reproduction run needs input.workspace.id")
        if self._executor_http is None or ctx.capability_token is None:
            raise AgentError("failed", "FATAL", "EXECUTOR_NOT_CONFIGURED", "the agent runtime has no executor client")
        client = ExecutorClient(self._executor_http, ctx.capability_token)
        results: list[dict[str, str]] = []
        for bug in ctx.input.get("bugs") or []:
            if not isinstance(bug, dict) or not isinstance(bug.get("suite"), str):
                continue
            ctx.check()
            async with ctx.node("reproduce"):
                ctx.next_step()
                request: dict[str, Any] = {"suite": bug["suite"], "fresh": True}
                if isinstance(bug.get("fileCheck"), dict):  # IN-160: the built-in check needs its file and text
                    request["fileCheck"] = bug["fileCheck"]
                record = await client.call(workspace_id, "qa:run-suite", request)
                ctx.usage.tool_calls += 1
                await ctx.message(f"Re-ran {bug['suite']} for bug {bug.get('bugId')}: exit {record.get('exitCode')}")
            results.append({"bugId": str(bug.get("bugId")), "testRunId": str(record["id"])})
        return {"qaReportId": str(ctx.input.get("qaReportId", "")), "results": results}
