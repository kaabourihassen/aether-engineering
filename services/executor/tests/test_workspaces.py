"""Mirrors and per-task worktrees (doc 11 §2/§5, D-06, IN-44, Review Focus 2 and 3)."""

from __future__ import annotations

import asyncio
import os
import stat
from pathlib import Path

import pytest
from aether_contracts import WorkspaceProvisionRequest
from aether_executor.errors import InvalidInput, NotFound
from aether_executor.git import Git
from aether_executor.storage import Storage
from aether_executor.workspaces import Workspaces
from executor_fixtures import PROFILE, git, new_id, seed_source

REPO = "0193f2c1-7b2a-7cc0-8f00-0000000000a1"
PROJECT = "0193f2c1-7b2a-7cc0-8f00-0000000000b1"


def request(
    url: str, workspace_id: str | None = None, branch: str | None = None, base: str = "main", **extra: str
) -> WorkspaceProvisionRequest:
    wid = workspace_id or new_id()
    return WorkspaceProvisionRequest.model_validate(
        {
            "workspaceId": wid,
            "repositoryId": REPO,
            "projectId": PROJECT,
            "cloneUrl": url,
            "baseRef": base,
            "branch": branch or f"aether/t-{wid[:8]}",
            "mode": "write",
            "executionProfile": PROFILE,
            **extra,
        }
    )


def branches(storage: Storage) -> list[str]:
    out = git(f"--git-dir={storage.mirror(REPO)}", "for-each-ref", "--format=%(refname)", "refs/heads/")
    return sorted(out.splitlines())


async def test_provision_creates_worktree_on_new_branch_at_base(storage: Storage, source_url: str) -> None:
    ws = Workspaces(storage, Git(storage))
    req = request(source_url)
    result = await ws.provision(req)
    path = storage.workspace(str(req.workspace_id))
    base = git(f"--git-dir={storage.mirror(REPO)}", "rev-parse", "refs/remotes/origin/main")
    assert result.base_sha == base
    assert result.branch == req.branch
    assert result.host_path == str(path)
    assert (path / "src" / "index.js").read_text(encoding="utf-8") == "module.exports = 1;\n"
    assert git(f"--git-dir={storage.mirror(REPO)}", "rev-parse", f"refs/heads/{req.branch}") == base
    dotgit = path / ".git"
    assert dotgit.is_file()
    assert not os.stat(dotgit).st_mode & stat.S_IWUSR


async def test_provision_is_idempotent(storage: Storage, source_url: str) -> None:
    ws = Workspaces(storage, Git(storage))
    req = request(source_url)
    first = await ws.provision(req)
    assert await ws.provision(req) == first
    # A crash after the branch was created but before the worktree survived: the replay reattaches the branch.
    await ws.teardown(str(req.workspace_id))
    assert await ws.provision(req) == first
    assert branches(storage) == [f"refs/heads/{req.branch}"]


async def test_two_workspaces_same_repo_are_isolated(
    storage: Storage, source_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    git_runner = Git(storage)
    inits = 0
    real_run = git_runner.run

    async def counting_run(argv: list[str], **kw: object) -> object:
        nonlocal inits
        if "init" in argv:
            inits += 1
        return await real_run(argv, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(git_runner, "run", counting_run)
    ws = Workspaces(storage, git_runner)
    a, b = request(source_url), request(source_url)
    ra, rb = await asyncio.gather(ws.provision(a), ws.provision(b))
    assert ra.branch != rb.branch
    (Path(ra.host_path) / "only-in-a.txt").write_text("a", encoding="utf-8")
    assert not (Path(rb.host_path) / "only-in-a.txt").exists()
    assert inits == 1
    assert branches(storage) == sorted([f"refs/heads/{a.branch}", f"refs/heads/{b.branch}"])


async def test_fetch_keeps_task_branches(storage: Storage, source_url: str) -> None:
    ws = Workspaces(storage, Git(storage))
    a = request(source_url)
    await ws.provision(a)
    await ws.provision(request(source_url))  # the second provision fetches again (with prune)
    assert f"refs/heads/{a.branch}" in branches(storage)


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc",
        "file:///etc/passwd",
        "ssh://git@github.com/acme/x.git",
        "http://example.com/x.git",
        "https://user:secret@github.com/acme/x.git",
    ],
)
async def test_rejects_clone_url_outside_sources(storage: Storage, url: str) -> None:
    with pytest.raises(InvalidInput):
        await Workspaces(storage, Git(storage)).provision(request(url))


async def test_rejects_traversal_out_of_sources(storage: Storage, source_url: str) -> None:
    sneaky = source_url.replace("/sources/hello.git", "/sources/../mirrors/x.git")
    with pytest.raises(InvalidInput):
        await Workspaces(storage, Git(storage)).provision(request(sneaky))


async def test_unknown_base_ref_is_invalid_input(storage: Storage, source_url: str) -> None:
    with pytest.raises(InvalidInput, match="base ref"):
        await Workspaces(storage, Git(storage)).provision(request(source_url, base="no-such-branch"))
    with pytest.raises(InvalidInput):
        await Workspaces(storage, Git(storage)).provision(request(source_url, base="--upload-pack=touch /tmp/x"))


async def test_hooks_are_never_run(storage: Storage, source_url: str) -> None:
    ws = Workspaces(storage, Git(storage))
    await ws.provision(request(source_url))
    marker = storage.root / "hook-ran"
    # reference-transaction fires on every ref update: the fetch and the new task branch both make one.
    hook = storage.mirror(REPO) / "hooks" / "reference-transaction"
    hook.write_text(f"#!/bin/sh\ntouch '{marker.as_posix()}'\n", encoding="utf-8", newline="\n")
    hook.chmod(0o755)
    await ws.provision(request(source_url))
    assert not marker.exists()


async def test_teardown_removes_worktree_keeps_mirror(storage: Storage, source_url: str) -> None:
    ws = Workspaces(storage, Git(storage))
    req = request(source_url)
    result = await ws.provision(req)
    await ws.teardown(str(req.workspace_id))
    assert not Path(result.host_path).exists()  # noqa: ASYNC240
    assert storage.mirror(REPO).is_dir()
    with pytest.raises(NotFound):
        await ws.teardown(str(req.workspace_id))


async def test_rejects_ids_that_are_not_uuids(storage: Storage) -> None:
    with pytest.raises(InvalidInput):
        storage.workspace("../../etc")
    with pytest.raises(NotFound):
        await Workspaces(storage, Git(storage)).teardown(new_id())


async def test_replay_after_failure_between_add_and_checkout_has_the_files(
    storage: Storage, source_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Final review I-2: `worktree add --no-checkout` succeeded, `reset --hard` did not; the replay must check out."""
    git_runner = Git(storage)
    real_run = git_runner.run
    failed = False

    async def failing_reset(argv: list[str], **kw: object) -> object:
        nonlocal failed
        if "reset" in argv and not failed:
            failed = True
            raise RuntimeError("executor died before checkout")
        return await real_run(argv, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(git_runner, "run", failing_reset)
    ws = Workspaces(storage, git_runner)
    req = request(source_url)
    with pytest.raises(RuntimeError):
        await ws.provision(req)
    await ws.provision(req)
    path = storage.workspace(str(req.workspace_id))
    assert (path / "src" / "index.js").read_text(encoding="utf-8") == "module.exports = 1;\n"
    status = git(
        f"--git-dir={storage.mirror(REPO)}/worktrees/{req.workspace_id}", f"--work-tree={path}", "status", "--porcelain"
    )
    assert status == ""
    assert branches(storage) == [f"refs/heads/{req.branch}"]


async def test_teardown_waits_for_an_in_flight_provision(
    storage: Storage, source_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Final review I-4b: a teardown that arrives while the provision is still fetching must not answer 404 and
    leave the worktree the provision then creates behind."""
    git_runner = Git(storage)
    real_fetch = git_runner.mirror_fetch
    fetching = asyncio.Event()
    release = asyncio.Event()

    async def slow_fetch(*args: object, **kw: object) -> Path:
        fetching.set()
        await release.wait()
        return await real_fetch(*args, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(git_runner, "mirror_fetch", slow_fetch)
    ws = Workspaces(storage, git_runner)
    req = request(source_url)
    provision = asyncio.create_task(ws.provision(req))
    await fetching.wait()
    teardown = asyncio.create_task(ws.teardown(str(req.workspace_id)))
    await asyncio.sleep(0.05)
    release.set()
    await provision
    await teardown
    assert not storage.workspace(str(req.workspace_id)).exists()
    assert not (storage.mirror(REPO) / "worktrees" / str(req.workspace_id)).exists()


async def test_provision_persists_profile_and_project_outside_the_worktree(storage: Storage, source_url: str) -> None:
    ws = Workspaces(storage, Git(storage))
    req = request(source_url)
    await ws.provision(req)
    wid = str(req.workspace_id)
    profile = ws.profile(wid)
    assert profile.sandbox_image == "node"
    assert [a.root for a in profile.suites["unit"].argv] == ["npm", "test"]
    assert ws.project_of(wid) == PROJECT
    path = storage.workspace(wid)
    assert not (path / "aether-profile.json").exists()
    assert not (path / "aether-project").exists()


async def test_profile_of_unknown_workspace_is_not_found(storage: Storage) -> None:
    ws = Workspaces(storage, Git(storage))
    with pytest.raises(NotFound):
        ws.profile(new_id())
    with pytest.raises(NotFound):
        ws.project_of(new_id())


async def test_provision_snapshots_task_and_base(storage: Storage, source_url: str) -> None:
    """M3c: the commit trailer's task key and the diff base live in the admin dir, out of the sandbox's reach."""
    ws = Workspaces(storage, Git(storage))
    req = request(source_url, taskKey="HN-1")
    result = await ws.provision(req)
    wid = str(req.workspace_id)
    assert ws.task_key_of(wid) == "HN-1"
    assert ws.base_of(wid) == result.base_sha
    other = request(source_url)
    other_result = await ws.provision(other)
    assert ws.task_key_of(str(other.workspace_id)) is None
    assert ws.base_of(str(other.workspace_id)) == other_result.base_sha
    with pytest.raises(NotFound):
        ws.base_of(new_id())


async def test_provision_refused_above_watermark(storage: Storage, source_url: str) -> None:
    from aether_executor.disk import DiskGuard
    from aether_executor.errors import DiskWatermark

    guard = DiskGuard(storage.root, 85, usage=lambda _root: (100, 90, 10))
    ws = Workspaces(storage, Git(storage), disk=guard)
    with pytest.raises(DiskWatermark):
        await ws.provision(request(source_url))
    assert list(storage.mirrors.iterdir()) == []  # refused before any fetch


async def test_provisioning_a_branch_that_exists_on_origin_bases_the_worktree_on_it(storage: Storage) -> None:
    """IN-77: a task branch pushed before (an earlier workspace of the same task) is continued, not restarted."""
    url = seed_source(storage, "pushed")
    seed = storage.root / "seed" / "pushed"
    git("checkout", "-b", "feature/AE-1-thing", cwd=seed)
    (seed / "more.txt").write_bytes(b"more\n")
    git("add", ".", cwd=seed)
    git("commit", "-m", "earlier attempt", cwd=seed)
    pushed = git("rev-parse", "HEAD", cwd=seed)
    git("push", str(storage.sources / "pushed.git"), "feature/AE-1-thing", cwd=seed)
    ws = Workspaces(storage, Git(storage))
    req = request(url, branch="feature/AE-1-thing")
    result = await ws.provision(req)
    assert git(f"--git-dir={storage.mirror(REPO)}", "rev-parse", "refs/heads/feature/AE-1-thing") == pushed
    assert (storage.workspace(str(req.workspace_id)) / "more.txt").is_file()
    main = git(f"--git-dir={storage.mirror(REPO)}", "rev-parse", "refs/remotes/origin/main")
    assert result.base_sha == main


async def test_the_platform_branch_form_is_accepted(storage: Storage, source_url: str) -> None:
    ws = Workspaces(storage, Git(storage))
    req = request(source_url, branch="bugfix/AE-12-fix-the-thing")
    result = await ws.provision(req)
    assert result.branch == "bugfix/AE-12-fix-the-thing"
