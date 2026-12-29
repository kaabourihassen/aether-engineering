"""IN-149: while a merge of the default branch the platform started is in progress, verify names what is left."""

from __future__ import annotations

from aether_runtime.graphs.tool_loop import missing_evidence

HEAD = "a" * 40
GREEN = {"headSha": HEAD, "exitCode": 0, "freshInstall": True, "dirty": False, "scriptsChanged": False, "suite": "unit"}


def test_unmerged_paths_are_named_with_how_to_finish() -> None:
    status = {"ahead": 1, "dirty": True, "headSha": HEAD, "mergeConflicts": ["package-lock.json", "vitest.config.ts"]}
    [first, *_] = missing_evidence(status, [GREEN], ["unit"])
    assert "merge of the default branch" in first
    assert "package-lock.json, vitest.config.ts" in first
    assert "lock phase" in first and "ws_git_commit" in first


def test_no_merge_no_message() -> None:
    status = {"ahead": 1, "dirty": False, "headSha": HEAD}
    assert missing_evidence(status, [GREEN], ["unit"]) == []
