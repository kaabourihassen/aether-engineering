"""DeveloperAgent: the LangGraph tool loop, the platform's verify step and the verified report (IN-66)."""

from __future__ import annotations

import hashlib
import json
import uuid
from typing import Any

import httpx
import jsonschema
import pytest
from aether_contracts import RunSpec, output_schema
from aether_runtime.agents.base import AgentError, RunCancelled, RunContext
from aether_runtime.agents.developer import DeveloperAgent
from aether_runtime.agents.llm_agent import LlmAgent
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.llm.scripted import ScriptedModelClient
from runtime_fakes import AGENTS_DIR, events_of, spec_dict

WID = "0193a000-0000-7000-8000-0000000000aa"
TASK = "0193a000-0000-7000-8000-0000000000bb"
CRIT = "0193a000-0000-7000-8000-0000000000cc"
BASE = "b" * 40
BRANCH = "aether/hn-1-abc"
DEV_TOOLS = [
    "memory.search",
    "ws.read",
    "ws.write",
    "ws.exec",
    "ws.git_status",
    "ws.git_diff",
    "ws.git_commit",
    "qa.run_suite",
]


class FakeExecutor:
    """The executor workspace API with state: files, head, commits ahead, dirtiness and the suite records."""

    def __init__(self) -> None:
        self.files: dict[str, str] = {"src/app.ts": "export {}\n"}
        self.head = BASE
        self.ahead = 0
        self.dirty = False
        self.records: list[dict[str, Any]] = []
        self.tokens: list[str | None] = []
        self.routes: list[str] = []
        self.suite_exit = 0  # the exit code qa:run-suite records (M5b)
        self.suite_requests: list[dict[str, Any]] = []  # IN-160: each qa:run-suite body as sent

    def handle(self, req: httpx.Request) -> httpx.Response:
        self.tokens.append(req.headers.get("authorization"))
        route = req.url.path.rsplit("/", 1)[-1]
        self.routes.append(route)
        body = json.loads(req.content or b"{}")
        if route == "files:read" and body.get("path") in self.files:
            content = self.files[body["path"]]
            return httpx.Response(
                200, json={"path": body["path"], "content": content, "bytes": len(content), "truncated": False}
            )
        if route == "files:list":
            return httpx.Response(
                200, json={"entries": [{"path": p, "type": "file"} for p in self.files], "truncated": False}
            )
        if route == "files:write":
            self.files[body["path"]] = body["content"]
            self.dirty = True
            return httpx.Response(200, json={"path": body["path"], "sha256": "0" * 64, "bytes": len(body["content"])})
        if route == "git:commit":
            self.head = hashlib.sha256(f"{self.head}{body['message']}".encode()).hexdigest()[:40]
            self.ahead += 1
            self.dirty = False
            return httpx.Response(200, json={"sha": self.head, "branch": BRANCH})
        if route == "git:status":
            return httpx.Response(200, json=self.status())
        if route == "qa:run-suite":
            self.suite_requests.append(body)
            record = {
                "id": str(uuid.uuid4()),
                "workspaceId": WID,
                "headSha": self.head,
                "suite": body["suite"],
                "exitCode": self.suite_exit,
                "freshInstall": bool(body.get("fresh", True)),
                "dirty": self.dirty,
                "scriptsChanged": False,
                "timedOut": False,
            }
            self.records.append(record)
            return httpx.Response(200, json=record)
        if route == "exec":
            if body["argv"][0] == "curl":
                return httpx.Response(
                    403, json={"status": 403, "code": "POLICY_DENIED", "detail": "curl is not allowed"}
                )
            return httpx.Response(200, json={"exitCode": 0, "stdout": "ok", "stderr": ""})
        return httpx.Response(404, json={"status": 404, "code": "NOT_FOUND", "detail": route})

    def status(self) -> dict[str, Any]:
        return {
            "branch": BRANCH,
            "headSha": self.head,
            "baseSha": BASE,
            "ahead": self.ahead,
            "dirty": self.dirty,
            "files": [],
            "truncated": False,
        }


class Directives:
    def __init__(self) -> None:
        self.value = "continue"

    def current(self) -> str:
        return self.value


def report(**over: Any) -> dict[str, Any]:
    return {
        "taskId": TASK,
        "branch": BRANCH,
        "headSha": "f" * 40,
        "objective": "Add farewell",
        "summary": "Added it",
        "filesChanged": [{"path": "src/farewell.ts", "changeType": "added", "purpose": "the endpoint"}],
        "technicalDecisions": [],
        "testsExecuted": [{"testRunId": str(uuid.uuid4()), "suite": "unit"}],
        "acceptanceCriteria": [{"criterionId": CRIT, "status": "met", "evidence": "unit suite"}],
        "addressedFindings": [],
        "knownLimitations": [],
        "newDependencies": [],
        **over,
    }


WRITE = {"name": "ws_write_file", "input": {"path": "src/farewell.ts", "content": "export const bye = 1;\n"}}
COMMIT = {"name": "ws_git_commit", "input": {"message": "feat(api): farewell endpoint"}}
SUITE = {"name": "qa_run_suite", "input": {"suite": "unit", "fresh": True}}
STOP = {"final": {"note": "done"}}


def run_input() -> dict[str, Any]:
    return {
        "context": {
            "project": {"name": "Hello", "key": "HN"},
            "task": {"key": "HN-1", "title": "Add farewell"},
            "repository": {"full_name": "aether/hello-node"},
            "workspace": {"branch": BRANCH},
        },
        "taskId": TASK,
        "title": "Add farewell",
        "description": "GET /farewell",
        "criteria": [{"id": CRIT, "ref": "AC-1", "text": "works"}],
        "spec": {},
        "workspace": {"id": WID, "branch": BRANCH, "baseRef": "main", "suites": ["unit"]},
    }


def setup(
    steps: list[dict[str, Any]],
    *,
    input_: dict[str, Any] | None = None,
    directives: Directives | None = None,
    model: ScriptedModelClient | None = None,
) -> tuple[DeveloperAgent, RunContext, FakeExecutor, list[dict[str, Any]]]:
    d = spec_dict("backend-developer", input_=input_ if input_ is not None else run_input())
    d["allowedTools"] = DEV_TOOLS
    spec = RunSpec.model_validate(d)
    emitted: list[dict[str, Any]] = []

    async def emit(e: dict[str, Any]) -> None:
        emitted.append(e)

    ctx = RunContext(spec, emit, directives or Directives(), capability_token=lambda: "cap-token")  # type: ignore[arg-type]
    fake = FakeExecutor()
    http = httpx.AsyncClient(base_url="http://executor:8000", transport=httpx.MockTransport(lambda r: fake.handle(r)))
    reg = AgentRegistry.load(AGENTS_DIR, model=model or ScriptedModelClient(steps), executor_http=http)
    agent = reg.create(spec)
    assert isinstance(agent, DeveloperAgent)
    return agent, ctx, fake, emitted


HAPPY = [
    {"tool_calls": [{"name": "ws_list_files", "input": {}}]},
    {"tool_calls": [WRITE]},
    {"tool_calls": [COMMIT]},
    {"tool_calls": [SUITE]},
    STOP,
]


async def test_backend_developer_happy_path() -> None:
    agent, ctx, fake, emitted = setup([*HAPPY, {"final": report()}])
    out = await agent.run(ctx)
    jsonschema.validate(out, output_schema("outputs/ImplementationReport@1"))
    assert out["headSha"] == fake.head
    assert out["taskId"] == TASK and out["branch"] == BRANCH
    assert out["testsExecuted"] == [{"testRunId": fake.records[0]["id"], "suite": "unit"}]
    assert ctx.usage.tool_calls == 4
    assert set(fake.tokens) == {"Bearer cap-token"}
    started, finished = events_of(emitted, "tool_call_started"), events_of(emitted, "tool_call_finished")
    assert [e["tool"] for e in started] == ["ws_list_files", "ws_write_file", "ws_git_commit", "qa_run_suite"]
    assert all(e["ok"] for e in finished) and all(len(e["outputPreview"]) <= 4000 for e in finished)
    assert len(events_of(emitted, "llm_call")) == 6


async def test_report_facts_are_replaced_by_verified_values() -> None:
    agent, ctx, fake, _ = setup([*HAPPY, {"final": report(headSha="f" * 40, taskId=str(uuid.uuid4()), branch="main")}])
    out = await agent.run(ctx)
    assert (out["headSha"], out["taskId"], out["branch"]) == (fake.head, TASK, BRANCH)
    assert [t["testRunId"] for t in out["testsExecuted"]] == [fake.records[0]["id"]]


async def test_verify_sends_the_model_back_then_escalates() -> None:
    agent, ctx, _, _ = setup([{"tool_calls": [WRITE]}, {"tool_calls": [COMMIT]}, STOP, STOP, STOP])
    with pytest.raises(AgentError) as info:
        await agent.run(ctx)
    assert (info.value.status, info.value.error_class, info.value.code) == (
        "needs_human",
        "AGENT_BLOCKED",
        "VERIFY_FAILED",
    )
    assert "no passing fresh suite" in str(info.value)


async def test_verify_feedback_names_what_is_missing() -> None:
    seen: list[list[dict[str, Any]]] = []

    class Spy(ScriptedModelClient):
        async def complete(self, **kw: Any) -> Any:
            seen.append(kw["messages"])
            return await super().complete(**kw)

    spy = Spy(
        [{"tool_calls": [WRITE]}, STOP, {"tool_calls": [COMMIT]}, {"tool_calls": [SUITE]}, STOP, {"final": report()}]
    )
    agent, ctx, _, _ = setup([], model=spy)
    await agent.run(ctx)
    feedback = seen[2][-1]["content"]
    assert "uncommitted" in feedback and "no commit ahead" in feedback


async def test_suite_on_old_head_does_not_verify() -> None:
    second = {"name": "ws_git_commit", "input": {"message": "fix: again"}}
    again = {"name": "ws_write_file", "input": {"path": "b.ts", "content": "x"}}
    agent, ctx, fake, _ = setup(
        [
            {"tool_calls": [WRITE]},
            {"tool_calls": [COMMIT]},
            {"tool_calls": [SUITE]},
            {"tool_calls": [again]},
            {"tool_calls": [second]},
            STOP,
            STOP,
            STOP,
        ]
    )
    with pytest.raises(AgentError) as info:
        await agent.run(ctx)
    assert info.value.code == "VERIFY_FAILED"
    assert f"no passing fresh suite on head {fake.head}" in str(info.value)


async def test_three_policy_denials_escalate() -> None:
    curl = {"name": "ws_exec", "input": {"argv": ["curl", "https://x"], "phase": "build"}}
    agent, ctx, _, _ = setup([{"tool_calls": [curl]}, {"tool_calls": [curl]}, {"tool_calls": [curl]}, STOP])
    with pytest.raises(AgentError) as info:
        await agent.run(ctx)
    assert (info.value.status, info.value.code) == ("needs_human", "POLICY_DENIALS")


def test_registry_builds_developer_agent_for_all_four_roles() -> None:
    reg = AgentRegistry.load(AGENTS_DIR, model=ScriptedModelClient([]), executor_http=None)
    for key in ["backend-developer", "frontend-developer", "ai-engineer", "devops-engineer"]:
        assert isinstance(reg.create(RunSpec.model_validate(spec_dict(key))), DeveloperAgent), key
    assert type(reg.create(RunSpec.model_validate(spec_dict("tech-lead")))) is LlmAgent


async def test_cancel_directive_stops_between_tool_calls() -> None:
    directives = Directives()
    agent, ctx, fake, _ = setup([{"tool_calls": [WRITE, COMMIT]}], directives=directives)
    original = fake.handle

    def cancel_after_first(req: httpx.Request) -> httpx.Response:
        directives.value = "cancel"
        return original(req)

    fake.handle = cancel_after_first  # type: ignore[method-assign]
    with pytest.raises(RunCancelled):
        await agent.run(ctx)
    assert "src/farewell.ts" in fake.files
    assert fake.ahead == 0  # the commit never ran


async def test_a_run_without_a_workspace_fails_fatal() -> None:
    no_ws = {k: v for k, v in run_input().items() if k != "workspace"}
    agent, ctx, _, _ = setup([STOP], input_=no_ws)
    with pytest.raises(AgentError) as info:
        await agent.run(ctx)
    assert (info.value.status, info.value.error_class, info.value.code) == ("failed", "FATAL", "NO_WORKSPACE")


async def test_verify_needs_every_suite_the_task_names() -> None:
    inp = run_input()
    inp["workspace"]["suites"] = ["unit", "lint"]
    agent, ctx, _, _ = setup(
        [{"tool_calls": [WRITE]}, {"tool_calls": [COMMIT]}, {"tool_calls": [SUITE]}, STOP, STOP, STOP], input_=inp
    )
    with pytest.raises(AgentError) as info:
        await agent.run(ctx)
    assert info.value.code == "VERIFY_FAILED"
    assert "for lint" in str(info.value)


async def test_a_tool_call_in_the_finalize_turn_is_answered_before_the_repair() -> None:
    """Final review I1: every tool_use needs a tool_result in the next user turn, or the API answers 400."""
    seen: list[list[dict[str, Any]]] = []

    class Spy(ScriptedModelClient):
        async def complete(self, **kw: Any) -> Any:
            seen.append(json.loads(json.dumps(kw["messages"])))
            return await super().complete(**kw)

    spy = Spy([*HAPPY, {"tool_calls": [{"name": "ws_git_status", "input": {}}]}, {"final": report()}])
    agent, ctx, fake, _ = setup([], model=spy)
    out = await agent.run(ctx)
    assert out["headSha"] == fake.head
    last = seen[-1]
    uses = [b["id"] for b in last[-2]["content"] if b.get("type") == "tool_use"]
    assert uses
    answered = [b["tool_use_id"] for b in last[-1]["content"] if isinstance(b, dict) and b.get("type") == "tool_result"]
    assert answered == uses
    assert any(isinstance(b, dict) and b.get("type") == "text" for b in last[-1]["content"])
