"""The Security Engineer (M5c; doc 05 §5.9): the developer tool loop with read tools, security_scan and a report.

Its token carries the definition's tools, so it is offered ws.read and security.scan. It changes nothing, so the
platform checks no branch state before the report. The report's pull request and head are the run input's, and its
scanner runs are the signed records this run's scans returned. Whatever the agent cites, the platform judges the
report against the scanner_runs rows the executor registered, and computes the verdict itself.
"""

from __future__ import annotations

from typing import Any

from aether_runtime.agents.base import RunContext
from aether_runtime.agents.developer import DeveloperAgent
from aether_runtime.clients.executor import ExecutorClient

SECURITY_TOOL = "security_scan"
SECURITY_PROMPT = (
    "Now reply with only the SecurityReport JSON object for this pull request at the head SHA you were given: the "
    "verdict, and every finding with its CWE, severity, file and line, exploit scenario and remediation. Triage each "
    "scanner finding at its file and line (source scanner); add what you found yourself as source manual. BLOCK for "
    "any CRITICAL or HIGH finding or any exposed credential."
)


class SecurityAgent(DeveloperAgent):
    final_prompt = SECURITY_PROMPT
    record_tool = SECURITY_TOOL

    def records_of(self, raw: dict[str, Any]) -> list[dict[str, Any]]:
        records = raw.get("records")
        return [r for r in records if isinstance(r, dict)] if isinstance(records, list) else []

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
        # The runtime cannot know the control plane's artifact ids: a scan is cited by its ScannerRunRecord id.
        report["scannerRuns"] = [
            {
                "scanner": str(r.get("scanner", "")),
                "version": str(r.get("version", "")),
                "artifactId": str(r.get("id", "")),
                "exitCode": r["exitCode"] if isinstance(r.get("exitCode"), int) else -1,
            }
            for r in records
        ]
        return report
