"""ExecutorClient and the capability-filtered workspace tools a developer run calls (IN-65)."""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from typing import Any

import httpx
import pytest
from aether_runtime.agents.base import LeaseLost
from aether_runtime.clients.executor import ExecutorClient, ExecutorProblem, ExecutorUnavailable
from aether_runtime.llm.client import ToolCall
from aether_runtime.tools.workspace import MAX_DENIALS, RESULT_CAP, WorkspaceTools

WID = "0193a000-0000-7000-8000-000000000001"


def problem(status: int, code: str, detail: str = "no", headers: dict[str, str] | None = None) -> httpx.Response:
    body = {"type": "about:blank", "title": "x", "status": status, "code": code, "detail": detail}
    return httpx.Response(status, json=body, headers=headers)


class Recorder:
    def __init__(self) -> None:
        self.sleeps: list[float] = []

    async def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)


def client(
    handler: Callable[[httpx.Request], httpx.Response],
    token: Callable[[], str] = lambda: "tok",
    rec: Recorder | None = None,
) -> ExecutorClient:
    http = httpx.AsyncClient(base_url="http://executor:8000", transport=httpx.MockTransport(handler))
    return ExecutorClient(http, token, sleep=(rec or Recorder()).sleep)


def tools(handler: Callable[[httpx.Request], httpx.Response], allowed: list[str] | None = None) -> WorkspaceTools:
    allowed = allowed or [
        "ws.read",
        "ws.write",
        "ws.exec",
        "ws.git_status",
        "ws.git_diff",
        "ws.git_commit",
        "qa.run_suite",
    ]
    return WorkspaceTools(client(handler), WID, allowed)


def has_ref(node: Any) -> bool:
    if isinstance(node, dict):
        return "$ref" in node or any(has_ref(v) for v in node.values())
    if isinstance(node, list):
        return any(has_ref(v) for v in node)
    return False


def test_specs_filtered_by_capabilities_and_named_for_anthropic() -> None:
    specs = tools(lambda r: httpx.Response(200, json={}), ["ws.read", "qa.run_suite"]).specs()
    assert [s.name for s in specs] == ["ws_read_file", "ws_list_files", "ws_search", "qa_run_suite"]
    every = tools(lambda r: httpx.Response(200, json={})).specs()
    assert len(every) == 10
    for s in every:
        assert re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", s.name)
        assert s.description
        assert s.input_schema["type"] == "object"
        assert not has_ref(s.input_schema)


async def test_calls_carry_the_current_token() -> None:
    seen: list[tuple[str, str | None, Any]] = []
    current = {"t": "tok-1"}

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append((req.url.path, req.headers.get("authorization"), json.loads(req.content or b"{}")))
        return httpx.Response(200, json={"path": "a", "content": "x"})

    ws = WorkspaceTools(client(handler, lambda: current["t"]), WID, ["ws.read"])
    await ws.run(ToolCall(id="1", name="ws_read_file", input={"path": "a"}))
    current["t"] = "tok-2"
    await ws.run(ToolCall(id="2", name="ws_read_file", input={"path": "b"}))
    assert seen == [
        (f"/v1/workspaces/{WID}/files:read", "Bearer tok-1", {"path": "a"}),
        (f"/v1/workspaces/{WID}/files:read", "Bearer tok-2", {"path": "b"}),
    ]


async def test_tool_result_is_capped() -> None:
    big = "x" * 5_000_000
    out = await tools(lambda r: httpx.Response(200, json={"path": "a", "content": big})).run(
        ToolCall(id="1", name="ws_read_file", input={"path": "a"})
    )
    assert not out.is_error
    assert len(out.content) <= RESULT_CAP + 100
    assert "truncated" in out.content
    assert out.raw["content"] == big


async def test_policy_denied_is_a_tool_error_and_counted() -> None:
    ws = tools(lambda r: problem(403, "POLICY_DENIED", "curl is not allowed"))
    out = await ws.run(ToolCall(id="1", name="ws_exec", input={"argv": ["curl", "x"], "phase": "build"}))
    assert out.is_error
    assert json.loads(out.content) == {
        "code": "POLICY_DENIED",
        "detail": "curl is not allowed",
        "denied": {"phase": "build", "argv": ["curl", "x"]},
        "denialsLeft": 2,
        "note": "2 more refusal(s) and the run stops; follow the detail above exactly",
    }
    assert ws.denials == 1
    other = await tools(lambda r: problem(400, "INVALID_INPUT", "bad path")).run(
        ToolCall(id="2", name="ws_read_file", input={"path": "../x"})
    )
    assert other.is_error
    unknown = await ws.run(ToolCall(id="3", name="rm_rf", input={}))
    assert unknown.is_error and "unknown tool" in unknown.content
    assert ws.denials == 1


async def test_a_tool_outside_the_capabilities_is_refused_without_a_call() -> None:
    calls: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req.url.path)
        return httpx.Response(200, json={})

    out = await tools(handler, ["ws.read"]).run(
        ToolCall(id="1", name="ws_exec", input={"argv": ["ls"], "phase": "build"})
    )
    assert out.is_error and "unknown tool" in out.content
    assert calls == []


async def test_sandbox_busy_waits_then_requeues() -> None:
    answers = [problem(429, "SANDBOX_BUSY", headers={"Retry-After": "1"})] * 2 + [httpx.Response(200, json={"ok": 1})]
    rec = Recorder()
    ok = await client(lambda r: answers.pop(0), rec=rec).call(WID, "exec", {"argv": ["ls"], "phase": "build"})
    assert ok == {"ok": 1}
    assert rec.sleeps == [1.0, 1.0]

    rec = Recorder()
    busy = client(lambda r: problem(429, "SANDBOX_BUSY", headers={"Retry-After": "10"}), rec=rec)
    with pytest.raises(ExecutorUnavailable, match="SANDBOX_BUSY"):
        await busy.call(WID, "exec", {"argv": ["ls"], "phase": "build"})
    assert sum(rec.sleeps) <= 300
    assert sum(rec.sleeps) >= 290


async def test_executor_down_is_transient() -> None:
    with pytest.raises(ExecutorUnavailable):
        await client(lambda r: problem(502, "UPSTREAM_ERROR")).call(WID, "git:status", {})

    def refuse(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=req)

    with pytest.raises(ExecutorUnavailable):
        await client(refuse).call(WID, "git:status", {})


async def test_run_not_active_is_lease_lost() -> None:
    with pytest.raises(LeaseLost):
        await client(lambda r: problem(409, "RUN_NOT_ACTIVE")).call(WID, "git:status", {})


async def test_unauthenticated_retries_once_with_a_fresh_token() -> None:
    tokens = iter(["old", "new", "newer"])
    seen: list[str | None] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req.headers.get("authorization"))
        return problem(401, "UNAUTHENTICATED") if len(seen) == 1 else httpx.Response(200, json={"ok": 1})

    assert await client(handler, lambda: next(tokens)).call(WID, "git:status", {}) == {"ok": 1}
    assert seen == ["Bearer old", "Bearer new"]
    with pytest.raises(ExecutorProblem) as info:
        await client(lambda r: problem(401, "UNAUTHENTICATED")).call(WID, "git:status", {})
    assert info.value.status == 401


def test_ws_exec_describes_the_lock_phase() -> None:
    """IN-126: the agent learns how to change a dependency: edit the manifest, lock, then install."""
    [ws_exec] = [s for s in tools(lambda r: httpx.Response(200, json={})).specs() if s.name == "ws_exec"]
    for text in (
        "`lock`",
        "`uv lock`",
        "`pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile`",
        "`yarn install --mode update-lockfile --no-immutable`",
        "manifest",
        "installs with",
    ):
        assert text in ws_exec.description
    assert "lock" in ws_exec.input_schema["properties"]["phase"]["enum"]


def test_ws_exec_says_what_each_phase_runs() -> None:
    """IN-130: an agent that guesses a phase gets denied; three denials stop the run, so the rules are spelled out."""
    [ws_exec] = [s for s in tools(lambda r: httpx.Response(200, json={})).specs() if s.name == "ws_exec"]
    phrases = ("`tool`", "`build`", "`test`", "read-only", "`--version`", "package.json scripts", "`node`", "no shell")
    phrases += ("neither its manifest nor its lockfile",)
    for text in phrases:
        assert text in ws_exec.description


async def test_each_denial_counts_down_to_the_end_of_the_run() -> None:
    """IN-134: the agent sees what was refused and how many refusals it has left (MAX_DENIALS end the run)."""
    ws = tools(lambda r: problem(403, "POLICY_DENIED", "no"))
    left = []
    for i in range(MAX_DENIALS):
        out = await ws.run(ToolCall(id=str(i), name="ws_exec", input={"argv": ["sh", "-c", "x"], "phase": "test"}))
        left.append(json.loads(out.content)["denialsLeft"])
    assert left == [MAX_DENIALS - 1 - i for i in range(MAX_DENIALS)]
    assert "the run stops" in json.loads(out.content)["note"]
