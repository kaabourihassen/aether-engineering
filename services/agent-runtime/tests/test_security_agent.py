"""SecurityAgent: the developer tool loop with security_scan and a SecurityReport on the input head (M5c)."""

from __future__ import annotations

import json
import uuid
from typing import Any

import httpx
import jsonschema
from aether_contracts import RunSpec, output_schema
from aether_runtime.agents.base import RunContext
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.agents.security import SecurityAgent
from aether_runtime.llm.scripted import ScriptedModelClient
from runtime_fakes import AGENTS_DIR, events_of, spec_dict
from test_developer_agent import BRANCH, TASK, WID, Directives, FakeExecutor
from test_developer_claude_code import FakeSessionClient

PR = "0193a000-0000-7000-8000-0000000000dd"
HEAD = "c" * 40
SECURITY_TOOLS = [
    "memory.search",
    "task.get",
    "ws.read",
    "github.pr.get_diff",
    "github.pr.get_files",
    "security.scan",
    "security.submit_report",
    "github.review.post",
    "escalate.raise",
]
SCAN = {"name": "security_scan", "input": {}}
VERSIONS = {"gitleaks": "8.30.1", "semgrep": "1.190.0", "osv-scanner": "2.8.1"}


class ScanningExecutor(FakeExecutor):
    """The fake executor, also answering security:scan with one signed record per scanner."""

    def __init__(self) -> None:
        super().__init__()
        self.scans: list[dict[str, Any]] = []

    def handle(self, req: httpx.Request) -> httpx.Response:
        if req.url.path.endswith("/security:scan"):
            self.routes.append("security:scan")
            body = json.loads(req.content or b"{}")
            names = body.get("scanners") or list(VERSIONS)
            records = [
                {
                    "id": str(uuid.uuid4()),
                    "workspaceId": WID,
                    "runId": "r",
                    "headSha": HEAD,
                    "scanner": n,
                    "version": VERSIONS[n],
                    "startedAt": "2026-12-22T10:00:00Z",
                    "durationMs": 5,
                    "exitCode": 1 if n == "semgrep" else 0,
                    "status": "ok",
                    "findings": [],
                    "artifacts": {"report": {"sha256": "f" * 64, "storagePath": "x", "sizeBytes": 2}},
                    "executorSignature": "sig",
                }
                for n in names
            ]
            self.scans.extend(records)
            return httpx.Response(200, json={"headSha": HEAD, "records": records})
        return super().handle(req)


def sec_input() -> dict[str, Any]:
    return {
        "context": {
            "project": {"name": "Hello", "key": "HN"},
            "task": {"key": "HN-1", "title": "Auth"},
            "pr": {"number": 7, "head_sha": HEAD},
        },
        "taskId": TASK,
        "title": "Auth",
        "pullRequest": {"id": PR, "number": 7, "headSha": HEAD},
        "diff": "diff --git a/src/auth.ts b/src/auth.ts\n+exec(req.query.cmd)\n",
        "diffTruncated": False,
        "sensitiveReasons": ["auth"],
        "requiredScanners": list(VERSIONS),
        "workspace": {"id": WID, "branch": BRANCH, "baseRef": "main", "suites": []},
    }


def sec_report(**over: Any) -> dict[str, Any]:
    return {
        "pullRequestId": "0193a000-0000-7000-8000-0000000000ff",
        "headSha": "e" * 40,
        "verdict": "PASS",
        "scannerRuns": [],
        "findings": [],
        **over,
    }


def setup(model: Any) -> tuple[SecurityAgent, RunContext, ScanningExecutor, list[dict[str, Any]]]:
    d = spec_dict("security-engineer", input_=sec_input())
    d["allowedTools"] = SECURITY_TOOLS
    spec = RunSpec.model_validate(d)
    emitted: list[dict[str, Any]] = []

    async def emit(e: dict[str, Any]) -> None:
        emitted.append(e)

    ctx = RunContext(spec, emit, Directives(), capability_token=lambda: "cap-token")  # type: ignore[arg-type]
    fake = ScanningExecutor()
    http = httpx.AsyncClient(base_url="http://executor:8000", transport=httpx.MockTransport(lambda r: fake.handle(r)))
    agent = AgentRegistry.load(AGENTS_DIR, model=model, executor_http=http).create(spec)
    assert isinstance(agent, SecurityAgent)
    return agent, ctx, fake, emitted


def expected_runs(fake: ScanningExecutor) -> list[dict[str, Any]]:
    return [
        {"scanner": r["scanner"], "version": r["version"], "artifactId": r["id"], "exitCode": r["exitCode"]}
        for r in fake.scans
    ]


async def test_the_security_engineer_scans_and_reports_the_records_on_the_input_head() -> None:
    script = [{"tool_calls": [SCAN]}, {"final": {}}, {"final": sec_report()}]
    agent, ctx, fake, emitted = setup(ScriptedModelClient(script))
    out = await agent.run(ctx)
    jsonschema.validate(out, output_schema("outputs/SecurityReport@1"))
    assert (out["pullRequestId"], out["headSha"]) == (PR, HEAD)
    assert out["scannerRuns"] == expected_runs(fake)
    assert sorted(r["scanner"] for r in out["scannerRuns"]) == sorted(VERSIONS)
    assert [e["tool"] for e in events_of(emitted, "tool_call_started")] == ["security_scan"]
    assert "git:status" not in fake.routes


async def test_the_report_cannot_cite_scans_the_agent_did_not_make() -> None:
    made_up = [{"scanner": "semgrep", "version": "1", "artifactId": str(uuid.uuid4()), "exitCode": 0}]
    script = [{"final": {}}, {"final": sec_report(scannerRuns=made_up)}]
    agent, ctx, _, _ = setup(ScriptedModelClient(script))
    out = await agent.run(ctx)
    assert out["scannerRuns"] == []  # no scan, so nothing to cite: the platform then refuses the report


async def test_the_security_engineer_is_offered_only_read_and_scan_tools() -> None:
    offered: list[set[str]] = []

    class Spy(ScriptedModelClient):
        async def complete(self, **kw: Any) -> Any:
            offered.append({t.name for t in kw.get("tools") or []})
            return await super().complete(**kw)

    agent, ctx, _, _ = setup(Spy([{"final": {}}, {"final": sec_report()}]))
    await agent.run(ctx)
    assert offered[0] == {"ws_read_file", "ws_list_files", "ws_search", "security_scan"}


async def test_the_claude_code_session_path_reports_the_records_on_the_input_head() -> None:
    client = FakeSessionClient([{"calls": [SCAN]}, {"structured": sec_report()}])
    agent, ctx, fake, _ = setup(client)
    out = await agent.run(ctx)
    assert (out["pullRequestId"], out["headSha"]) == (PR, HEAD)
    assert out["scannerRuns"] == expected_runs(fake)
    assert "SecurityReport" in client.prompts[1][0]
