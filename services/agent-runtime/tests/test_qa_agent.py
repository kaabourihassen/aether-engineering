"""QaAgent: the developer tool loop with QA tools, no branch check, and a QAReport on the input head (IN-99)."""

from __future__ import annotations

from typing import Any

import httpx
import jsonschema
from aether_contracts import RunSpec, output_schema
from aether_runtime.agents.base import RunContext
from aether_runtime.agents.qa import QaAgent
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.llm.scripted import ScriptedModelClient
from runtime_fakes import AGENTS_DIR, events_of, spec_dict
from test_developer_agent import BRANCH, TASK, WID, Directives, FakeExecutor
from test_developer_claude_code import FakeSessionClient

PR = "0193a000-0000-7000-8000-0000000000dd"
HEAD = "c" * 40
CRIT = "0193a000-0000-7000-8000-0000000000cc"
QA_TOOLS = [
    "memory.search",
    "task.get",
    "ws.read",
    "ws.exec",
    "qa.run_suite",
    "qa.submit_report",
    "bug.report",
    "handoff.create",
    "escalate.raise",
]
SUITE = {"name": "qa_run_suite", "input": {"suite": "unit", "fresh": True}}


def qa_input() -> dict[str, Any]:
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
        "pullRequest": {"id": PR, "number": 7, "headSha": HEAD},
        "criteria": [{"id": CRIT, "ref": "AC1", "text": "says bye"}],
        "workspace": {"id": WID, "branch": BRANCH, "baseRef": "main", "suites": ["unit"]},
    }


def qa_report(**over: Any) -> dict[str, Any]:
    run = "0193a000-0000-7000-8000-0000000000ee"
    return {
        "pullRequestId": "0193a000-0000-7000-8000-0000000000ff",
        "headSha": "e" * 40,
        "verdict": "FAILED",
        "scenarios": [
            {
                "criterionId": CRIT,
                "name": "bye",
                "steps": ["npm test"],
                "expected": "bye",
                "actual": "nothing",
                "status": "fail",
                "testRunId": run,
            }
        ],
        "regressions": [],
        "flaky": [],
        "bugReports": [
            {
                "title": "no bye",
                "severity": "HIGH",
                "headSha": "e" * 40,
                "sandboxImage": "aether/sandbox-node:0.1.0",
                "stepsToReproduce": ["npm test"],
                "expected": "bye",
                "actual": "nothing",
                "testRunId": run,
            }
        ],
        **over,
    }


def setup(model: Any) -> tuple[QaAgent, RunContext, FakeExecutor, list[dict[str, Any]]]:
    d = spec_dict("qa-engineer", input_=qa_input())
    d["allowedTools"] = QA_TOOLS
    spec = RunSpec.model_validate(d)
    emitted: list[dict[str, Any]] = []

    async def emit(e: dict[str, Any]) -> None:
        emitted.append(e)

    ctx = RunContext(spec, emit, Directives(), capability_token=lambda: "cap-token")  # type: ignore[arg-type]
    fake = FakeExecutor()
    http = httpx.AsyncClient(base_url="http://executor:8000", transport=httpx.MockTransport(lambda r: fake.handle(r)))
    agent = AgentRegistry.load(AGENTS_DIR, model=model, executor_http=http).create(spec)
    assert isinstance(agent, QaAgent)
    return agent, ctx, fake, emitted


async def test_qa_runs_a_suite_and_reports_on_the_input_head() -> None:
    script = [{"tool_calls": [SUITE]}, {"final": {}}, {"final": qa_report()}]
    agent, ctx, fake, emitted = setup(ScriptedModelClient(script))
    fake.suite_exit = 1
    out = await agent.run(ctx)
    jsonschema.validate(out, output_schema("outputs/QAReport@1"))
    assert (out["pullRequestId"], out["headSha"]) == (PR, HEAD)
    assert [b["headSha"] for b in out["bugReports"]] == [HEAD]
    assert [e["tool"] for e in events_of(emitted, "tool_call_started")] == ["qa_run_suite"]
    assert "git:status" not in fake.routes


async def test_qa_is_offered_only_read_exec_and_suite_tools() -> None:
    offered: list[set[str]] = []

    class Spy(ScriptedModelClient):
        async def complete(self, **kw: Any) -> Any:
            offered.append({t.name for t in kw.get("tools") or []})
            return await super().complete(**kw)

    agent, ctx, _, _ = setup(Spy([{"final": {}}, {"final": qa_report(verdict="PASSED", bugReports=[])}]))
    await agent.run(ctx)
    assert offered[0] == {"ws_read_file", "ws_list_files", "ws_search", "ws_exec", "qa_run_suite"}


async def test_the_claude_code_session_path_reports_on_the_input_head() -> None:
    client = FakeSessionClient([{"calls": [SUITE]}, {"structured": qa_report()}])
    agent, ctx, _, _ = setup(client)
    out = await agent.run(ctx)
    assert (out["pullRequestId"], out["headSha"], out["bugReports"][0]["headSha"]) == (PR, HEAD, HEAD)
    assert "QAReport" in client.prompts[1][0]


CRIT2 = "0193a000-0000-7000-8000-0000000000c2"


def two_criteria(agent_ctx: RunContext) -> None:
    agent_ctx.input["criteria"] = [
        {"id": CRIT, "ref": "AC1", "text": "says bye"},
        {"id": CRIT2, "ref": "AC2", "text": "waves"},
    ]


async def test_a_report_leaving_a_criterion_out_is_asked_for_again_naming_it() -> None:
    """IN-145: LW-57's QA reported 2 of 9 criteria; the platform refused it. The agent asks once more first."""
    full = qa_report()
    full["scenarios"] = [*full["scenarios"], {**full["scenarios"][0], "criterionId": CRIT2, "name": "wave"}]
    client = FakeSessionClient([{"calls": [SUITE]}, {"structured": qa_report()}, {"structured": full}])
    agent, ctx, _, _ = setup(client)
    two_criteria(ctx)
    out = await agent.run(ctx)
    assert {s["criterionId"] for s in out["scenarios"]} == {CRIT, CRIT2}
    assert "AC2" in client.prompts[2][0]


async def test_the_tool_loop_path_asks_again_too() -> None:
    full = qa_report()
    full["scenarios"] = [*full["scenarios"], {**full["scenarios"][0], "criterionId": CRIT2, "name": "wave"}]
    script = [{"tool_calls": [SUITE]}, {"final": {}}, {"final": qa_report()}, {"final": full}]
    agent, ctx, fake, _ = setup(ScriptedModelClient(script))
    fake.suite_exit = 1
    two_criteria(ctx)
    out = await agent.run(ctx)
    assert {s["criterionId"] for s in out["scenarios"]} == {CRIT, CRIT2}


async def test_asked_once_only_then_the_report_goes_to_the_platform() -> None:
    client = FakeSessionClient([{"calls": [SUITE]}, {"structured": qa_report()}, {"structured": qa_report()}])
    agent, ctx, _, _ = setup(client)
    two_criteria(ctx)
    out = await agent.run(ctx)
    assert [s["criterionId"] for s in out["scenarios"]] == [CRIT]
    assert len(client.prompts) == 3


async def test_a_mistyped_criterion_id_is_mapped_by_the_ref_its_scenario_names() -> None:
    """IN-147: LW-57's QA wrote AC-1's id as '01a2bce7-72a6-778f-b96a-c08a' every time; the name said 'AC-1 ...'."""
    report = qa_report()
    report["scenarios"] = [
        {**report["scenarios"][0], "criterionId": CRIT[:-6], "name": "AC1 says bye"},
        {**report["scenarios"][0], "criterionId": "AC2", "name": "wave"},
    ]
    client = FakeSessionClient([{"calls": [SUITE]}, {"structured": report}])
    agent, ctx, _, _ = setup(client)
    two_criteria(ctx)
    out = await agent.run(ctx)
    assert [s["criterionId"] for s in out["scenarios"]] == [CRIT, CRIT2]
    assert len(client.prompts) == 2  # nothing left out, so nothing asked again


async def test_an_unknown_id_with_no_single_ref_in_its_name_is_left_as_it_is() -> None:
    report = qa_report()
    report["scenarios"] = [{**report["scenarios"][0], "criterionId": "nope", "name": "both AC1 and AC2"}]
    agent, ctx, _, _ = setup(FakeSessionClient([{"calls": [SUITE]}, {"structured": report}, {"structured": report}]))
    two_criteria(ctx)
    out = await agent.run(ctx)
    assert [s["criterionId"] for s in out["scenarios"]] == ["nope"]
