"""Host-side git for one worktree (doc 11 §5, doc 07 §6): status, diff, commit."""

from __future__ import annotations

from pathlib import Path

import pytest
from aether_executor.errors import InvalidInput
from aether_executor.git import Git
from aether_executor.storage import Storage
from aether_executor.workspace_git import MAX_DIFF_BYTES, MAX_STATUS_FILES, WorkspaceGit
from aether_executor.workspaces import Workspaces
from test_files import provision


@pytest.fixture
async def wsg(storage: Storage, source_url: str) -> tuple[WorkspaceGit, str, Path]:
    wid, path = await provision(storage, source_url)
    git = Git(storage)
    return WorkspaceGit(storage, git, Workspaces(storage, git)), wid, path


async def test_status_clean_then_dirty(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, path = wsg
    clean = await g.status(wid)
    assert (clean.dirty, clean.files, clean.ahead, clean.truncated) == (False, [], 0, False)
    assert clean.head_sha == clean.base_sha
    assert clean.branch.startswith("aether/f-")
    (path / "a.txt").write_text("new\n", encoding="utf-8")
    (path / "README.md").write_text("changed\n", encoding="utf-8")
    dirty = await g.status(wid)
    assert dirty.dirty is True
    assert {(f.path, f.status) for f in dirty.files} == {("a.txt", "??"), ("README.md", " M")}


async def test_diff_against_base_head_and_sha(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, path = wsg
    base = (await g.status(wid)).base_sha
    (path / "README.md").write_text("changed\n", encoding="utf-8")
    for against in ("base", "HEAD", base):
        result = await g.diff(wid, against)
        assert "+changed" in result.diff and result.truncated is False
        assert (result.stats.files_changed, result.stats.insertions, result.stats.deletions) == (1, 1, 1)
    with pytest.raises(InvalidInput):
        await g.diff(wid, "f" * 40)


async def test_diff_is_capped(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, path = wsg
    (path / "README.md").write_text(
        "x" * 99 + "\n" * 1 + ("y" * 99 + "\n") * (3 * 1024 * 1024 // 100), encoding="utf-8"
    )
    result = await g.diff(wid, "HEAD")
    assert result.truncated is True
    assert len(result.diff.encode("utf-8")) <= MAX_DIFF_BYTES


async def test_status_is_capped(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, path = wsg
    many = path / "many"
    many.mkdir()
    for i in range(MAX_STATUS_FILES + 1):
        (many / f"f{i}.txt").write_text("x", encoding="utf-8")
    result = await g.status(wid)
    assert len(result.files) == MAX_STATUS_FILES
    assert result.truncated is True and result.dirty is True


async def test_status_ignores_a_tampered_dot_git_file(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    """Sandbox code can rewrite the worktree's .git file; host-side git never reads it."""
    g, wid, path = wsg
    dotgit = path / ".git"
    dotgit.chmod(0o644)
    with dotgit.open("r+", encoding="utf-8") as fh:  # "w" cannot open git's hidden .git file on Windows
        fh.truncate(0)
        fh.write("gitdir: /tmp/evil\n")
    assert (await g.status(wid)).dirty is False
