"""The developer tool loop as a LangGraph StateGraph (IN-66).

gather → act ⇄ tools; act without tool calls → verify; verify passes → finalize, fails → act (at most
``max_verify`` times) → escalate. Three policy denials also escalate. ``verify`` is the platform's check, not the
model's: it asks the executor for the branch state itself and needs a commit ahead of base, a clean worktree and a
passing fresh suite run on the current head for every suite the task names.

No checkpointer: a retried attempt restarts the graph and the worktree keeps the work (the M3e plan's ruling).
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, TypedDict

from langgraph.graph import END, START, StateGraph

from aether_runtime.agents.base import AgentError
from aether_runtime.llm.client import ModelResponse, ToolCall
from aether_runtime.tools.workspace import MAX_DENIALS, ToolOutcome

SUITE_TOOL = "qa_run_suite"


class LoopState(TypedDict):
    messages: list[dict[str, Any]]
    pending: list[ToolCall]
    verify_attempts: int
    suite_records: list[dict[str, Any]]
    verified: dict[str, Any] | None
    blocked: tuple[str, str, str] | None  # (error class, code, message)
    final: dict[str, Any] | None


@dataclass
class LoopDeps:
    first_message: str
    act: Callable[[list[dict[str, Any]]], Awaitable[ModelResponse]]
    run_tool: Callable[[ToolCall], Awaitable[ToolOutcome]]
    status: Callable[[], Awaitable[dict[str, Any]]]
    finalize: Callable[[LoopState], Awaitable[dict[str, Any]]]
    denials: Callable[[], int]
    check: Callable[[], None]
    suites: list[str]
    # IN-92: what the platform still misses before the run may finish (the reviewer changes nothing: none).
    missing: Callable[[dict[str, Any], list[dict[str, Any]], list[str]], list[str]] | None = None
    # M5c: the tool whose successful results are the run's evidence records (qa_run_suite, or security_scan).
    record_tool: str = SUITE_TOOL
    # How one successful result of record_tool becomes records (a scan returns one per scanner).
    records_of: Callable[[dict[str, Any]], list[dict[str, Any]]] = lambda raw: [raw]
    max_verify: int = 2
    max_denials: int = MAX_DENIALS


def passing_records(status: dict[str, Any], records: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """The latest passing, fresh, clean suite record on the current head, per suite."""
    out: dict[str, dict[str, Any]] = {}
    for r in records:
        if (
            r.get("headSha") == status.get("headSha")
            and r.get("exitCode") == 0
            and r.get("freshInstall") is True
            and r.get("dirty") is False
            and r.get("scriptsChanged") is False
            and not r.get("timedOut")
        ):
            out[str(r.get("suite"))] = r
    return out


def missing_evidence(status: dict[str, Any], records: list[dict[str, Any]], suites: list[str]) -> list[str]:
    missing: list[str] = []
    merging = status.get("mergeConflicts")
    if isinstance(merging, list):
        # IN-149: the platform merged the default branch and left the conflicts for this task to resolve.
        left = ", ".join(str(p) for p in merging) or "none left unmerged"
        missing.append(
            f"a merge of the default branch into this branch is in progress (unmerged: {left}): remove the conflict "
            "markers keeping both sides' intent (for a lockfile, run the lock phase instead of editing it), then "
            "commit everything with ws_git_commit, which makes the merge commit"
        )
    if int(status.get("ahead", 0)) < 1:
        missing.append("no commit ahead of base (commit your work with ws_git_commit)")
    if status.get("dirty"):
        missing.append("the worktree has uncommitted changes (commit or revert them)")
    passing = passing_records(status, records)
    head = status.get("headSha")
    wanted = suites or []
    if wanted:
        absent = [s for s in wanted if s not in passing]
        if absent:
            missing.append(
                f"no passing fresh suite on head {head} for {', '.join(absent)} "
                "(run qa_run_suite with fresh: true after your last commit)"
            )
    elif not passing:
        missing.append(
            f"no passing fresh suite on head {head} (run qa_run_suite with fresh: true after your last commit)"
        )
    return missing


def build_tool_loop(deps: LoopDeps) -> Any:
    async def gather(state: LoopState) -> dict[str, Any]:
        return {"messages": [{"role": "user", "content": deps.first_message}]}

    async def act(state: LoopState) -> dict[str, Any]:
        resp = await deps.act(state["messages"])
        content = resp.content or [{"type": "text", "text": resp.text or "(no output)"}]
        return {"messages": [*state["messages"], {"role": "assistant", "content": content}], "pending": resp.tool_calls}

    async def tools(state: LoopState) -> dict[str, Any]:
        results: list[dict[str, Any]] = []
        records = list(state["suite_records"])
        for call in state["pending"]:
            deps.check()
            outcome = await deps.run_tool(call)
            results.append(
                {
                    "type": "tool_result",
                    "tool_use_id": call.id,
                    "content": outcome.content,
                    "is_error": outcome.is_error,
                }
            )
            if call.name == deps.record_tool and not outcome.is_error and isinstance(outcome.raw, dict):
                records.extend(deps.records_of(outcome.raw))
        update: dict[str, Any] = {
            "messages": [*state["messages"], {"role": "user", "content": results}],
            "pending": [],
            "suite_records": records,
        }
        if deps.denials() >= deps.max_denials:
            update["blocked"] = (
                "POLICY_DENIED",
                "POLICY_DENIALS",
                f"{deps.denials()} workspace tool calls were denied by policy",
            )
        return update

    async def verify(state: LoopState) -> dict[str, Any]:
        status = await deps.status()
        missing = (deps.missing or missing_evidence)(status, state["suite_records"], deps.suites)
        if not missing:
            return {"verified": status}
        attempts = state["verify_attempts"] + 1
        if attempts > deps.max_verify:
            return {"verify_attempts": attempts, "blocked": ("AGENT_BLOCKED", "VERIFY_FAILED", "; ".join(missing))}
        feedback = (
            "The platform checked the branch and the task is not finished: "
            + "; ".join(missing)
            + ". Continue with the tools, then stop when it is done."
        )
        return {"verify_attempts": attempts, "messages": [*state["messages"], {"role": "user", "content": feedback}]}

    async def finalize(state: LoopState) -> dict[str, Any]:
        return {"final": await deps.finalize(state)}

    async def escalate(state: LoopState) -> dict[str, Any]:
        error_class, code, message = state["blocked"] or ("AGENT_BLOCKED", "VERIFY_FAILED", "unknown")
        raise AgentError("needs_human", error_class, code, message[:4000])

    def after_act(state: LoopState) -> str:
        return "tools" if state["pending"] else "verify"

    def after_tools(state: LoopState) -> str:
        return "escalate" if state["blocked"] else "act"

    def after_verify(state: LoopState) -> str:
        if state["verified"] is not None:
            return "finalize"
        return "escalate" if state["blocked"] else "act"

    g = StateGraph(LoopState)
    g.add_node("gather", gather)
    g.add_node("act", act)
    g.add_node("tools", tools)
    g.add_node("verify", verify)
    g.add_node("finalize", finalize)
    g.add_node("escalate", escalate)
    g.add_edge(START, "gather")
    g.add_edge("gather", "act")
    g.add_conditional_edges("act", after_act, {"tools": "tools", "verify": "verify"})
    g.add_conditional_edges("tools", after_tools, {"act": "act", "escalate": "escalate"})
    g.add_conditional_edges("verify", after_verify, {"finalize": "finalize", "act": "act", "escalate": "escalate"})
    g.add_edge("finalize", END)
    g.add_edge("escalate", END)
    return g.compile()


def initial_state() -> LoopState:
    return {
        "messages": [],
        "pending": [],
        "verify_attempts": 0,
        "suite_records": [],
        "verified": None,
        "blocked": None,
        "final": None,
    }
