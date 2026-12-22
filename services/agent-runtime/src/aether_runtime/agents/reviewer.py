"""The Code Reviewer (IN-92; doc 05 §5.7): the developer tool loop, read-only, with a ReviewReport.

Its capability token carries only the definition's tools, so the workspace tools it is offered are ws.read's and the
executor refuses anything else. It changes nothing, so the platform checks no branch state before the report; the
review's pull request and head are the run input's, never the model's.
"""

from __future__ import annotations

from typing import Any

from aether_runtime.agents.base import RunContext
from aether_runtime.agents.developer import DeveloperAgent
from aether_runtime.clients.executor import ExecutorClient

REVIEW_PROMPT = (
    "Now reply with only the ReviewReport JSON object for this pull request at the head SHA you were given: the "
    "outcome, a summary, each acceptance criterion with its status and evidence from the diff, and every finding "
    "with its severity and whether it blocks. Any CRITICAL finding means CHANGES_REQUESTED or REJECTED."
)


class ReviewerAgent(DeveloperAgent):
    final_prompt = REVIEW_PROMPT

    async def branch_state(self, client: ExecutorClient, workspace_id: str) -> dict[str, Any]:
        return {}

    def missing(self, status: dict[str, Any], records: list[dict[str, Any]], suites: list[str]) -> list[str]:
        return []

    def finish(
        self, ctx: RunContext, report: dict[str, Any], verified: dict[str, Any], records: list[dict[str, Any]]
    ) -> dict[str, Any]:
        pr = ctx.input.get("pullRequest")
        if isinstance(pr, dict):
            report["pullRequestId"] = str(pr.get("id", report.get("pullRequestId", "")))
            report["headSha"] = str(pr.get("headSha", report.get("headSha", "")))
        return report
