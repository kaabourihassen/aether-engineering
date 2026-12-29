"""Workspace tools: the executor's workspace routes as model tools, filtered by the run's capabilities (IN-65).

Tool names use ``_`` (Anthropic tool names allow no dots); each maps to one capability of doc 08 and one executor
route. The executor re-checks the capability token on every call, so this filter is the model's view, not the
security boundary.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from aether_contracts.schemas import request_schema

from aether_runtime.clients.executor import ExecutorClient, ExecutorProblem
from aether_runtime.llm.client import ToolCall, ToolSpec

MAX_DENIALS = 3  # refused workspace calls that end a run (NEEDS_HUMAN, POLICY_DENIALS)
RESULT_CAP = 16_000


@dataclass(frozen=True)
class _Tool:
    name: str
    capability: str
    route: str
    contract: str | None
    description: str


TOOLS: tuple[_Tool, ...] = (
    _Tool(
        "ws_read_file",
        "ws.read",
        "files:read",
        "FilesReadRequest",
        "Read a text file of the worktree (optionally a line range).",
    ),
    _Tool("ws_list_files", "ws.read", "files:list", "FilesListRequest", "List files and directories of the worktree."),
    _Tool(
        "ws_search",
        "ws.read",
        "files:search",
        "FilesSearchRequest",
        "Search the worktree's files for a regular expression.",
    ),
    _Tool(
        "ws_write_file", "ws.write", "files:write", "FilesWriteRequest", "Create or overwrite a file of the worktree."
    ),
    _Tool(
        "ws_apply_patch",
        "ws.write",
        "files:patch",
        "FilesPatchRequest",
        "Apply a unified diff to the worktree. It is also how a file is deleted (`deleted file mode 100644`, "
        "`--- a/<path>`, `+++ /dev/null`, every line removed) or renamed (a delete plus a create); there is no rm.",
    ),
    _Tool(
        "ws_exec",
        "ws.exec",
        "exec",
        "ExecRequest",
        "Run a command in the sandbox (argv, never a shell string; no shell unless the repository profile allows "
        "it). Each phase runs only its own commands, and repeated denials stop the run, so pick the phase first. "
        "`tool`: read-only inspection (ls, cat, grep, rg, find, head, tail, wc, diff, `sed -n <N[,M]>p`, "
        "`tsc`, `eslint` without --fix, `prettier --check`, `ruff check`, `mypy`) and `--version` of node, npm, "
        "npx, uv or python. `build` and `test`: the profile's suites, `node` with a script file, "
        "`npx <tsc|vitest|jest|mocha|eslint|prettier|tsx>`, `python -m pytest`, and package.json scripts "
        "(`npm test`, `npm run <script>`; the script must exist). Phase `install` runs the profile's install "
        "commands. To add or change a dependency, edit the manifest (package.json, pyproject.toml), then run phase "
        "`lock` with exactly one of `pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile`, "
        "`npm install --package-lock-only --ignore-scripts`, `yarn install --mode update-lockfile --no-immutable`, "
        "`uv lock` (only for a tool the repository's profile installs with); then phase `install`. `install` and "
        "`lock` reach the package registries through an allowlist; `build` and `test` have no network. A "
        "fresh suite skips an install only while the repository has neither its manifest nor its lockfile (a new "
        "repository); once you add a manifest, run `lock` and commit the lockfile with it.",
    ),
    _Tool(
        "ws_git_status",
        "ws.git_status",
        "git:status",
        None,
        "The branch, head, commits ahead of base and changed files.",
    ),
    _Tool(
        "ws_git_diff",
        "ws.git_diff",
        "git:diff",
        "GitDiffRequest",
        "The diff of the worktree against base, HEAD or a commit.",
    ),
    _Tool(
        "ws_git_commit",
        "ws.git_commit",
        "git:commit",
        "GitCommitRequest",
        "Commit the changes (Conventional Commits message); the executor adds the Aether trailers.",
    ),
    _Tool(
        "qa_run_suite",
        "qa.run_suite",
        "qa:run-suite",
        "RunSuiteRequest",
        "Run a test suite of the repository's execution profile; the result is recorded as signed evidence.",
    ),
    _Tool(
        "security_scan",
        "security.scan",
        "security:scan",
        "SecurityScanRequest",
        "Scan the committed head with gitleaks, semgrep and osv-scanner; each scanner run is recorded as signed "
        "evidence and its findings are returned.",
    ),
)
_EMPTY = {"type": "object", "additionalProperties": False, "properties": {}}


@dataclass
class ToolOutcome:
    content: str
    is_error: bool
    raw: dict[str, Any] = field(default_factory=dict)


class WorkspaceTools:
    def __init__(self, client: ExecutorClient, workspace_id: str, allowed_tools: list[str]) -> None:
        self._client = client
        self._workspace_id = workspace_id
        allowed = set(allowed_tools)
        self._tools = {t.name: t for t in TOOLS if t.capability in allowed}
        self.denials = 0

    def specs(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name=t.name,
                description=t.description,
                input_schema=request_schema(t.contract) if t.contract else dict(_EMPTY),
            )
            for t in self._tools.values()
        ]

    async def run(self, call: ToolCall) -> ToolOutcome:
        tool = self._tools.get(call.name)
        if tool is None:
            return ToolOutcome(json.dumps({"code": "UNKNOWN_TOOL", "detail": f"unknown tool {call.name}"}), True)
        try:
            raw = await self._client.call(self._workspace_id, tool.route, call.input)
        except ExecutorProblem as e:
            if e.code == "POLICY_DENIED":
                self.denials += 1
                body = _denial(call, e.detail, max(0, MAX_DENIALS - self.denials))
                return ToolOutcome(_capped(json.dumps(body, ensure_ascii=False)), True, e.body)
            return ToolOutcome(json.dumps({"code": e.code, "detail": e.detail}), True, e.body)
        return ToolOutcome(_capped(json.dumps(raw, ensure_ascii=False)), False, raw)


def _denial(call: ToolCall, detail: str | None, left: int) -> dict[str, Any]:
    """IN-134: what was refused and how many refusals are left. Without both, an agent guesses again and the run ends
    at MAX_DENIALS; the refused command also lands in the run's events, where a human can see it."""
    body: dict[str, Any] = {"code": "POLICY_DENIED", "detail": detail}
    if call.name == "ws_exec":
        body["denied"] = {"phase": call.input.get("phase"), "argv": call.input.get("argv")}
    body["denialsLeft"] = left
    if left == 0:
        body["note"] = "that was the last refusal allowed: the run stops"
    else:
        body["note"] = f"{left} more refusal(s) and the run stops; follow the detail above exactly"
    return body


def _capped(text: str) -> str:
    if len(text) <= RESULT_CAP:
        return text
    return f"{text[:RESULT_CAP]}…[truncated {len(text) - RESULT_CAP} characters; read a narrower range]"
