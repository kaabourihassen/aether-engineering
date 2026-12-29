"""The QA Engineer (IN-99; doc 05 §5.8): the developer tool loop with QA tools and a QAReport.

Its token carries the definition's tools, so it is offered ws.read, ws.exec and qa.run_suite. It changes nothing,
so the platform checks no branch state before the report; the report's pull request and head, and every bug's head,
are the run input's. Whether the report is evidenced is the control plane's decision, from the signed test runs.
"""

from __future__ import annotations

from typing import Any

from aether_runtime.agents.base import RunContext
from aether_runtime.agents.developer import DeveloperAgent
from aether_runtime.clients.executor import ExecutorClient

QA_PROMPT = (
    "Now reply with only the QAReport JSON object for this pull request at the head SHA you were given: one "
    "scenario per acceptance criterion with the id of the qa_run_suite record that shows it, regressions, flaky "
    "results, and a bug report (citing its failing qa_run_suite record) for every failure. PASSED only when every "
    "criterion passed on this head and nothing failed."
)


class QaAgent(DeveloperAgent):
    final_prompt = QA_PROMPT

    async def branch_state(self, client: ExecutorClient, workspace_id: str) -> dict[str, Any]:
        return {}

    def missing(self, status: dict[str, Any], records: list[dict[str, Any]], suites: list[str]) -> list[str]:
        return []

    def report_gaps(self, ctx: RunContext, report: dict[str, Any]) -> list[str]:
        criteria = [c for c in ctx.input.get("criteria") or [] if isinstance(c, dict) and c.get("id")]
        covered = {s.get("criterionId") for s in report.get("scenarios") or [] if isinstance(s, dict)}
        left = [str(c.get("ref") or c["id"]) for c in criteria if c["id"] not in covered]
        return [f"no scenario for {', '.join(left)}: give each criterion at least one scenario"] if left else []

    def finish(
        self, ctx: RunContext, report: dict[str, Any], verified: dict[str, Any], records: list[dict[str, Any]]
    ) -> dict[str, Any]:
        pr = ctx.input.get("pullRequest")
        if isinstance(pr, dict):
            head = str(pr.get("headSha", report.get("headSha", "")))
            report["pullRequestId"] = str(pr.get("id", report.get("pullRequestId", "")))
            report["headSha"] = head
            for bug in report.get("bugReports") or []:
                if isinstance(bug, dict):
                    bug["headSha"] = head
        return report
