"""ReviewerAgent: the developer tool loop with read-only tools, no branch check, and a ReviewReport (IN-92)."""

from __future__ import annotations

from typing import Any

import httpx
import jsonschema
from aether_contracts import RunSpec, output_schema
from aether_runtime.agents.base import RunContext
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.agents.reviewer import ReviewerAgent
from aether_runtime.llm.scripted import ScriptedModelClient
from runtime_fakes import AGENTS_DIR, events_of, spec_dict
from test_developer_agent import BRANCH, TASK, WID, Directives, FakeExecutor
from test_developer_claude_code import FakeSessionClient

PR = "0193a000-0000-7000-8000-0000000000dd"
HEAD = "c" * 40
REVIEW_TOOLS = [
    "memory.search",
    "task.get",
    "ws.read",
    "github.pr.get_diff",
    "github.pr.get_files",
    "github.pr.get_checks",
    "github.review.post",
    "review.submit",
    "handoff.create",
    "escalate.raise",
]
READ = {"name": "ws_read_file", "input": {"path": "src/app.ts"}}


def review_input() -> dict[str, Any]:
    return {
        "context": {
            "project": {"name": "Hello", "key": "HN"},
            "task": {"key": "HN-1", "title": "Add farewell"},
            "repository": {"full_name": "aether/hello-node"},
            "pr": {"number": 7, "head_sha": HEAD},
        },
        "taskId": TASK,
        "title": "Add farewell",
        "description": "",
        "pullRequest": {"id": PR, "number": 7, "headSha": HEAD, "url": "https://github.com/aether/hello-node/pull/7"},
        "criteria": [{"id": "0193a000-0000-7000-8000-0000000000cc", "ref": "AC1", "text": "says bye"}],
        "diff": "diff --git a/src/app.ts b/src/app.ts\n+export const bye = 1;\n",
        "diffTruncated": False,
        "developerReport": {"unverifiedClaim": True, "report": None},
        "workspace": {"id": WID, "branch": BRANCH, "baseRef": "main"},
    }


def review(**over: Any) -> dict[str, Any]:
    return {
        "pullRequestId": "0193a000-0000-7000-8000-0000000000ff",
        "headSha": "e" * 40,
        "outcome": "APPROVED",
        "summary": "Meets AC1.",
        "criteriaAssessment": [],
        "findings": [],
        **over,
    }


def setup(model: Any) -> tuple[ReviewerAgent, RunContext, FakeExecutor, list[dict[str, Any]]]:
    d = spec_dict("code-reviewer", input_=review_input())
    d["allowedTools"] = REVIEW_TOOLS
    spec = RunSpec.model_validate(d)
    emitted: list[dict[str, Any]] = []

    async def emit(e: dict[str, Any]) -> None:
        emitted.append(e)

    ctx = RunContext(spec, emit, Directives(), capability_token=lambda: "cap-token")  # type: ignore[arg-type]
    fake = FakeExecutor()
    http = httpx.AsyncClient(base_url="http://executor:8000", transport=httpx.MockTransport(lambda r: fake.handle(r)))
    agent = AgentRegistry.load(AGENTS_DIR, model=model, executor_http=http).create(spec)
    assert isinstance(agent, ReviewerAgent)
    return agent, ctx, fake, emitted


async def test_reviewer_reads_and_returns_a_review_report_on_the_input_head() -> None:
    agent, ctx, fake, emitted = setup(ScriptedModelClient([{"tool_calls": [READ]}, {"final": {}}, {"final": review()}]))
    out = await agent.run(ctx)
    jsonschema.validate(out, output_schema("outputs/ReviewReport@1"))
    assert (out["pullRequestId"], out["headSha"]) == (PR, HEAD)
    assert [e["tool"] for e in events_of(emitted, "tool_call_started")] == ["ws_read_file"]
    assert "git:status" not in fake.routes  # no branch check: the reviewer changes nothing


async def test_reviewer_is_not_sent_back_to_commit_or_run_suites() -> None:
    seen: list[list[dict[str, Any]]] = []

    class Spy(ScriptedModelClient):
        async def complete(self, **kw: Any) -> Any:
            seen.append(kw["messages"])
            return await super().complete(**kw)

    agent, ctx, _, _ = setup(Spy([{"final": {}}, {"final": review(outcome="CHANGES_REQUESTED")}]))
    out = await agent.run(ctx)
    assert out["outcome"] == "CHANGES_REQUESTED"
    assert len(seen) == 2  # act, then the final report: no verify feedback in between
    assert "ReviewReport" in str(seen[1][-1]["content"])


async def test_the_reviewer_has_only_read_tools() -> None:
    offered: list[set[str]] = []

    class Spy(ScriptedModelClient):
        async def complete(self, **kw: Any) -> Any:
            offered.append({t.name for t in kw.get("tools") or []})
            return await super().complete(**kw)

    agent, ctx, _, _ = setup(Spy([{"final": {}}, {"final": review()}]))
    await agent.run(ctx)
    assert offered[0] == {"ws_read_file", "ws_list_files", "ws_search"}


async def test_the_claude_code_session_path_returns_the_review_on_the_input_head() -> None:
    client = FakeSessionClient([{"calls": [READ]}, {"structured": review(outcome="APPROVED_WITH_COMMENTS")}])
    agent, ctx, fake, _ = setup(client)
    out = await agent.run(ctx)
    assert (out["pullRequestId"], out["headSha"], out["outcome"]) == (PR, HEAD, "APPROVED_WITH_COMMENTS")
    assert len(client.prompts) == 2 and "ReviewReport" in client.prompts[1][0]
    assert "git:status" not in fake.routes
