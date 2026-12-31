"""Policy-checked push of a workspace's task branch (IN-78; doc 10 §3 and §5).

The control plane asks; the executor decides whether the push is allowed, from its own state: the branch is the
workspace's own (read from the mirror's admin dir, not the request), never the default or a protected branch, its
head is the commit the control plane saw, no commit since the fork point touches .github/workflows, and the remote
branch, if it exists, is an ancestor of the head (never a force push). The installation token reaches only the
environment of the git processes that talk to the remote.
"""

from __future__ import annotations

import fnmatch
import logging

from aether_contracts import GitPushRequest, GitPushResult, WorkflowChangesResult

from .errors import NotFound, PushRefused, Upstream
from .git import Git
from .storage import Storage, checked_id
from .workspaces import Workspaces

log = logging.getLogger("aether_executor.push")
WORKFLOWS = ".github/workflows/"
MAX_FILE = 64 * 1024
MAX_DIFF = 256 * 1024
MAX_FILES = 50


class Pusher:
    def __init__(self, storage: Storage, git: Git, workspaces: Workspaces) -> None:
        self.storage = storage
        self.git = git
        self.workspaces = workspaces

    async def push(self, workspace_id: str, req: GitPushRequest) -> GitPushResult:
        wid = checked_id(workspace_id, "workspaceId")
        base = self.workspaces.base_of(wid)  # NotFound unless provisioned and ready
        admin = self.git.admin_dir(wid)
        if admin is None:
            raise NotFound(f"workspace {wid} is not ready")
        mirror = admin.parent.parent
        rid = mirror.name.removesuffix(".git")
        branch = Workspaces.branch_of(admin)
        if branch is None or req.branch != branch:
            raise PushRefused("BRANCH_POLICY", "the branch is not this workspace's task branch")
        if branch == req.default_branch or any(fnmatch.fnmatchcase(branch, p.root) for p in req.protected_branches):
            raise PushRefused("BRANCH_POLICY", f"{branch} is the default or a protected branch")
        gd = f"--git-dir={mirror}"
        ref = f"refs/heads/{branch}"
        async with self.git.lock(rid):
            head = (await self.git.run([gd, "rev-parse", "--verify", f"{ref}^{{commit}}"])).stdout.strip()
            if head != req.expected_local_sha:
                raise PushRefused("HEAD_MOVED", f"the branch head is {head}, not {req.expected_local_sha}")
            changed = await self._workflow_blobs(gd, base, head)
            if changed:
                approved = {f.path: f.blob_sha for f in req.approved_workflow_files or []}
                if changed != approved:
                    # IN-163: only the exact blobs the Product Owner approved go out.
                    raise PushRefused(
                        "WORKFLOWS_CHANGED",
                        "a commit changes .github/workflows; the change needs the Product Owner's approval",
                    )
            listed = await self.git.run([gd, "ls-remote", "--heads", "origin", ref], token=req.token, timeout_s=120)
            remote = next((line.split()[0] for line in listed.stdout.splitlines() if line.endswith(f"\t{ref}")), None)
            if remote == head:
                await self._track(gd, branch, head)
                return GitPushResult.model_validate({"remoteSha": head, "created": False})
            if remote is not None and not await self._ancestor(gd, branch, remote, head, req.token):
                raise PushRefused("CONFLICT", "the remote branch has commits this workspace does not have")
            pushed = await self.git.run(
                [gd, "push", "--no-verify", "--porcelain", "origin", f"{head}:{ref}"],
                token=req.token,
                timeout_s=600,
                check=False,
            )
            if pushed.returncode != 0:
                if "[rejected]" in pushed.stdout or "non-fast-forward" in pushed.stderr:
                    raise PushRefused("CONFLICT", "the remote branch moved during the push")
                if "[remote rejected]" in pushed.stdout or "remote rejected" in pushed.stderr:
                    # GitHub's own refusal (a workflow change without the workflows permission, a push ruleset):
                    # final, so the task is blocked with GitHub's reason instead of the push being retried.
                    reason = _remote_reason(pushed.stdout + "\n" + pushed.stderr)
                    code = "WORKFLOWS_CHANGED" if "workflow" in reason.lower() else "REMOTE_REJECTED"
                    raise PushRefused(code, f"GitHub refused the push: {reason}"[:500])
                raise Upstream(f"git push failed ({pushed.returncode}): {pushed.stderr.strip()[-500:]}")
            await self._track(gd, branch, head)
            log.info("pushed workspace %s branch %s at %s", wid, branch, head)
            return GitPushResult.model_validate({"remoteSha": head, "created": True})

    async def workflow_changes(self, workspace_id: str, head_sha: str) -> WorkflowChangesResult:
        """IN-163: the workflow files the task changed, with their content at the head, for the PO's approval."""
        wid = checked_id(workspace_id, "workspaceId")
        base = self.workspaces.base_of(wid)
        admin = self.git.admin_dir(wid)
        if admin is None:
            raise NotFound(f"workspace {wid} is not ready")
        mirror = admin.parent.parent
        branch = Workspaces.branch_of(admin)
        gd = f"--git-dir={mirror}"
        async with self.git.lock(mirror.name.removesuffix(".git")):
            head = (await self.git.run([gd, "rev-parse", "--verify", f"refs/heads/{branch}^{{commit}}"])).stdout.strip()
            if head != head_sha:
                raise PushRefused("HEAD_MOVED", f"the branch head is {head}, not {head_sha}")
            blobs = await self._workflow_blobs(gd, base, head)
            files = []
            for path in sorted(blobs)[:MAX_FILES]:
                sha = blobs[path]
                existed = (await self.git.run([gd, "cat-file", "-e", f"{base}:{path}"], check=False)).returncode == 0
                content: str | None = None
                truncated = False
                if sha is not None:
                    data, truncated = await self.git.capped(
                        [gd, "cat-file", "blob", sha], cwd=mirror, max_bytes=MAX_FILE
                    )
                    content = data[:MAX_FILE].decode("utf-8", errors="replace")
                change = "deleted" if sha is None else "modified" if existed else "added"
                files.append(
                    {"path": path, "change": change, "blobSha": sha, "content": content, "truncated": truncated}
                )
            diff = (await self.git.run([gd, "diff", "--no-renames", base, head, "--", WORKFLOWS])).stdout
        return WorkflowChangesResult.model_validate(
            {
                "baseSha": base,
                "headSha": head,
                "files": files,
                "diff": diff[:MAX_DIFF],
                "diffTruncated": len(diff) > MAX_DIFF,
            }
        )

    async def _workflow_blobs(self, gd: str, base: str, head: str) -> dict[str, str | None]:
        """Each .github/workflows path changed since the fork point, with its blob at the head (None: deleted)."""
        diff = [gd, "diff", "--name-only", "--no-renames", "-z", base, head]  # a rename lists both paths
        changed = [p for p in (await self.git.run(diff)).stdout.split("\0") if p.startswith(WORKFLOWS)]
        out: dict[str, str | None] = {}
        for path in changed:
            got = await self.git.run([gd, "rev-parse", "--verify", "--quiet", f"{head}:{path}"], check=False)
            out[path] = got.stdout.strip() if got.returncode == 0 else None
        return out

    async def _ancestor(self, gd: str, branch: str, remote: str, head: str, token: str) -> bool:
        """Whether the remote head is already in the local branch (fetched first when we lack the commit)."""
        have = await self.git.run([gd, "cat-file", "-e", f"{remote}^{{commit}}"], check=False)
        if have.returncode != 0:
            refspec = f"+refs/heads/{branch}:refs/remotes/origin/{branch}"
            await self.git.run([gd, "fetch", "--quiet", "--no-recurse-submodules", "origin", refspec], token=token)
        out = await self.git.run([gd, "merge-base", "--is-ancestor", remote, head], check=False)
        return out.returncode == 0

    async def _track(self, gd: str, branch: str, sha: str) -> None:
        """The mirror's view of the remote branch, so a later workspace of the task continues from it (IN-77)."""
        await self.git.run([gd, "update-ref", f"refs/remotes/origin/{branch}", sha])


def _remote_reason(output: str) -> str:
    """The remote's own message lines (`remote: …`), else the rejection line."""
    lines = [ln.removeprefix("remote:").strip() for ln in output.splitlines() if ln.startswith("remote:")]
    lines = [ln for ln in lines if ln]
    if lines:
        return " ".join(lines)
    return next((ln.strip() for ln in output.splitlines() if "rejected" in ln), "remote rejected")
