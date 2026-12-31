"""Policy-checked push and authenticated fetch (IN-78; doc 10 §3 and §5; 14 `git.push` rows)."""

from __future__ import annotations

import logging
import shutil
import subprocess
from pathlib import Path

import pytest
from aether_contracts import GitPushRequest, WorkspaceProvisionRequest
from aether_executor.errors import ProblemError
from aether_executor.git import Git
from aether_executor.push import Pusher
from aether_executor.storage import Storage
from aether_executor.workspaces import Workspaces
from executor_fixtures import PROFILE, git, new_id
from git_http_server import GitRemote

REPO = "0193f2c1-7b2a-7cc0-8f00-0000000000c1"
PROJECT = "0193f2c1-7b2a-7cc0-8f00-0000000000d1"
BRANCH = "feature/AE-7-add-export"
GIT = shutil.which("git") or "git"


def seed_remote(remote: GitRemote, name: str = "shop") -> Path:
    work = remote.root.parent / f"seed-{name}"
    work.mkdir()
    git("init", cwd=work)
    (work / "README.md").write_bytes(b"# shop\n")
    git("add", ".", cwd=work)
    git("commit", "-m", "init", cwd=work)
    bare = remote.root / f"{name}.git"
    git("clone", "--bare", str(work), str(bare))
    git(f"--git-dir={bare}", "config", "http.receivepack", "true")
    return bare


async def provisioned(storage: Storage, remote: GitRemote, branch: str = BRANCH) -> tuple[Workspaces, str, Git]:
    seed_remote(remote)
    g = Git(storage)
    ws = Workspaces(storage, g, allow_http_loopback=True)
    wid = new_id()
    req = WorkspaceProvisionRequest.model_validate(
        {
            "workspaceId": wid,
            "repositoryId": REPO,
            "projectId": PROJECT,
            "cloneUrl": f"{remote.url}/shop.git",
            "baseRef": "main",
            "branch": branch,
            "mode": "write",
            "executionProfile": PROFILE,
            "token": remote.token,
        }
    )
    await ws.provision(req)
    return ws, wid, g


def commit(storage: Storage, wid: str, files: dict[str, str], message: str = "work") -> str:
    admin = storage.mirror(REPO) / "worktrees" / wid
    tree = [f"--git-dir={admin}", f"--work-tree={storage.workspace(wid)}"]
    for path, content in files.items():
        target = storage.workspace(wid) / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content.encode("utf-8"))
    git(*tree, "add", ".")
    git(*tree, "commit", "-m", message)
    return git(*tree, "rev-parse", "HEAD")


def push_req(remote: GitRemote, sha: str, **kw: object) -> GitPushRequest:
    body = {
        "branch": BRANCH,
        "expectedLocalSha": sha,
        "token": remote.token,
        "defaultBranch": "main",
        "protectedBranches": [],
    }
    return GitPushRequest.model_validate({**body, **kw})


def remote_sha(remote: GitRemote, branch: str = BRANCH) -> str | None:
    out = subprocess.run(  # noqa: S603
        [GIT, f"--git-dir={remote.root / 'shop.git'}", "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"],
        capture_output=True,
        text=True,
        check=False,
    )
    return out.stdout.strip() or None


async def refused(pusher: Pusher, wid: str, req: GitPushRequest) -> str:
    with pytest.raises(ProblemError) as exc:
        await pusher.push(wid, req)
    assert exc.value.status == 409
    return exc.value.code


async def test_a_push_creates_the_remote_branch_at_the_local_head(storage: Storage, git_remote: GitRemote) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {"src/export.ts": "export {};\n"})
    result = await Pusher(storage, g, ws).push(wid, push_req(git_remote, sha))
    assert (result.remote_sha, result.created) == (sha, True)
    assert remote_sha(git_remote) == sha


async def test_a_second_push_of_the_same_head_answers_created_false(storage: Storage, git_remote: GitRemote) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {"a.txt": "a\n"})
    pusher = Pusher(storage, g, ws)
    await pusher.push(wid, push_req(git_remote, sha))
    again = await pusher.push(wid, push_req(git_remote, sha))
    assert (again.remote_sha, again.created) == (sha, False)


async def test_a_wrong_token_fails_upstream_and_leaks_nowhere(
    storage: Storage, git_remote: GitRemote, caplog: pytest.LogCaptureFixture
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {"a.txt": "a\n"})
    wrong = "ghs_" + "Wr0ngT0ken".ljust(36, "y")
    caplog.set_level(logging.DEBUG)
    with pytest.raises(ProblemError) as exc:
        await Pusher(storage, g, ws).push(wid, push_req(git_remote, sha, token=wrong))
    assert exc.value.status == 502
    for secret in (wrong, git_remote.token):
        assert secret not in exc.value.detail
        assert secret not in caplog.text
        for f in storage.root.rglob("*"):
            if f.is_file() and f.stat().st_size < 5_000_000:
                assert secret.encode() not in f.read_bytes(), f


async def test_pushing_a_branch_other_than_the_workspaces_is_branch_policy(
    storage: Storage, git_remote: GitRemote
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {"a.txt": "a\n"})
    assert (
        await refused(Pusher(storage, g, ws), wid, push_req(git_remote, sha, branch="feature/AE-8-other"))
        == "BRANCH_POLICY"
    )
    assert remote_sha(git_remote, "feature/AE-8-other") is None


@pytest.mark.parametrize(("branch", "protected"), [("main", []), ("feature/AE-7-add-export", ["feature/*"])])
async def test_the_default_branch_or_a_protected_branch_is_branch_policy(
    storage: Storage, git_remote: GitRemote, branch: str, protected: list[str]
) -> None:
    ws, wid, g = await provisioned(storage, git_remote, branch=branch if branch != "main" else BRANCH)
    sha = commit(storage, wid, {"a.txt": "a\n"})
    req = push_req(
        git_remote,
        sha,
        branch=BRANCH,
        protectedBranches=protected,
        defaultBranch=branch if branch == "main" else "main",
    )
    if branch == "main":
        # The workspace branch itself named as the default branch.
        req = push_req(git_remote, sha, defaultBranch=BRANCH)
    assert await refused(Pusher(storage, g, ws), wid, req) == "BRANCH_POLICY"
    assert remote_sha(git_remote) is None


async def test_an_expected_sha_that_is_not_head_is_head_moved(storage: Storage, git_remote: GitRemote) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    commit(storage, wid, {"a.txt": "a\n"})
    assert await refused(Pusher(storage, g, ws), wid, push_req(git_remote, "0" * 40)) == "HEAD_MOVED"


async def test_a_commit_touching_github_workflows_is_refused_before_the_remote(
    storage: Storage, git_remote: GitRemote
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {".github/workflows/ci.yml": "on: push\n"})
    before = len(git_remote.authorizations)
    assert await refused(Pusher(storage, g, ws), wid, push_req(git_remote, sha)) == "WORKFLOWS_CHANGED"
    assert remote_sha(git_remote) is None
    assert len(git_remote.authorizations) == before


def blob(storage: Storage, sha: str, path: str) -> str:
    return git(f"--git-dir={storage.mirror(REPO)}", "rev-parse", f"{sha}:{path}")


async def test_an_approved_workflow_change_is_pushed(storage: Storage, git_remote: GitRemote) -> None:
    """IN-163: the PO approved exactly these workflow blobs, so the push goes through."""
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {".github/workflows/ci.yml": "on: push\n", "a.txt": "a\n"})
    approved = [{"path": ".github/workflows/ci.yml", "blobSha": blob(storage, sha, ".github/workflows/ci.yml")}]
    result = await Pusher(storage, g, ws).push(wid, push_req(git_remote, sha, approvedWorkflowFiles=approved))
    assert result.remote_sha == sha
    assert remote_sha(git_remote) == sha


async def test_a_later_commit_that_keeps_the_approved_workflow_is_pushed(
    storage: Storage, git_remote: GitRemote
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    first = commit(storage, wid, {".github/workflows/ci.yml": "on: push\n"})
    approved = [{"path": ".github/workflows/ci.yml", "blobSha": blob(storage, first, ".github/workflows/ci.yml")}]
    sha = commit(storage, wid, {"b.txt": "b\n"}, message="review fix")
    result = await Pusher(storage, g, ws).push(wid, push_req(git_remote, sha, approvedWorkflowFiles=approved))
    assert result.remote_sha == sha


@pytest.mark.parametrize(
    "change",
    [
        {".github/workflows/ci.yml": "on: [push, pull_request]\n"},  # a byte changed after the approval
        {".github/workflows/release.yml": "on: push\n"},  # a workflow the PO never saw
    ],
)
async def test_a_workflow_change_beyond_the_approval_is_refused(
    storage: Storage, git_remote: GitRemote, change: dict[str, str]
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    first = commit(storage, wid, {".github/workflows/ci.yml": "on: push\n"})
    approved = [{"path": ".github/workflows/ci.yml", "blobSha": blob(storage, first, ".github/workflows/ci.yml")}]
    sha = commit(storage, wid, change, message="more")
    req = push_req(git_remote, sha, approvedWorkflowFiles=approved)
    assert await refused(Pusher(storage, g, ws), wid, req) == "WORKFLOWS_CHANGED"
    assert remote_sha(git_remote) is None


async def test_workflow_changes_lists_each_file_with_its_content_and_the_diff(
    storage: Storage, git_remote: GitRemote
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {".github/workflows/ci.yml": "on: push\njobs: {}\n", "a.txt": "a\n"})
    out = await Pusher(storage, g, ws).workflow_changes(wid, sha)
    assert out.head_sha == sha
    assert [(f.path, f.change, f.blob_sha, f.content, f.truncated) for f in out.files] == [
        (
            ".github/workflows/ci.yml",
            "added",
            blob(storage, sha, ".github/workflows/ci.yml"),
            "on: push\njobs: {}\n",
            False,
        )
    ]
    assert "+jobs: {}" in out.diff
    assert "a.txt" not in out.diff
    assert out.diff_truncated is False


async def test_workflow_changes_refuses_a_head_that_is_not_the_branch_head(
    storage: Storage, git_remote: GitRemote
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    commit(storage, wid, {".github/workflows/ci.yml": "on: push\n"})
    with pytest.raises(ProblemError) as err:
        await Pusher(storage, g, ws).workflow_changes(wid, "0" * 40)
    assert err.value.code == "HEAD_MOVED"


async def test_a_remote_branch_with_a_commit_we_do_not_have_is_conflict(
    storage: Storage, git_remote: GitRemote
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {"a.txt": "a\n"})
    # Someone else pushed to the task branch on the remote.
    other = git_remote.root.parent / "other"
    git("clone", str(git_remote.root / "shop.git"), str(other))
    git("checkout", "-b", BRANCH, cwd=other)
    (other / "b.txt").write_bytes(b"b\n")
    git("add", ".", cwd=other)
    git("commit", "-m", "external", cwd=other)
    external = git("rev-parse", "HEAD", cwd=other)
    git("push", "origin", BRANCH, cwd=other)
    assert await refused(Pusher(storage, g, ws), wid, push_req(git_remote, sha)) == "CONFLICT"
    assert remote_sha(git_remote) == external


async def test_the_git_argv_never_contains_the_token(
    storage: Storage, git_remote: GitRemote, monkeypatch: pytest.MonkeyPatch
) -> None:
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {"a.txt": "a\n"})
    seen: list[list[str]] = []
    real = subprocess.run

    def spy(cmd: list[str], *a: object, **kw: object) -> object:
        seen.append([str(c) for c in cmd])
        return real(cmd, *a, **kw)  # type: ignore[call-overload]

    monkeypatch.setattr(subprocess, "run", spy)
    await Pusher(storage, g, ws).push(wid, push_req(git_remote, sha))
    assert seen
    assert all(git_remote.token not in " ".join(c) for c in seen)


async def test_provisioning_with_a_token_fetches_and_stores_no_credentials(
    storage: Storage, git_remote: GitRemote
) -> None:
    await provisioned(storage, git_remote)
    assert any(a and a.startswith("Basic ") for a in git_remote.authorizations)
    config = (storage.mirror(REPO) / "config").read_text(encoding="utf-8")
    assert git_remote.token not in config
    assert "x-access-token" not in config


async def test_renaming_a_workflow_out_of_github_workflows_is_refused(storage: Storage, git_remote: GitRemote) -> None:
    """Final review I-3: with rename detection, the old path would not be listed."""
    ws, wid, g = await provisioned(storage, git_remote)
    commit(storage, wid, {".github/workflows/ci.yml": "on: push\n"})
    admin = storage.mirror(REPO) / "worktrees" / wid
    tree = [f"--git-dir={admin}", f"--work-tree={storage.workspace(wid)}"]
    # Make the base include the workflow, so the task's only change is the rename.
    base = git(*tree, "rev-parse", "HEAD")
    (admin / "aether-ready").write_text(base, encoding="utf-8")  # the recorded fork point (READY_MARKER)
    git(*tree, "mv", ".github/workflows/ci.yml", "ci.yml")
    git(*tree, "commit", "-m", "move")
    sha = git(*tree, "rev-parse", "HEAD")
    assert await refused(Pusher(storage, g, ws), wid, push_req(git_remote, sha)) == "WORKFLOWS_CHANGED"


@pytest.mark.parametrize(
    ("message", "code"),
    [
        (
            "refusing to allow a GitHub App to create or update workflow `.github/workflows/x.yml`",
            "WORKFLOWS_CHANGED",
        ),
        ("push declined due to repository rule violations", "REMOTE_REJECTED"),
    ],
)
async def test_a_remote_rejection_is_a_409_with_a_code_not_an_upstream_error(
    storage: Storage, git_remote: GitRemote, message: str, code: str
) -> None:
    """Final review I-3: GitHub's own refusal blocks the task instead of being retried forever."""
    ws, wid, g = await provisioned(storage, git_remote)
    sha = commit(storage, wid, {"a.txt": "a\n"})
    hook = git_remote.root / "shop.git" / "hooks" / "pre-receive"
    hook.write_text(f"#!/bin/sh\necho '{message}' >&2\nexit 1\n", encoding="utf-8", newline="\n")
    hook.chmod(0o755)
    with pytest.raises(ProblemError) as exc:
        await Pusher(storage, g, ws).push(wid, push_req(git_remote, sha))
    assert (exc.value.status, exc.value.code) == (409, code)
    assert git_remote.token not in exc.value.detail
