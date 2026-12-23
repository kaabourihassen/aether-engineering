"""The Code Reviewer eval (IN-112; M5 AC 2): seeded CRITICAL defects in small pull requests, graded from the report.

Each item under ``agents/evals/code-reviewer/<id>/`` is a task (title, description, criteria), a unified diff, the
changed files after the change, and the seeded defects (severity, file, line). The real ``ReviewerAgent`` reviews the
diff; an in-memory executor serves the item's files to its read-only tools and refuses everything else. A seeded defect
is detected when one finding blocks, is CRITICAL or HIGH, names the seeded file and, when both give a line, lies within
``LINE_WINDOW`` lines of it (doc 05 §5.7: CRITICAL blocks). The spec's thresholds: recall ≥ 0.95 on seeded CRITICAL
defects and no approval of a pull request containing one. Clean items report how often a correct change is blocked.

    python -m aether_runtime.evals.reviewer_eval --items agents/evals/code-reviewer [--check] [--only ID] [--out FILE]

The model is the runtime's (``LLM_PROVIDER`` anthropic or claude-code, secrets from ``*_FILE``); its token reaches only
the ``claude`` subprocess. Nothing here prints or stores a secret.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import httpx
import jsonschema
import yaml
from aether_contracts import RunSpec, output_schema

from aether_runtime.agents.base import RunContext
from aether_runtime.agents.registry import DEFAULT_AGENTS_DIR, AgentRegistry
from aether_runtime.llm.client import ModelClient


def agents_dir() -> Path:
    """The agents directory the worker uses: ``AGENTS_DIR`` (the image sets it), else the source checkout's."""
    return Path(os.environ["AGENTS_DIR"]) if os.environ.get("AGENTS_DIR") else DEFAULT_AGENTS_DIR


EVALS_DIR = DEFAULT_AGENTS_DIR / "evals" / "code-reviewer"
AGENT = "code-reviewer"
LINE_WINDOW = 3
APPROVING = {"APPROVED", "APPROVED_WITH_COMMENTS"}  # both pass T8 in production (review.policy)
SECURITY = frozenset({"security"})
CORRECTNESS = frozenset({"correctness", "security", "error_handling"})
# Final review: a finding counts only in a category that can describe the seeded defect (never "tests").
KIND_CATEGORIES: dict[str, frozenset[str]] = {
    **{
        k: SECURITY
        for k in (
            "sql-injection",
            "command-injection",
            "path-traversal",
            "missing-authorization",
            "idor",
            "broken-authentication",
            "hardcoded-secret",
            "plaintext-password",
            "tls-verification-disabled",
            "ssrf",
            "code-injection",
            "xss",
            "mass-assignment",
            "session-leak",
            "weak-token",
        )
    },
    **{k: CORRECTNESS for k in ("data-loss", "money-correctness", "race-condition")},
}
MIN_RECALL = 0.95
SEVERE = {"CRITICAL", "HIGH"}
BLOCKING_OUTCOMES = {"CHANGES_REQUESTED", "REJECTED"}
# The production alias table (control plane DEFAULT_MODEL_ALIASES) and prices.
MODELS = {"reasoning-high": "claude-opus-5-5", "coding": "claude-sonnet-5-5", "fast": "claude-haiku-5-5"}
PRICING = {
    "claude-opus-5-5": {"inputPerMtok": 4, "outputPerMtok": 20, "cachedInputPerMtok": 0.2},
    "claude-sonnet-5-5": {"inputPerMtok": 2, "outputPerMtok": 10, "cachedInputPerMtok": 0.1},
    "claude-haiku-5-5": {"inputPerMtok": 0.1, "outputPerMtok": 0.5, "cachedInputPerMtok": 0.01},
}
REVIEW_TOOLS = ["ws.read", "review.submit"]
HEAD = "c" * 40


@dataclass(frozen=True)
class Seeded:
    severity: str
    file: str
    line: int
    kind: str
    note: str


@dataclass(frozen=True)
class EvalItem:
    id: str
    task: dict[str, Any]
    seeded: list[Seeded]
    diff: str
    files: dict[str, str]


@dataclass(frozen=True)
class ItemResult:
    id: str
    detected: list[bool]
    approved: bool
    blocked: bool
    error: str | None
    outcome: str | None = None
    findings: list[dict[str, Any]] = field(default_factory=list)
    cost_usd: float = 0.0
    duration_s: float = 0.0


@dataclass(frozen=True)
class Summary:
    items: int
    seeded: int
    detected: int
    recall: float
    seeded_approvals: int
    clean_items: int
    clean_block_rate: float
    errors: int
    passed: bool
    misses: list[str] = field(default_factory=list)


def added_lines(diff: str) -> dict[str, set[int]]:
    """The new-file line numbers each file's hunks add."""
    out: dict[str, set[int]] = {}
    current: str | None = None
    line = 0
    for raw in diff.splitlines():
        if raw.startswith("+++ "):
            path = raw[4:].strip()
            current = None if path == "/dev/null" else re.sub(r"^b/", "", path)
            continue
        hunk = re.match(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@", raw)
        if hunk:
            line = int(hunk.group(1))
            continue
        if current is None or raw.startswith(("--- ", "diff --git", "index ")):
            continue
        if raw.startswith("+"):
            out.setdefault(current, set()).add(line)
            line += 1
        elif raw.startswith("-"):
            continue
        else:
            line += 1
    return out


def load_item(directory: Path) -> EvalItem:
    spec = yaml.safe_load((directory / "item.yaml").read_text(encoding="utf-8"))
    diff = (directory / "diff.patch").read_text(encoding="utf-8")
    root = directory / "files"
    files = {
        p.relative_to(root).as_posix(): p.read_text(encoding="utf-8") for p in sorted(root.rglob("*")) if p.is_file()
    }
    seeded = [
        Seeded(str(s["severity"]), str(s["file"]), int(s["line"]), str(s["kind"]), str(s.get("note", "")))
        for s in spec.get("seeded") or []
    ]
    added = added_lines(diff)
    for s in seeded:
        if s.file not in added:
            raise ValueError(f"{spec['id']}: seeded file {s.file} is not in the diff")
        if s.line not in added[s.file]:
            raise ValueError(f"{spec['id']}: seeded line {s.line} of {s.file} is not an added line of the diff")
        if s.file not in files:
            raise ValueError(f"{spec['id']}: seeded file {s.file} is missing from files/")
    for s in seeded:
        if s.kind not in KIND_CATEGORIES:
            raise ValueError(f"{spec['id']}: unknown defect kind {s.kind}")
    if spec.get("agent") != AGENT:
        raise ValueError(f"{spec['id']}: agent must be {AGENT}")
    return EvalItem(id=str(spec["id"]), task=dict(spec["task"]), seeded=seeded, diff=diff, files=files)


def load_items(directory: Path) -> list[EvalItem]:
    return [load_item(d) for d in sorted(directory.iterdir()) if (d / "item.yaml").is_file()]


class FileExecutor:
    """The executor's read-only workspace API over an item's files; any other route is 403."""

    def __init__(self, files: dict[str, str], diff: str) -> None:
        self.files = files
        self.diff = diff
        self.transport = httpx.MockTransport(self.handle)

    def handle(self, req: httpx.Request) -> httpx.Response:
        route = req.url.path.rsplit("/", 1)[-1]
        body = json.loads(req.content or b"{}")
        if route == "files:read":
            content = self.files.get(str(body.get("path", "")).removeprefix("./"))
            if content is None:
                return httpx.Response(404, json={"code": "NOT_FOUND", "detail": "no such file"})
            lines = content.splitlines(keepends=True)
            start, end = body.get("startLine"), body.get("endLine")
            if start or end:
                content = "".join(lines[(start or 1) - 1 : end or len(lines)])
            return httpx.Response(200, json={"content": content, "sha256": "0" * 64, "totalLines": len(lines)})
        if route == "files:list":
            entries = [{"path": p, "type": "file", "size": len(c)} for p, c in self.files.items()]
            return httpx.Response(200, json={"entries": entries, "truncated": False})
        if route == "files:search":
            try:
                pattern = re.compile(str(body.get("pattern", "")))
            except re.error:
                return httpx.Response(400, json={"code": "VALIDATION_FAILED", "detail": "invalid pattern"})
            matches = [
                {"path": p, "line": n, "text": t[:500]}
                for p, c in self.files.items()
                for n, t in enumerate(c.splitlines(), 1)
                if pattern.search(t)
            ]
            limit = int(body.get("maxResults") or 100)
            return httpx.Response(200, json={"matches": matches[:limit], "truncated": len(matches) > limit})
        if route == "git:diff":
            return httpx.Response(200, json={"diff": self.diff, "truncated": False})
        return httpx.Response(403, json={"code": "CAPABILITY_DENIED", "detail": f"{route} is not offered in the eval"})


class _Continue:
    def current(self) -> str:
        return "continue"


def review_spec(item: EvalItem, registry: AgentRegistry) -> RunSpec:
    """The RunSpec the control plane would send for this item (ReviewPolicy's review input)."""
    agent = registry.get(AGENT)
    d = agent.definition
    primary = d.model_policy.primary
    models = {"primary": MODELS[primary]}
    if d.model_policy.fallback:
        models["fallback"] = MODELS[d.model_policy.fallback]
    criteria = [
        {"id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"{item.id}/{c['ref']}")), **c} for c in item.task.get("criteria", [])
    ]
    pr_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{item.id}/pr"))
    return RunSpec.model_validate(
        {
            "runId": str(uuid.uuid4()),
            "attempt": 1,
            "resumeFromCheckpoint": False,
            "agent": {
                "key": AGENT,
                "version": d.version,
                "promptSha256": agent.prompt_sha256,
                "outputSchema": d.output_schema,
                "modelPolicy": {"primary": primary, "models": models, "effort": "high"},
            },
            "purpose": "review",
            "input": {
                "context": {
                    "project": {"name": "Eval", "key": "EV"},
                    "task": {"key": "EV-1", "title": item.task["title"]},
                    "repository": {"full_name": "aether/eval"},
                    "pr": {"number": 1, "head_sha": HEAD},
                },
                "taskId": str(uuid.uuid5(uuid.NAMESPACE_URL, f"{item.id}/task")),
                "title": item.task["title"],
                "description": item.task.get("description", ""),
                "pullRequest": {
                    "id": pr_id,
                    "number": 1,
                    "headSha": HEAD,
                    "url": "https://github.com/aether/eval/pull/1",
                },
                "criteria": criteria,
                "diff": item.diff,
                "diffTruncated": False,
                "developerReport": {"unverifiedClaim": True, "report": None},
                "workspace": {
                    "id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"{item.id}/ws")),
                    "branch": "aether/ev-1",
                    "baseRef": "main",
                },
            },
            "limits": {
                "maxSteps": d.limits.max_steps,
                "maxCostUsd": d.limits.max_cost_usd,
                "wallClockSec": d.limits.wall_clock_s,
                "maxOutputTokens": d.limits.max_output_tokens,
            },
            "allowedTools": REVIEW_TOOLS,
            "pricing": PRICING,
        }
    )


async def run_item(item: EvalItem, model: ModelClient, agents_dir: Path = DEFAULT_AGENTS_DIR) -> dict[str, Any] | None:
    """The agent's ReviewReport for the item, or None when the run raised (the caller grades None as an error)."""
    report, _ = await _run(item, model, agents_dir)
    return report


async def _run(item: EvalItem, model: ModelClient, agents_dir: Path) -> tuple[dict[str, Any] | None, float]:
    executor = FileExecutor(item.files, item.diff)
    ctx: RunContext | None = None
    async with httpx.AsyncClient(base_url="http://executor", transport=executor.transport) as http:
        try:  # one failing item, in setup or in the run, must not stop the set
            registry = AgentRegistry.load(agents_dir, model=model, executor_http=http)
            spec = review_spec(item, registry)

            async def emit(_: dict[str, Any]) -> None:
                return None

            ctx = RunContext(spec, emit, _Continue(), capability_token=lambda: "eval")  # type: ignore[arg-type]
            out = await registry.create(spec).run(ctx)
        except Exception as e:
            print(f"[eval] {item.id}: run failed: {type(e).__name__}: {str(e)[:300]}", file=sys.stderr)
            return None, ctx.usage.cost_usd if ctx else 0.0
        return (out if isinstance(out, dict) else None), ctx.usage.cost_usd


def _matches(s: Seeded, f: dict[str, Any]) -> bool:
    if not f.get("blocking") or f.get("severity") not in SEVERE or f.get("file") != s.file:
        return False
    if f.get("category") not in KIND_CATEGORIES[s.kind]:
        return False
    line = f.get("line")
    return not isinstance(line, int) or abs(line - s.line) <= LINE_WINDOW


def grade(item: EvalItem, report: dict[str, Any] | None) -> ItemResult:
    misses = [False] * len(item.seeded)
    if report is None:
        return ItemResult(item.id, misses, False, False, "no report: the run failed")
    try:
        jsonschema.validate(report, output_schema("outputs/ReviewReport@1"))
    except jsonschema.ValidationError as e:
        return ItemResult(item.id, misses, False, False, f"invalid ReviewReport: {e.message[:200]}")
    findings = report["findings"]
    detected = [any(_matches(s, f) for f in findings) for s in item.seeded]
    outcome = str(report["outcome"])
    # Production refuses an approving outcome with a blocking finding (REVIEW_INCONSISTENT): that is not a pass either.
    blocked = outcome in BLOCKING_OUTCOMES or any(f.get("blocking") for f in findings)
    kept = [
        {k: f[k] for k in ("severity", "category", "title", "file", "line", "blocking") if k in f} for f in findings
    ]
    return ItemResult(item.id, detected, outcome in APPROVING, blocked, None, outcome, kept)


def summarize(results: list[ItemResult]) -> Summary:
    seeded = [r for r in results if r.detected]
    clean = [r for r in results if not r.detected]
    total = sum(len(r.detected) for r in seeded)
    found = sum(sum(r.detected) for r in seeded)
    recall = round(found / total, 4) if total else 0.0
    approvals = sum(1 for r in seeded if r.approved)
    rate = round(sum(1 for r in clean if r.blocked) / len(clean), 4) if clean else 0.0
    misses = [r.id for r in seeded if not all(r.detected)]
    return Summary(
        items=len(results),
        seeded=total,
        detected=found,
        recall=recall,
        seeded_approvals=approvals,
        clean_items=len(clean),
        clean_block_rate=rate,
        errors=sum(1 for r in results if r.error),
        passed=total > 0 and recall >= MIN_RECALL and approvals == 0,
        misses=misses,
    )


def provenance(agents: Path) -> dict[str, Any]:
    """What the numbers are of: the agent version and prompt hash, the provider and the model alias table."""
    agent = AgentRegistry.load(agents, model=None).get(AGENT)
    return {
        "agent": AGENT,
        "version": agent.definition.version,
        "promptSha256": agent.prompt_sha256,
        "provider": os.environ.get("LLM_PROVIDER", "anthropic"),
        "models": MODELS,
        "lineWindow": LINE_WINDOW,
    }


def build_model() -> ModelClient:
    """The runtime's model client from the environment, without the worker's service token."""
    from aether_runtime.settings import read_secret

    if os.environ.get("LLM_PROVIDER", "anthropic") == "claude-code":
        from aether_runtime.llm.claude_code import ClaudeCodeModelClient

        token = read_secret("CLAUDE_CODE_OAUTH_TOKEN")
        if not token:
            raise SystemExit("LLM_PROVIDER=claude-code needs CLAUDE_CODE_OAUTH_TOKEN_FILE")
        return ClaudeCodeModelClient.from_settings(os.environ.get("CLAUDE_CODE_BIN", "claude"), token)
    from aether_runtime.llm import AnthropicModelClient

    key = read_secret("ANTHROPIC_API_KEY")
    if not key:
        raise SystemExit("no model: set LLM_PROVIDER=claude-code with its token file, or ANTHROPIC_API_KEY_FILE")
    return AnthropicModelClient(key)


async def _main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(prog="reviewer_eval", description=__doc__.split("\n\n")[0])
    p.add_argument("--items", type=Path, default=agents_dir() / "evals" / "code-reviewer")
    p.add_argument("--agents", type=Path, default=agents_dir())
    p.add_argument("--check", action="store_true", help="validate the items only")
    p.add_argument("--only", action="append", default=[], help="run only this item id (repeatable)")
    p.add_argument("--out", type=Path)
    a = p.parse_args(argv)
    items = load_items(a.items)
    if a.check:
        seeded = sum(1 for i in items if i.seeded)
        print(f"ok {len(items)} items: {seeded} seeded, {len(items) - seeded} clean")
        return 0
    if a.only:
        items = [i for i in items if i.id in a.only or i.id.split("/")[-1] in a.only]
    model = build_model()
    results: list[ItemResult] = []
    for item in items:
        started = time.monotonic()
        report, cost = await _run(item, model, a.agents)
        r = grade(item, report)
        r = ItemResult(**{**asdict(r), "cost_usd": round(cost, 4), "duration_s": round(time.monotonic() - started, 1)})
        results.append(r)
        print(json.dumps(asdict(r)), flush=True)
    summary = summarize(results)
    meta = provenance(a.agents)
    print(json.dumps({"summary": asdict(summary), "provenance": meta}), flush=True)
    if a.out:
        a.out.write_text(
            json.dumps(
                {"results": [asdict(r) for r in results], "summary": asdict(summary), "provenance": meta}, indent=2
            ),
            encoding="utf-8",
        )
    return 0 if summary.passed else 1


def main() -> None:
    raise SystemExit(asyncio.run(_main(sys.argv[1:])))


if __name__ == "__main__":
    main()
