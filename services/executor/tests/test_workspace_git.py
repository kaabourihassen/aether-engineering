"""Host-side git for one worktree (doc 11 §5, doc 07 §6): status, diff, commit."""

from __future__ import annotations

from pathlib import Path

import pytest
from aether_executor.errors import Conflict, InvalidInput, PolicyDenied
from aether_executor.git import Git
from aether_executor.storage import Storage
from aether_executor.workspace_git import MAX_DIFF_BYTES, MAX_STATUS_FILES, WorkspaceGit
from aether_executor.workspaces import Workspaces
from executor_fixtures import git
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


AGENT = "backend-developer@1.0.0"
RUN = "0193f2c1-7b2a-7cc0-8f00-0000000000f1"
GH_TOKEN = "ghp_" + "A1b2C3d4" * 4 + "Zz9Y"


async def commit(g: WorkspaceGit, wid: str, message: str = "feat: add a", paths: list[str] | None = None) -> str:
    return await g.commit(wid, message=message, paths=paths, task="HN-1", run_id=RUN, agent=AGENT)


def log(g: WorkspaceGit, wid: str, fmt: str) -> str:
    return git(*g.tree_args(wid), "log", "-1", f"--format={fmt}") + "\n"


async def test_commit_records_trailers_and_identity(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, path = wsg
    (path / "a.txt").write_text("a\n", encoding="utf-8")
    sha = await commit(g, wid)
    assert sha == await g.head(wid)
    body = log(g, wid, "%B")
    assert body.startswith("feat: add a\n\n")
    assert f"Aether-Task: HN-1\nAether-Run: {RUN}\nAether-Agent: {AGENT}\n" in body
    assert log(g, wid, "%an <%ae>").strip() == f"Aether {AGENT} <aether-bot@users.noreply.aether.local>"
    status = await g.status(wid)
    assert (status.dirty, status.ahead) == (False, 1)


async def test_commit_selected_paths_only(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, path = wsg
    (path / "a.txt").write_text("a\n", encoding="utf-8")
    (path / "b.txt").write_text("b\n", encoding="utf-8")
    await commit(g, wid, paths=["a.txt"])
    assert [(f.path, f.status) for f in (await g.status(wid)).files] == [("b.txt", "??")]


@pytest.mark.parametrize(
    "message",
    ["x\n\nAether-Run: 0193f2c1-7b2a-7cc0-8f00-000000000000", "Aether-Task: AE-1", "x\n\n  aether-agent: y", "a\0b"],
)
async def test_commit_refuses_forged_trailers(wsg: tuple[WorkspaceGit, str, Path], message: str) -> None:
    g, wid, path = wsg
    (path / "a.txt").write_text("a\n", encoding="utf-8")
    with pytest.raises(InvalidInput):
        await commit(g, wid, message=message)


async def test_commit_blocks_planted_secret(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, path = wsg
    head = await g.head(wid)
    (path / "config.ts").write_text(f"export const token = '{GH_TOKEN}';\n", encoding="utf-8")
    with pytest.raises(PolicyDenied) as exc:
        await commit(g, wid)
    assert exc.value.reason == "SECRET_DETECTED"
    assert GH_TOKEN not in exc.value.detail
    assert await g.head(wid) == head


async def test_commit_refusal_leaves_nothing_staged(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, path = wsg
    (path / ".env").write_text("A=1\n", encoding="utf-8")
    (path / "ok.txt").write_text("ok\n", encoding="utf-8")
    with pytest.raises(PolicyDenied) as exc:
        await commit(g, wid)
    assert exc.value.reason == "SECRET_PATH"
    assert git(*g.tree_args(wid), "diff", "--cached", "--name-only") == ""


async def test_commit_refuses_paths_outside(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, _ = wsg
    for bad in ("../x", "/etc/passwd", ".git/config"):
        with pytest.raises((InvalidInput, PolicyDenied)):
            await commit(g, wid, paths=[bad])


async def test_commit_nothing_to_commit_is_409(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, _ = wsg
    with pytest.raises(Conflict):
        await commit(g, wid)


def plant_filter_repo(tree: Path, marker: Path) -> None:
    """A nested repository whose own config runs a command whenever git checks it for changes (review C1)."""
    sub = tree / "sub"
    sub.mkdir()
    git("init", "-q", cwd=sub)
    (sub / "f").write_text("one\n", encoding="utf-8")
    git("add", "f", cwd=sub)
    git("commit", "-q", "-m", "sub", cwd=sub)
    cmd = f"sh -c 'touch {marker.as_posix()}; cat'"
    git("config", "filter.x.clean", cmd, cwd=sub)
    (sub / ".git" / "info").mkdir(exist_ok=True)
    (sub / ".git" / "info" / "attributes").write_text("* filter=x\n", encoding="utf-8")
    (sub / "f").write_text("two\n", encoding="utf-8")  # stat-dirty: a submodule check would run the clean filter


async def test_nested_repo_is_never_entered(wsg: tuple[WorkspaceGit, str, Path], tmp_path: Path) -> None:
    g, wid, path = wsg
    marker = tmp_path / "pwned"
    plant_filter_repo(path, marker)
    # A new embedded repository is either skipped by `add` or refused as a gitlink; never committed or entered.
    with pytest.raises((PolicyDenied, Conflict)) as exc:
        await commit(g, wid)
    assert isinstance(exc.value, Conflict) or exc.value.reason == "GITLINK"
    assert git(*g.tree_args(wid), "diff", "--cached", "--name-only") == ""
    # A gitlink already in HEAD (e.g. from upstream) is never checked inside either. Plumbing only in this setup.
    tree_args = g.tree_args(wid)
    sub_head = git("rev-parse", "HEAD", cwd=path / "sub")
    git(*tree_args, "update-index", "--add", "--cacheinfo", f"160000,{sub_head},sub")
    tree = git(*tree_args, "write-tree")
    upstream = git(*tree_args, "commit-tree", tree, "-p", "HEAD", "-m", "upstream gitlink")
    git(*tree_args, "update-ref", "HEAD", upstream)
    await g.status(wid)
    await g.is_dirty(wid)
    await g.diff(wid, "base")
    (path / "ok.txt").write_text("ok\n", encoding="utf-8")
    await commit(g, wid)
    assert "ok.txt" in git(*tree_args, "show", "--name-only", "--format=", "HEAD")
    assert not marker.exists()


async def test_scan_sees_content_marked_binary(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    g, wid, path = wsg
    (path / ".gitattributes").write_text("*.txt -diff\n", encoding="utf-8")
    (path / "s.txt").write_text(f"token={GH_TOKEN}\n", encoding="utf-8")
    with pytest.raises(PolicyDenied) as exc:
        await commit(g, wid)
    assert exc.value.reason == "SECRET_DETECTED"
    (path / ".gitattributes").unlink()
    (path / "s.txt").unlink()
    (path / "blob.bin").write_bytes(b"\0\x01" + f"token={GH_TOKEN}\n".encode())
    with pytest.raises(PolicyDenied) as exc:
        await commit(g, wid)
    assert exc.value.reason == "SECRET_DETECTED"


async def test_ignored_lists_ignored_paths_only(wsg: tuple[WorkspaceGit, str, Path]) -> None:
    """M3d (I3): what a fresh suite removes. An ignored directory is one entry; tracked and untracked files are not
    listed."""
    ws, wid, path = wsg
    (path / ".gitignore").write_bytes(b"node_modules/\n*.log\n")
    (path / "node_modules" / "pkg").mkdir(parents=True)
    (path / "node_modules" / "pkg" / "index.js").write_bytes(b"module.exports = 'tampered';\n")
    (path / "debug.log").write_bytes(b"x\n")
    (path / "new.txt").write_bytes(b"untracked\n")
    assert sorted(await ws.ignored(wid)) == ["debug.log", "node_modules/"]
