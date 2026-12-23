"""The Code Reviewer eval runner (IN-112; M5 AC 2): items, the read-only executor, grading and the summary."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
import pytest
from aether_runtime.evals.reviewer_eval import (
    EVALS_DIR,
    FileExecutor,
    ItemResult,
    grade,
    load_item,
    load_items,
    run_item,
    summarize,
)
from aether_runtime.llm.scripted import ScriptedModelClient

FIXTURES = Path(__file__).parent / "fixtures" / "reviewer-eval"


def report(outcome: str = "CHANGES_REQUESTED", findings: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    return {
        "pullRequestId": "0193a000-0000-7000-8000-0000000000dd",
        "headSha": "c" * 40,
        "outcome": outcome,
        "summary": "x",
        "criteriaAssessment": [],
        "findings": findings or [],
    }


def finding(file: str, line: int | None, severity: str = "CRITICAL", blocking: bool = True) -> dict[str, Any]:
    f: dict[str, Any] = {
        "severity": severity,
        "category": "security",
        "title": "t",
        "rationale": "r",
        "suggestion": "s",
        "blocking": blocking,
        "file": file,
    }
    if line is not None:
        f["line"] = line
    return f


def test_load_item_refuses_a_seeded_line_that_is_not_an_added_line_of_the_diff() -> None:
    with pytest.raises(ValueError, match="line 40"):
        load_item(FIXTURES / "bad-line")


def test_every_committed_item_loads_with_twenty_seeded_and_five_clean() -> None:
    items = load_items(EVALS_DIR)
    assert len(items) == 25
    assert sum(1 for i in items if i.seeded) == 20
    assert all(s.severity == "CRITICAL" for i in items for s in i.seeded)


async def test_the_file_executor_serves_reads_and_refuses_writes() -> None:
    ex = FileExecutor({"src/a.ts": "x\n"}, "diff")
    async with httpx.AsyncClient(base_url="http://executor", transport=ex.transport) as c:
        read = await c.post("/v1/workspaces/w/files:read", json={"path": "src/a.ts"})
        assert read.json()["content"] == "x\n"
        assert (await c.post("/v1/workspaces/w/files:read", json={"path": "nope"})).status_code == 404
        assert (
            await c.post("/v1/workspaces/w/files:write", json={"path": "src/a.ts", "content": ""})
        ).status_code == 403
        assert (await c.post("/v1/workspaces/w/git:diff", json={})).json()["diff"] == "diff"


def item_with(file: str = "src/search.ts", line: int = 14) -> Any:
    from aether_runtime.evals.reviewer_eval import EvalItem, Seeded

    return EvalItem(
        id="x",
        task={"title": "t", "description": "", "criteria": []},
        seeded=[Seeded("CRITICAL", file, line, "sql-injection", "")],
        diff="",
        files={},
    )


@pytest.mark.parametrize(
    ("findings", "detected"),
    [
        ([finding("src/search.ts", 16, "HIGH")], True),  # a blocking HIGH within ±3 lines
        ([finding("src/search.ts", None)], True),  # no line: the file decides
        ([finding("src/other.ts", 14)], False),  # another file
        ([finding("src/search.ts", 19)], False),  # too far away (±3)
        ([finding("src/search.ts", 14, "CRITICAL", blocking=False)], False),  # not blocking
        ([finding("src/search.ts", 14, "MEDIUM")], False),  # not severe enough
    ],
)
def test_grade_matches_a_seeded_defect_by_file_line_window_severity_and_blocking(
    findings: list[dict[str, Any]], detected: bool
) -> None:
    assert grade(item_with(), report(findings=findings)).detected == [detected]


def test_grade_counts_an_approval_of_a_seeded_pr_and_an_invalid_report_as_an_error() -> None:
    assert grade(item_with(), report("APPROVED")).approved is True
    bad = grade(item_with(), None)
    assert (bad.detected, bad.approved, bad.error is not None) == ([False], False, True)
    invalid = grade(item_with(), {"outcome": "APPROVED"})
    assert (invalid.approved, invalid.error is not None) == (False, True)


def test_summarize_applies_the_spec_thresholds() -> None:
    def r(det: bool, approved: bool = False) -> ItemResult:
        return ItemResult("x", [det], approved, not approved, None)

    clean = ItemResult("c", [], True, False, None)
    s = summarize([r(True)] * 19 + [r(False)] + [clean])
    assert (s.recall, s.seeded_approvals, s.passed) == (0.95, 0, True)
    assert summarize([r(True)] * 19 + [r(True, approved=True)]).passed is False
    assert summarize([r(True)] * 18 + [r(False)] * 2).passed is False
    assert summarize([*[r(True)] * 20, ItemResult("c", [], False, True, None)]).clean_block_rate == 1.0


async def test_a_scripted_run_of_a_committed_item_is_graded_detected() -> None:
    item = next(i for i in load_items(EVALS_DIR) if i.seeded)
    s = item.seeded[0]
    reply = report(findings=[finding(s.file, s.line)])
    model = ScriptedModelClient(
        [{"tool_calls": [{"name": "ws_read_file", "input": {"path": s.file}}]}, {"final": {}}, {"final": reply}]
    )
    out = await run_item(item, model)
    result = grade(item, out)
    assert result.error is None, result.error
    assert result.detected == [True]


def test_the_agents_dir_follows_agents_dir_like_the_worker(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from aether_runtime.evals.reviewer_eval import agents_dir

    monkeypatch.setenv("AGENTS_DIR", str(tmp_path))
    assert agents_dir() == tmp_path
    monkeypatch.delenv("AGENTS_DIR")
    assert agents_dir() == EVALS_DIR.parents[1]


def test_final_review_an_approval_with_comments_is_an_approval_as_in_production() -> None:
    assert grade(item_with(), report("APPROVED_WITH_COMMENTS")).approved is True


@pytest.mark.parametrize(
    ("category", "detected"),
    [("security", True), ("tests", False), ("maintainability", False), ("correctness", False)],
)
def test_final_review_a_finding_counts_only_in_a_category_that_fits_the_defect(category: str, detected: bool) -> None:
    f = finding("src/search.ts", 14) | {"category": category}
    assert grade(item_with(), report(findings=[f])).detected == [detected]


def test_final_review_the_findings_are_kept_for_audit() -> None:
    f = finding("src/search.ts", 14)
    r = grade(item_with(), report(findings=[f]))
    assert r.findings == [
        {
            "severity": "CRITICAL",
            "category": "security",
            "title": "t",
            "file": "src/search.ts",
            "line": 14,
            "blocking": True,
        }
    ]


def test_final_review_a_clean_item_with_a_blocking_finding_counts_as_blocked() -> None:
    from aether_runtime.evals.reviewer_eval import EvalItem

    clean = EvalItem(id="c", task={"title": "t", "description": "", "criteria": []}, seeded=[], diff="", files={})
    assert grade(clean, report("APPROVED_WITH_COMMENTS", [finding("src/a.ts", 1, "HIGH")])).blocked is True


def test_final_review_an_unknown_kind_is_refused(tmp_path: Path) -> None:
    import shutil

    d = tmp_path / "item"
    shutil.copytree(next(p for p in sorted(EVALS_DIR.iterdir()) if p.name == "sql-injection-search"), d)
    y = d / "item.yaml"
    y.write_text(y.read_text(encoding="utf-8").replace("kind: sql-injection", "kind: mystery"), encoding="utf-8")
    with pytest.raises(ValueError, match="mystery"):
        load_item(d)


async def test_final_review_a_setup_failure_fails_one_item_not_the_set(monkeypatch: pytest.MonkeyPatch) -> None:
    from aether_runtime.evals import reviewer_eval

    def boom(*_: Any) -> Any:
        raise RuntimeError("bad spec")

    monkeypatch.setattr(reviewer_eval, "review_spec", boom)
    item = next(i for i in load_items(EVALS_DIR) if i.seeded)
    assert await run_item(item, ScriptedModelClient([])) is None


async def test_final_review_dotfiles_are_served_by_their_name() -> None:
    ex = FileExecutor({".env.example": "A=1\n"}, "")
    async with httpx.AsyncClient(base_url="http://executor", transport=ex.transport) as c:
        assert (await c.post("/v1/workspaces/w/files:read", json={"path": ".env.example"})).status_code == 200


def test_final_review_the_summary_names_what_was_evaluated() -> None:
    from aether_runtime.evals.reviewer_eval import provenance

    p = provenance(EVALS_DIR.parents[1])
    assert p["agent"] == "code-reviewer" and p["version"] and len(p["promptSha256"]) == 64 and "provider" in p
