"""DeveloperAgent with the Claude Code provider: the tool loop runs inside a session (IN-71).

A fake session client replays scripted turns; each turn's tool calls go through the agent's real tool handler
(WorkspaceTools against the fake executor), so verify, the report overwrite, events and limits are the real ones.
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from aether_contracts import output_schema
from aether_runtime.agents.base import AgentError
from aether_runtime.llm.client import ModelResponse
from aether_runtime.llm.tool_session import SessionResult, ToolHandler
from runtime_fakes import events_of
from test_developer_agent import COMMIT, SUITE, WRITE, Directives, report, setup


def usage() -> ModelResponse:
    return ModelResponse(
        text="",
        model="claude-opus-5-5",
        stop_reason="end_turn",
        input_tokens=10,
        output_tokens=20,
        cache_read_tokens=0,
        cache_write_tokens=0,
        latency_ms=5,
    )


class FakeSession:
    def __init__(self, client: FakeSessionClient, handler: ToolHandler, max_tool_calls: int) -> None:
        self.client = client
        self.handler = handler
        self.max_tool_calls = max_tool_calls
        self.calls = 0

    async def __aenter__(self) -> FakeSession:
        return self

    async def __aexit__(self, *exc: object) -> None:
        self.client.closed = True

    async def turn(
        self, prompt: str, *, output_schema: dict[str, Any] | None = None, timeout_s: float | None = None
    ) -> SessionResult:
        self.client.prompts.append((prompt, output_schema))
        self.client.timeouts.append(timeout_s)
        if self.client.on_message:
            await self.client.on_message(usage())
        step = self.client.turns.pop(0)
        sid = "s-1"
        for call in step.get("calls", []):
            if self.calls >= self.max_tool_calls:
                return SessionResult(sid, "", None, usage(), "max_steps", self.calls)
            self.calls += 1
            await self.handler.call(call["name"], call.get("input", {}))
            if self.handler.stop_reason():
                return SessionResult(sid, "", None, usage(), "stopped", self.calls)
        structured = step.get("structured")
        text = json.dumps(structured) if structured is not None else step.get("text", "done")
        return SessionResult(sid, text, structured, usage(), "done", self.calls)


class FakeSessionClient:
    """Stands in for ClaudeCodeModelClient: open_session(...) only."""

    def __init__(self, turns: list[dict[str, Any]]) -> None:
        self.turns = turns
        self.prompts: list[tuple[str, dict[str, Any] | None]] = []
        self.opened: dict[str, Any] = {}
        self.closed = False
        self.timeouts: list[float | None] = []
        self.on_message: Any = None

    async def complete(self, **kw: Any) -> ModelResponse:
        raise AssertionError("the session path must not call complete()")

    def open_session(
        self, *, handler: ToolHandler, max_tool_calls: int, on_message: Any = None, **kw: Any
    ) -> FakeSession:
        self.on_message = on_message
        self.opened = {"max_tool_calls": max_tool_calls, "tools": [s.name for s in handler.specs()], **kw}
        return FakeSession(self, handler, max_tool_calls)


WORK = {"calls": [{"name": "ws_list_files"}, WRITE, COMMIT, SUITE]}
FINAL = {"structured": report()}


async def test_a_verified_branch_yields_the_report_with_platform_values() -> None:
    model = FakeSessionClient([WORK, FINAL])
    agent, ctx, fake, emitted = setup([], model=model)  # type: ignore[arg-type]
    out = await agent.run(ctx)
    assert out["headSha"] == fake.head and out["branch"] == fake.status()["branch"]
    assert out["testsExecuted"] == [{"testRunId": fake.records[-1]["id"], "suite": "unit"}]
    first, final = model.prompts
    assert json.loads(first[0])["taskId"] == run_task_id() and first[1] is None
    assert final[1] == output_schema(ctx.spec.agent.output_schema)
    assert model.closed
    assert (
        "ws_git_commit" in model.opened["tools"] and model.opened["model"] == ctx.spec.agent.model_policy.models.primary
    )
    started = events_of(emitted, "tool_call_started")
    assert [e["tool"] for e in started] == ["ws_list_files", "ws_write_file", "ws_git_commit", "qa_run_suite"]
    assert len(events_of(emitted, "tool_call_finished")) == 4
    assert len(events_of(emitted, "llm_call")) == 2
    assert all(t == "Bearer cap-token" for t in fake.tokens)


def run_task_id() -> str:
    from test_developer_agent import TASK

    return TASK


async def test_verify_feedback_resumes_at_most_twice_then_escalates() -> None:
    model = FakeSessionClient([{"calls": [WRITE]}, {"calls": []}, {"calls": []}])
    agent, ctx, _, _ = setup([], model=model)  # type: ignore[arg-type]
    with pytest.raises(AgentError) as exc:
        await agent.run(ctx)
    assert (exc.value.status, exc.value.code) == ("needs_human", "VERIFY_FAILED")
    feedback = [p for p, _ in model.prompts[1:]]
    assert len(feedback) == 2 and all("not finished" in p for p in feedback)
    assert "uncommitted changes" in feedback[0]


async def test_feedback_then_success() -> None:
    model = FakeSessionClient([{"calls": [WRITE, COMMIT]}, {"calls": [SUITE]}, FINAL])
    agent, ctx, fake, _ = setup([], model=model)  # type: ignore[arg-type]
    out = await agent.run(ctx)
    assert out["headSha"] == fake.head
    assert "qa_run_suite" in model.prompts[1][0]


async def test_the_step_limit_ends_max_steps() -> None:
    model = FakeSessionClient([{"calls": [{"name": "ws_list_files"}] * 500}])
    agent, ctx, _, _ = setup([], model=model)  # type: ignore[arg-type]
    with pytest.raises(AgentError) as exc:
        await agent.run(ctx)
    assert exc.value.code == "MAX_STEPS"
    assert model.opened["max_tool_calls"] == ctx.spec.limits.max_steps


async def test_three_policy_denials_escalate() -> None:
    curl = {"name": "ws_exec", "input": {"argv": ["curl", "x"], "phase": "test"}}
    model = FakeSessionClient([{"calls": [curl, curl, curl, curl]}])
    agent, ctx, _, _ = setup([], model=model)  # type: ignore[arg-type]
    with pytest.raises(AgentError) as exc:
        await agent.run(ctx)
    assert (exc.value.error_class, exc.value.code) == ("POLICY_DENIED", "POLICY_DENIALS")


async def test_a_cancel_directive_stops_the_session() -> None:
    from aether_runtime.agents.base import RunCancelled

    d = Directives()
    model = FakeSessionClient([{"calls": [{"name": "ws_list_files"}, {"name": "ws_list_files"}]}])
    agent, ctx, _, emitted = setup([], model=model, directives=d)  # type: ignore[arg-type]
    d.value = "cancel"
    with pytest.raises(RunCancelled):
        await agent.run(ctx)
    assert events_of(emitted, "tool_call_started") == []


async def test_an_unknown_tool_is_refused_without_an_executor_call() -> None:
    model = FakeSessionClient([{"calls": [{"name": "Bash", "input": {"command": "ls"}}]}, {"calls": []}, {"calls": []}])
    agent, ctx, fake, _ = setup([], model=model)  # type: ignore[arg-type]
    with pytest.raises(AgentError):
        await agent.run(ctx)
    assert len(fake.tokens) == 3  # only verify's three git:status calls reached the executor; Bash never did


async def test_each_turn_gets_the_remaining_wall_clock() -> None:
    """Final review I3."""
    model = FakeSessionClient([WORK, FINAL])
    agent, ctx, _, _ = setup([], model=model)  # type: ignore[arg-type]
    await agent.run(ctx)
    assert len(model.timeouts) == 2
    assert all(t is not None and 0 < t <= ctx.spec.limits.wall_clock_sec for t in model.timeouts)


async def test_usage_is_metered_through_the_session_messages() -> None:
    """Final review I4: llm_call events come from each model message, not one per turn."""
    model = FakeSessionClient([WORK, FINAL])
    agent, ctx, _, emitted = setup([], model=model)  # type: ignore[arg-type]
    await agent.run(ctx)
    assert model.on_message is not None
    assert len(events_of(emitted, "llm_call")) == 2  # one per message the fake reported (one per turn here)
