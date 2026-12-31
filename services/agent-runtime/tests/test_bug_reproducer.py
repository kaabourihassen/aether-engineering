"""BugReproducerAgent: the scripted re-run of each bug's failing suite (IN-97, IN-99). No model."""

from __future__ import annotations

from typing import Any

import httpx
import jsonschema
import pytest
from aether_contracts import RunSpec, output_schema
from aether_runtime.agents.base import AgentError, RunContext
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.agents.reproducer import BugReproducerAgent
from runtime_fakes import AGENTS_DIR, spec_dict
from test_developer_agent import WID, Directives, FakeExecutor

QA_REPORT = "0193a000-0000-7000-8000-000000000101"
BUGS = ["0193a000-0000-7000-8000-000000000102", "0193a000-0000-7000-8000-000000000103"]


def setup(input_: dict[str, Any]) -> tuple[BugReproducerAgent, RunContext, FakeExecutor]:
    d = spec_dict("bug-reproducer", input_=input_)
    d["allowedTools"] = ["qa.run_suite"]
    spec = RunSpec.model_validate(d)

    async def emit(e: dict[str, Any]) -> None:
        return None

    ctx = RunContext(spec, emit, Directives(), capability_token=lambda: "cap-token")  # type: ignore[arg-type]
    fake = FakeExecutor()
    http = httpx.AsyncClient(base_url="http://executor:8000", transport=httpx.MockTransport(lambda r: fake.handle(r)))
    agent = AgentRegistry.load(AGENTS_DIR, model=None, executor_http=http).create(spec)
    assert isinstance(agent, BugReproducerAgent)
    return agent, ctx, fake


def reproduction_input() -> dict[str, Any]:
    return {
        "qaReportId": QA_REPORT,
        "workspace": {"id": WID},
        "bugs": [{"bugId": b, "suite": "unit", "headSha": "c" * 40} for b in BUGS],
    }


async def test_reruns_each_bugs_suite_fresh_and_reports_its_test_run() -> None:
    agent, ctx, fake = setup(reproduction_input())
    fake.suite_exit = 1
    out = await agent.run(ctx)
    jsonschema.validate(out, output_schema("outputs/BugReproductionReport@1"))
    assert out == {
        "qaReportId": QA_REPORT,
        "results": [{"bugId": b, "testRunId": r["id"]} for b, r in zip(BUGS, fake.records, strict=True)],
    }
    assert [r["suite"] for r in fake.records] == ["unit", "unit"]
    assert all(r["freshInstall"] for r in fake.records)
    assert set(fake.tokens) == {"Bearer cap-token"}


async def test_a_file_check_bug_is_rerun_with_its_file_and_text() -> None:
    """IN-160: a file-check suite has no command of its own; its bug carries the file and text to check again."""
    check = {"path": ".env.example", "contains": "DATABASE_URL=<"}
    bugs = [{"bugId": BUGS[0], "suite": "file-check", "headSha": "c" * 40, "fileCheck": check}]
    agent, ctx, fake = setup({**reproduction_input(), "bugs": bugs})
    await agent.run(ctx)
    assert fake.suite_requests == [{"suite": "file-check", "fresh": True, "fileCheck": check}]


async def test_uses_no_model() -> None:
    # The registry has no model client at all, yet the agent is created and runs.
    agent, ctx, _ = setup(reproduction_input())
    assert (await agent.run(ctx))["qaReportId"] == QA_REPORT


async def test_without_a_workspace_it_is_fatal() -> None:
    agent, ctx, _ = setup({**reproduction_input(), "workspace": {}})
    with pytest.raises(AgentError) as info:
        await agent.run(ctx)
    assert (info.value.error_class, info.value.code) == ("FATAL", "NO_WORKSPACE")
