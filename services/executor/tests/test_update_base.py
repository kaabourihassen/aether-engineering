"""IN-144: a task branch cut before its prerequisites merged is brought up to date with the default branch."""

from __future__ import annotations

import pytest
from aether_executor.storage import Storage
from aether_executor.update_base import BaseUpdater, UpdateBaseRequest
from executor_fixtures import git
from git_http_server import GitRemote
from test_push import REPO, commit, provisioned


def advance_main(remote: GitRemote, files: dict[str, str]) -> str:
    """Pushes one commit to the remote's main, as a merged pull request would."""
    work = remote.root.parent / "advance"
    git("clone", str(remote.root / "shop.git"), str(work))
    for path, content in files.items():
        (work / path).write_bytes(content.encode("utf-8"))
    git("add", ".", cwd=work)
    git("commit", "-m", "merged prerequisite", cwd=work)
    git("push", "origin", "HEAD:main", cwd=work)
    return git("rev-parse", "HEAD", cwd=work)


def tree(storage: Storage, wid: str) -> list[str]:
    return [f"--git-dir={storage.mirror(REPO) / 'worktrees' / wid}", f"--work-tree={storage.workspace(wid)}"]


def req(remote: GitRemote) -> UpdateBaseRequest:
    return UpdateBaseRequest.model_validate({"defaultBranch": "main", "token": remote.token})


async def test_main_moved_merges_it_into_the_branch_and_records_the_new_base(
    storage: Storage, git_remote: GitRemote
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    mine = commit(storage, wid, {"services/analytics/main.py": "app = 1\n"})
    main = advance_main(git_remote, {"package.json": '{"name": "ledgerwatch"}\n'})

    result = await BaseUpdater(storage, g, ws, commit_email="bot@example.test").update(wid, req(git_remote))

    assert result.updated is True and result.conflict is False
    assert result.base_sha == main
    assert ws.base_of(wid) == main  # the diff the push and the reviews see is the task's own work
    head = git(*tree(storage, wid), "rev-parse", "HEAD")
    assert result.head_sha == head
    git(*tree(storage, wid), "merge-base", "--is-ancestor", mine, head)
    assert (storage.workspace(wid) / "package.json").is_file()
    assert (storage.workspace(wid) / "services/analytics/main.py").is_file()
    assert git(*tree(storage, wid), "status", "--porcelain") == ""


async def test_a_branch_already_on_main_is_left_alone(storage: Storage, git_remote: GitRemote) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    mine = commit(storage, wid, {"a.txt": "a\n"})
    base = ws.base_of(wid)

    result = await BaseUpdater(storage, g, ws, commit_email="bot@example.test").update(wid, req(git_remote))

    assert result.updated is False and result.conflict is False
    assert result.base_sha == base and result.head_sha == mine


async def test_a_conflict_changes_nothing_and_names_the_files(storage: Storage, git_remote: GitRemote) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    mine = commit(storage, wid, {"README.md": "# mine\n"})
    base = ws.base_of(wid)
    advance_main(git_remote, {"README.md": "# theirs\n"})

    result = await BaseUpdater(storage, g, ws, commit_email="bot@example.test").update(wid, req(git_remote))

    assert result.updated is False and result.conflict is True
    assert result.conflicts == ["README.md"]
    assert git(*tree(storage, wid), "rev-parse", "HEAD") == mine
    assert ws.base_of(wid) == base
    assert git(*tree(storage, wid), "status", "--porcelain") == ""
    assert (storage.workspace(wid) / "README.md").read_text() == "# mine\n"


async def test_uncommitted_changes_refuse_the_update(storage: Storage, git_remote: GitRemote) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    advance_main(git_remote, {"package.json": "{}\n"})
    (storage.workspace(wid) / "scratch.txt").write_bytes(b"x\n")

    with pytest.raises(Exception, match="uncommitted"):
        await BaseUpdater(storage, g, ws, commit_email="bot@example.test").update(wid, req(git_remote))


def keep(remote: GitRemote) -> UpdateBaseRequest:
    return UpdateBaseRequest.model_validate({"defaultBranch": "main", "token": remote.token, "keepConflicts": True})


async def test_keep_conflicts_leaves_the_merge_for_the_developer(storage: Storage, git_remote: GitRemote) -> None:
    """IN-149: a PO-approved PR GitHub will not merge (conflicts with main): the developer resolves the merge."""
    from aether_executor.workspace_git import WorkspaceGit

    ws, wid, g = await provisioned(storage, git_remote)
    mine = commit(storage, wid, {"README.md": "# mine\n"})
    main = advance_main(git_remote, {"README.md": "# theirs\n", "other.txt": "o\n"})

    result = await BaseUpdater(storage, g, ws, commit_email="bot@example.test").update(wid, keep(git_remote))

    assert (result.updated, result.conflict, result.in_progress, result.conflicts) == (False, True, True, ["README.md"])
    assert git(*tree(storage, wid), "rev-parse", "HEAD") == mine
    assert "<<<<<<<" in (storage.workspace(wid) / "README.md").read_text()
    assert ws.base_of(wid) == main  # the resolution commit has main as a parent
    wg = WorkspaceGit(storage, g, ws)
    status = await wg.status(wid)
    assert [getattr(p, "root", p) for p in status.merge_conflicts or []] == ["README.md"]

    with pytest.raises(Exception, match=r"conflict markers remain in README\.md"):
        await wg.commit(wid, message="merge main", paths=None, task="t", run_id="r", agent="dev")

    (storage.workspace(wid) / "README.md").write_bytes(b"# mine and theirs\n")
    head = await wg.commit(
        wid, message="Merge main into the task branch", paths=None, task="t", run_id="r", agent="dev"
    )
    parents = git(*tree(storage, wid), "rev-list", "--parents", "-n", "1", head).split()
    assert parents[1:] == [mine, main]
    assert (await wg.status(wid)).merge_conflicts is None
