"""IN-144: bring a task branch up to date with the default branch.

A task whose branch was cut before the work it needs merged (a root package.json, say) cannot pass its suites, and
nothing in the workspace can fetch: the sandbox has no git and no network to the remote. The control plane asks for
this when the PO resumes a task. The executor fetches the default branch with the installation token, merges it
into the task branch with a merge commit (never a rebase: the branch may already be pushed), and records the new
fork point, so the diff the push policy and the reviews see is still the task's own work. A conflict changes
nothing: the merge is aborted and the conflicting paths are returned.
"""

from __future__ import annotations

import logging
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field

from .errors import Conflict, NotFound
from .git import Git
from .storage import Storage, checked_id
from .workspaces import READY_MARKER, Workspaces

log = logging.getLogger("aether_executor.update_base")
MAX_CONFLICTS = 50


class UpdateBaseRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    default_branch: Annotated[
        str, Field(alias="defaultBranch", min_length=1, max_length=255, pattern=r"^[A-Za-z0-9._/-]+$")
    ]
    token: Annotated[str | None, Field(min_length=20, max_length=512)] = None
    # IN-149: on a conflict, leave the merge in progress (conflict markers in the worktree) for the developer.
    keep_conflicts: bool = Field(default=False, alias="keepConflicts")


class UpdateBaseResult(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    updated: bool
    conflict: bool
    conflicts: list[str] = Field(default_factory=list)
    in_progress: bool = Field(default=False, alias="inProgress")
    base_sha: str = Field(alias="baseSha")
    head_sha: str = Field(alias="headSha")


class BaseUpdater:
    def __init__(self, storage: Storage, git: Git, workspaces: Workspaces, *, commit_email: str) -> None:
        self.storage = storage
        self.git = git
        self.workspaces = workspaces
        self.commit_email = commit_email

    async def update(self, workspace_id: str, req: UpdateBaseRequest) -> UpdateBaseResult:
        wid = checked_id(workspace_id, "workspaceId")
        base = self.workspaces.base_of(wid)  # NotFound unless provisioned and ready
        admin = self.git.admin_dir(wid)
        if admin is None or Workspaces.branch_of(admin) is None:
            raise NotFound(f"workspace {wid} is not ready")
        if ".." in req.default_branch:
            raise NotFound(f"no branch {req.default_branch}")
        mirror = admin.parent.parent
        rid = mirror.name.removesuffix(".git")
        gd = f"--git-dir={mirror}"
        tree = self.git.worktree(rid, wid)
        async with self.git.lock(rid):
            url = (await self.git.run([gd, "config", "--get", "remote.origin.url"])).stdout.strip()
            await self.git.run(
                [
                    gd,
                    "fetch",
                    "--quiet",
                    "--no-recurse-submodules",
                    "origin",
                    f"+refs/heads/{req.default_branch}:refs/remotes/origin/{req.default_branch}",
                ],
                allow_file=not url.startswith(("http://", "https://")),
                timeout_s=600,
                token=req.token,
            )
            target = (
                await self.git.run(
                    [gd, "rev-parse", "--verify", f"refs/remotes/origin/{req.default_branch}^{{commit}}"]
                )
            ).stdout.strip()
            head = (await self.git.run([*tree, "rev-parse", "HEAD"])).stdout.strip()
            ancestor = await self.git.run([gd, "merge-base", "--is-ancestor", target, head], check=False)
            if ancestor.returncode == 0:
                return UpdateBaseResult(updated=False, conflict=False, base_sha=base, head_sha=head)
            if (await self.git.run([*tree, "status", "--porcelain", "--untracked-files=all"])).stdout.strip():
                raise Conflict(
                    "the workspace has uncommitted changes; commit them before updating from the default branch"
                )
            identity = ["-c", "user.name=Aether platform", "-c", f"user.email={self.commit_email}"]
            message = f"Merge {req.default_branch} into the task branch\n\nAether-Actor: platform"
            merged = await self.git.run(
                [*identity, *tree, "merge", "--no-ff", "--no-edit", "--no-verify", "-m", message, target], check=False
            )
            if merged.returncode != 0:
                listed = await self.git.run([*tree, "diff", "--name-only", "--diff-filter=U"], check=False)
                conflicts = [p for p in listed.stdout.splitlines() if p][:MAX_CONFLICTS]
                if req.keep_conflicts:
                    # The commit that resolves it is the merge commit, with the target as a parent: it is the base.
                    (admin / READY_MARKER).write_text(target + "\n", encoding="utf-8")
                    log.info("merge of %s into %s left for the developer: %d path(s)", target, wid, len(conflicts))
                    return UpdateBaseResult(
                        updated=False,
                        conflict=True,
                        in_progress=True,
                        conflicts=conflicts,
                        base_sha=target,
                        head_sha=head,
                    )
                await self.git.run([*tree, "merge", "--abort"], check=False)
                await self.git.run([*tree, "reset", "--quiet", "--hard", head], check=False)
                log.info("update of %s from %s conflicts on %d path(s)", wid, req.default_branch, len(conflicts))
                return UpdateBaseResult(updated=False, conflict=True, conflicts=conflicts, base_sha=base, head_sha=head)
            new_head = (await self.git.run([*tree, "rev-parse", "HEAD"])).stdout.strip()
            (admin / READY_MARKER).write_text(target + "\n", encoding="utf-8")
        log.info("merged %s (%s) into workspace %s", req.default_branch, target, wid)
        return UpdateBaseResult(updated=True, conflict=False, base_sha=target, head_sha=new_head)
