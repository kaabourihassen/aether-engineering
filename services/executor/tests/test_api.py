"""The executor HTTP API: admin routes (service token) and file tools (capability token), problem+json errors."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import os
import time
from collections.abc import AsyncIterator, Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
from aether_executor.artifacts import ArtifactStore
from aether_executor.main import Settings, create_app
from aether_executor.storage import Storage
from executor_fixtures import JWKS, PROFILE, SERVICE_TOKEN, capability, new_id, seed_source
from fastapi.testclient import TestClient

REPO = "0193f2c1-7b2a-7cc0-8f00-0000000000a3"


EVIDENCE: list[dict[str, Any]] = []  # test runs POSTed to the control plane
EVIDENCE_STATUS = [201]


def control_plane(request: httpx.Request) -> httpx.Response:
    if request.url.path == "/internal/v1/evidence/test-runs":
        EVIDENCE.append({"auth": request.headers.get("authorization"), "body": json.loads(request.content)})
        return httpx.Response(EVIDENCE_STATUS[0], json={"id": "x"})
    if request.url.path == "/internal/v1/.well-known/jwks.json":
        return httpx.Response(200, json=JWKS)
    if request.url.path == "/internal/v1/revocations":
        return httpx.Response(200, json={"items": [], "cursor": "c0"})
    return httpx.Response(404)


@pytest.fixture
def client(tmp_path: Path) -> Iterator[tuple[TestClient, Storage]]:
    settings = Settings(DATA_ROOT=tmp_path / "aether", WORKER_ID="executor-test")
    http = httpx.AsyncClient(base_url="http://cp", transport=httpx.MockTransport(control_plane))
    app = create_app(settings, start_heartbeats=False, http=http, service_token=SERVICE_TOKEN)
    with TestClient(app) as c:
        yield c, Storage(settings.data_root)


ADMIN = {"Authorization": f"Bearer {SERVICE_TOKEN}"}


def provision_body(url: str, wid: str) -> dict[str, str]:
    return {
        "workspaceId": wid,
        "repositoryId": REPO,
        "projectId": REPO,
        "cloneUrl": url,
        "baseRef": "main",
        "branch": f"aether/api-{wid[:8]}",
        "mode": "write",
        "executionProfile": PROFILE,
    }


def test_admin_routes_need_the_service_token(client: tuple[TestClient, Storage]) -> None:
    c, _ = client
    wid = new_id()
    for headers in (
        {},
        {"Authorization": "Bearer wrong"},
        {"Authorization": f"Bearer {capability(new_id(), wsp=wid)}"},
    ):
        resp = c.post("/v1/admin/workspaces", json=provision_body("file:///x", wid), headers=headers)
        assert resp.status_code == 401
        assert resp.headers["content-type"].startswith("application/problem+json")
        assert resp.json()["code"] == "UNAUTHENTICATED"
    assert c.delete(f"/v1/admin/workspaces/{wid}").status_code == 401
    assert c.get("/v1/admin/workspaces").status_code == 401


def test_delete_route_needs_the_service_token(client: tuple[TestClient, Storage]) -> None:
    """M7b (U-16): the retention job deletes expired artifact bytes; 204 deleted, 404 absent, 409 touched recently."""
    c, storage = client
    sha = ArtifactStore(storage).put(b"retained bytes")
    assert c.delete(f"/v1/admin/artifacts/{sha}").status_code == 401
    assert c.delete(f"/v1/admin/artifacts/{sha}", headers={"Authorization": "Bearer wrong"}).status_code == 401
    recent = c.delete(f"/v1/admin/artifacts/{sha}", headers=ADMIN)
    assert recent.status_code == 409
    assert recent.json()["code"] == "ARTIFACT_RECENT"
    old = time.time() - 2 * 86_400
    path = ArtifactStore(storage).path(sha)
    assert path is not None
    os.utime(path, (old, old))
    assert c.delete(f"/v1/admin/artifacts/{sha}", headers=ADMIN).status_code == 204
    assert c.delete(f"/v1/admin/artifacts/{sha}", headers=ADMIN).status_code == 404


def test_file_routes_need_a_capability_token(client: tuple[TestClient, Storage]) -> None:
    c, _ = client
    wid = new_id()
    assert c.post(f"/v1/workspaces/{wid}/files:read", json={"path": "README.md"}).status_code == 401
    resp = c.post(f"/v1/workspaces/{wid}/files:read", json={"path": "README.md"}, headers=ADMIN)
    assert resp.status_code == 401  # the service token is not a capability


def test_provision_write_read_list_search_patch_teardown(client: tuple[TestClient, Storage]) -> None:
    c, storage = client
    url = seed_source(storage)
    wid = new_id()
    created = c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN)
    assert created.status_code == 200, created.text
    assert created.json()["workspaceId"] == wid
    assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).json() == created.json()
    listed = c.get("/v1/admin/workspaces", headers=ADMIN).json()
    assert {"workspaceId": wid, "branch": f"aether/api-{wid[:8]}", "headSha": created.json()["baseSha"]} in listed[
        "items"
    ]

    auth = {"Authorization": f"Bearer {capability(new_id(), wsp=wid)}"}
    w = c.post(f"/v1/workspaces/{wid}/files:write", json={"path": "src/a.ts", "content": "export {};\n"}, headers=auth)
    assert w.status_code == 200, w.text
    r = c.post(f"/v1/workspaces/{wid}/files:read", json={"path": "src/a.ts"}, headers=auth)
    assert r.json() == {"content": "export {};\n", "sha256": w.json()["sha256"], "totalLines": 1}
    entries = c.post(f"/v1/workspaces/{wid}/files:list", json={"recursive": True}, headers=auth).json()["entries"]
    assert {"path": "src/a.ts", "type": "file", "size": 11} in entries
    found = c.post(
        f"/v1/workspaces/{wid}/files:search", json={"pattern": "export", "maxResults": 5}, headers=auth
    ).json()
    assert found["matches"][0]["path"] == "src/a.ts"
    diff = (
        "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n"
        "@@ -1 +1 @@\n-export {};\n+export const x = 1;\n"
    )
    p = c.post(f"/v1/workspaces/{wid}/files:patch", json={"unifiedDiff": diff}, headers=auth)
    assert p.json() == {"filesChanged": ["src/a.ts"]}

    assert c.delete(f"/v1/admin/workspaces/{wid}", headers=ADMIN).status_code == 204
    assert c.delete(f"/v1/admin/workspaces/{wid}", headers=ADMIN).status_code == 404


def test_tool_grants_and_workspace_binding(client: tuple[TestClient, Storage]) -> None:
    c, storage = client
    url = seed_source(storage)
    wid = new_id()
    assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
    read_only = {"Authorization": f"Bearer {capability(new_id(), wsp=wid, tools=['ws.read'])}"}
    assert c.post(f"/v1/workspaces/{wid}/files:read", json={"path": "README.md"}, headers=read_only).status_code == 200
    denied = c.post(f"/v1/workspaces/{wid}/files:write", json={"path": "x", "content": "x"}, headers=read_only)
    assert (denied.status_code, denied.json()["code"]) == (403, "FORBIDDEN")
    other = {"Authorization": f"Bearer {capability(new_id(), wsp=new_id())}"}
    assert c.post(f"/v1/workspaces/{wid}/files:read", json={"path": "README.md"}, headers=other).status_code == 403
    escape = c.post(f"/v1/workspaces/{wid}/files:read", json={"path": "../x"}, headers=read_only)
    assert (escape.status_code, escape.json()["code"]) == (403, "POLICY_DENIED")


def test_unknown_fields_and_bad_bodies_are_invalid_input(client: tuple[TestClient, Storage]) -> None:
    c, _ = client
    wid = new_id()
    auth = {"Authorization": f"Bearer {capability(new_id(), wsp=wid)}"}
    for body in ({"path": "README.md", "workspaceId": wid}, {}, {"path": 3}):
        resp = c.post(f"/v1/workspaces/{wid}/files:read", json=body, headers=auth)
        assert (resp.status_code, resp.json()["code"]) == (400, "INVALID_INPUT"), body
    bad = c.post("/v1/admin/workspaces", json={**provision_body("file:///x", wid), "branch": "main"}, headers=ADMIN)
    assert (bad.status_code, bad.json()["code"]) == (400, "INVALID_INPUT")
    not_uuid = c.post("/v1/workspaces/not-a-uuid/files:read", json={"path": "README.md"}, headers=auth)
    assert not_uuid.status_code in (400, 403)


# --- M3b: ws.exec, the sandbox paused around host-side writes, revocation and teardown hooks ---


class FakeSandbox:
    """Stands in for SandboxManager: records calls; `paused` notes what ran while paused."""

    def __init__(self, storage: Storage | None = None) -> None:
        self.storage = storage
        self.runs: list[dict[str, object]] = []
        self.paused_during: list[str] = []
        self.is_paused = False
        self.removed_runs: list[str] = []
        self.removed_workspaces: list[str] = []
        self.events: list[str] = []
        self.on_run: Callable[[str], object] | None = None
        self.exit_for: dict[str, int] = {}  # phase → exit code (default 0)
        self.exit_for_argv: dict[tuple[str, ...], int] = {}  # argv → exit code, before exit_for

    def _artifacts(self) -> dict[str, str]:
        if self.storage is None:
            return {"stdout": "a" * 64, "stderr": "b" * 64}
        from aether_executor.artifacts import ArtifactStore

        store = ArtifactStore(self.storage)
        return {"stdout": store.put(b"1 passing\n"), "stderr": store.put(b"")}

    def image_for(self, profile: object) -> str:
        return "aether/sandbox-node:0.1.0"

    async def reset_workspace(self, workspace_id: str) -> None:
        self.events.append(f"reset:{workspace_id}")
        self.runs.append({"wid": workspace_id, "reset": True})

    async def run(self, workspace_id: str, run_id: str, decision: object, **kw: object) -> object:
        from aether_contracts import ExecResult

        self.runs.append({"wid": workspace_id, "run": run_id, "decision": decision, **kw})
        argv = tuple(getattr(decision, "argv", ()))
        if self.on_run is not None:
            maybe = self.on_run(workspace_id)
            if inspect.isawaitable(maybe):
                await maybe
        return ExecResult.model_validate(
            {
                "exitCode": self.exit_for_argv.get(argv, self.exit_for.get(str(kw.get("phase")), 0)),
                "stdout": "1 passing\n",
                "stderr": "",
                "truncated": False,
                "timedOut": False,
                "durationMs": 12,
                "commandRunId": new_id(),
                "artifacts": self._artifacts(),
            }
        )

    @contextlib.asynccontextmanager
    async def paused(self, workspace_id: str) -> AsyncIterator[None]:
        self.is_paused = True
        self.events.append("pause")
        try:
            yield
        finally:
            self.is_paused = False
            self.events.append("unpause")

    async def remove_run(self, run_id: str) -> None:
        self.removed_runs.append(run_id)

    async def remove_workspace(self, workspace_id: str) -> None:
        self.removed_workspaces.append(workspace_id)
        self.events.append("remove_workspace")

    async def reap_idle(self) -> None:
        pass

    async def running_count(self) -> int:
        return 3


@pytest.fixture
def sandboxed(tmp_path: Path) -> Iterator[tuple[TestClient, Storage, FakeSandbox, str]]:
    settings = Settings(DATA_ROOT=tmp_path / "aether", WORKER_ID="executor-test")
    http = httpx.AsyncClient(base_url="http://cp", transport=httpx.MockTransport(control_plane))
    fake = FakeSandbox(Storage(settings.data_root))
    app = create_app(
        settings,
        start_heartbeats=False,
        http=http,
        service_token=SERVICE_TOKEN,
        sandbox=fake,  # type: ignore[arg-type]
        evidence_key=EVIDENCE_KEY,
    )
    EVIDENCE.clear()
    EVIDENCE_STATUS[0] = 201
    with TestClient(app) as c:
        storage = Storage(settings.data_root)
        url = seed_source(
            storage,
            files={
                "README.md": "hi\n",
                "src/index.js": "module.exports = 1;\n",
                "package.json": '{"scripts": {"lint": "eslint ."}}\n',
                "package-lock.json": "{}\n",
            },
        )
        wid = new_id()
        assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
        yield c, storage, fake, wid


def exec_auth(wid: str, run_id: str | None = None, tools: list[str] | None = None) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {capability(run_id or new_id(), wsp=wid, tools=tools or ['ws.exec', 'ws.write'])}"
    }


def test_exec_returns_result(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, fake, wid = sandboxed
    run_id = new_id()
    resp = c.post(
        f"/v1/workspaces/{wid}/exec",
        json={"argv": ["npm", "test"], "phase": "test", "cwd": "src"},
        headers=exec_auth(wid, run_id),
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["stdout"] == "1 passing\n"
    [call] = fake.runs
    assert (call["wid"], call["run"], call["phase"], call["cwd"], call["project_id"]) == (
        wid,
        run_id,
        "test",
        "src",
        REPO,
    )
    assert call["decision"].argv == ["npm", "test"] and call["decision"].timeout_s == 120  # the unit suite's timeout
    lint = c.post(
        f"/v1/workspaces/{wid}/exec", json={"argv": ["npm", "run", "lint"], "phase": "test"}, headers=exec_auth(wid)
    )
    assert lint.status_code == 200, lint.text


def test_provision_answers_202_while_running_then_200(tmp_path: Path) -> None:
    settings = Settings(DATA_ROOT=tmp_path / "aether", WORKER_ID="executor-test", PROVISION_WAIT_SECONDS=0)
    http = httpx.AsyncClient(base_url="http://cp", transport=httpx.MockTransport(control_plane))
    with TestClient(create_app(settings, start_heartbeats=False, http=http, service_token=SERVICE_TOKEN)) as c:
        url = seed_source(Storage(settings.data_root))
        wid = new_id()
        first = c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN)
        assert first.status_code == 202, first.text
        assert first.json() == {"workspaceId": wid, "status": "PROVISIONING"}
        deadline = time.monotonic() + 30
        while (resp := c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN)).status_code == 202:
            assert time.monotonic() < deadline
            time.sleep(0.05)
        assert resp.status_code == 200, resp.text
        assert resp.json()["workspaceId"] == wid and len(resp.json()["baseSha"]) == 40


def test_exec_returns_429_with_retry_after_when_busy(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    from aether_executor.errors import SandboxBusy

    c, _, fake, wid = sandboxed

    def busy(_: str) -> None:
        raise SandboxBusy("sandbox capacity reached (per-project limit); retry later")

    fake.on_run = busy
    resp = c.post(f"/v1/workspaces/{wid}/exec", json={"argv": ["npm", "test"], "phase": "test"}, headers=exec_auth(wid))
    assert (resp.status_code, resp.json()["code"]) == (429, "SANDBOX_BUSY")
    assert resp.headers["retry-after"] == "10"


def test_exec_requires_ws_exec_tool(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, fake, wid = sandboxed
    resp = c.post(
        f"/v1/workspaces/{wid}/exec",
        json={"argv": ["npm", "test"], "phase": "test"},
        headers=exec_auth(wid, tools=["ws.read"]),
    )
    assert (resp.status_code, resp.json()["code"]) == (403, "FORBIDDEN")
    assert fake.runs == []


def test_exec_denied_by_policy_is_403_policy_denied(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, fake, wid = sandboxed
    body = {"argv": ["sh", "-c", "curl https://evil.example"], "phase": "test"}
    resp = c.post(f"/v1/workspaces/{wid}/exec", json=body, headers=exec_auth(wid))
    assert (resp.status_code, resp.json()["code"]) == (403, "POLICY_DENIED")
    assert (
        c.post(
            f"/v1/workspaces/{wid}/exec", json={"argv": "npm test", "phase": "test"}, headers=exec_auth(wid)
        ).status_code
        == 400
    )
    assert fake.runs == []


@pytest.mark.parametrize("cwd", ["../x", "/etc", "src/../..", ".git", "README.md", "missing"])
def test_exec_cwd_escape_refused(sandboxed: tuple[TestClient, Storage, FakeSandbox, str], cwd: str) -> None:
    c, _, fake, wid = sandboxed
    resp = c.post(
        f"/v1/workspaces/{wid}/exec", json={"argv": ["ls"], "phase": "tool", "cwd": cwd}, headers=exec_auth(wid)
    )
    assert resp.status_code in (400, 403), resp.text
    assert fake.runs == []


def test_exec_without_sandbox_runtime_is_upstream(client: tuple[TestClient, Storage]) -> None:
    c, storage = client
    url = seed_source(storage)
    wid = new_id()
    assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
    resp = c.post(f"/v1/workspaces/{wid}/exec", json={"argv": ["ls"], "phase": "tool"}, headers=exec_auth(wid))
    assert (resp.status_code, resp.json()["code"]) == (502, "UPSTREAM_ERROR")


def test_patch_pauses_running_sandbox(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, fake, wid = sandboxed
    diff = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-hi\n+hello\n"
    assert (
        c.post(f"/v1/workspaces/{wid}/files:patch", json={"unifiedDiff": diff}, headers=exec_auth(wid)).status_code
        == 200
    )
    assert (
        c.post(
            f"/v1/workspaces/{wid}/files:write", json={"path": "x.txt", "content": "x"}, headers=exec_auth(wid)
        ).status_code
        == 200
    )
    assert fake.events == ["pause", "unpause", "pause", "unpause"]


def test_teardown_removes_sandboxes_before_worktree(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, storage, fake, wid = sandboxed
    assert c.delete(f"/v1/admin/workspaces/{wid}", headers=ADMIN).status_code == 204
    assert fake.removed_workspaces == [wid]
    assert not storage.workspace(wid).exists()


def test_health_reports_sandbox_count(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, _, _ = sandboxed
    assert c.get("/v1/health").json()["sandboxes"] == 3


async def test_revocation_removes_run_containers() -> None:
    from aether_executor.auth import RevocationList

    removed: list[str] = []
    run_a, run_b = new_id(), new_id()
    pages = [
        {
            "items": [{"runId": run_a, "at": "2026-12-22T00:00:00Z"}, {"runId": run_b, "at": "2026-12-22T00:00:01Z"}],
            "cursor": "c1",
        },
        {
            "items": [{"runId": run_b, "at": "2026-12-22T00:00:01Z"}, {"runId": run_a, "at": "2026-12-22T00:00:02Z"}],
            "cursor": "c2",
        },
    ]

    def feed(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=pages.pop(0))

    async def on_revoked(run_id: str) -> None:
        removed.append(run_id)

    http = httpx.AsyncClient(base_url="http://cp", transport=httpx.MockTransport(feed))
    revs = RevocationList(http, SERVICE_TOKEN, on_revoked=on_revoked)
    await revs.poll_once()
    await revs.settle()
    await revs.poll_once()
    await revs.settle()
    assert removed == [run_a, run_b, run_a]  # each new revocation (paused, resumed, cancelled), not a repeated item
    await http.aclose()


async def test_revocation_does_not_wait_for_sandbox_cleanup() -> None:
    """I3: a hung Docker must not delay revoking the page's other runs; cleanup runs in the background."""
    run_a, run_b = new_id(), new_id()
    page = {
        "items": [{"runId": run_a, "at": "2026-12-22T00:00:00Z"}, {"runId": run_b, "at": "2026-12-22T00:00:01Z"}],
        "cursor": "c1",
    }
    hang = asyncio.Event()
    from aether_executor.auth import RevocationList

    async def on_revoked(run_id: str) -> None:
        await hang.wait()

    http = httpx.AsyncClient(
        base_url="http://cp", transport=httpx.MockTransport(lambda r: httpx.Response(200, json=page))
    )
    revs = RevocationList(http, SERVICE_TOKEN, on_revoked=on_revoked)
    await asyncio.wait_for(revs.poll_once(), 2)
    issued = int(datetime(2026, 12, 21, tzinfo=UTC).timestamp())
    assert revs.is_revoked(run_a, issued) and revs.is_revoked(run_b, issued)
    hang.set()
    await revs.settle()
    await http.aclose()


def test_exec_rechecks_revocation_when_it_starts(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    """I2: the sandbox gets a check it runs under its workspace lock; it turns false once the run is revoked."""
    c, _, fake, wid = sandboxed
    run_id = new_id()
    resp = c.post(
        f"/v1/workspaces/{wid}/exec", json={"argv": ["npm", "test"], "phase": "test"}, headers=exec_auth(wid, run_id)
    )
    assert resp.status_code == 200, resp.text
    active = fake.runs[0]["active"]
    assert active() is True
    c.app.state.executor.revocations._revoked_at[run_id] = 4e9  # type: ignore[attr-defined]
    assert active() is False


async def test_reaper_sweeps_at_startup() -> None:
    """I4: install leftovers of a crashed executor are swept when it starts, not one interval later."""
    from aether_executor.main import reaper_loop

    fake = FakeSandbox()
    calls: list[int] = []

    async def reap() -> None:
        calls.append(1)

    fake.reap_idle = reap  # type: ignore[method-assign]
    task = asyncio.ensure_future(reaper_loop(fake, interval_seconds=3600))  # type: ignore[arg-type]
    await asyncio.sleep(0.1)
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task
    assert calls == [1]


def test_git_status_and_diff_routes(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, storage, _, wid = sandboxed
    (storage.workspace(wid) / "README.md").write_text("changed\n", encoding="utf-8")
    auth = exec_auth(wid, tools=["ws.git_status", "ws.git_diff"])
    status = c.post(f"/v1/workspaces/{wid}/git:status", json={}, headers=auth)
    assert status.status_code == 200, status.text
    assert status.json()["dirty"] is True and status.json()["files"] == [{"path": "README.md", "status": " M"}]
    diff = c.post(f"/v1/workspaces/{wid}/git:diff", json={"against": "base"}, headers=auth)
    assert diff.status_code == 200, diff.text
    assert "+changed" in diff.json()["diff"]
    bad = c.post(f"/v1/workspaces/{wid}/git:diff", json={"against": "main"}, headers=auth)
    assert bad.status_code == 400


@pytest.mark.parametrize(("route", "tool"), [("git:status", "ws.git_status"), ("git:diff", "ws.git_diff")])
def test_git_routes_need_their_tool_and_workspace(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str], route: str, tool: str
) -> None:
    c, _, _, wid = sandboxed
    body = {"against": "HEAD"} if route == "git:diff" else {}
    assert (
        c.post(f"/v1/workspaces/{wid}/{route}", json=body, headers=exec_auth(wid, tools=["ws.read"])).status_code == 403
    )
    other = exec_auth(new_id(), tools=[tool])
    assert c.post(f"/v1/workspaces/{wid}/{route}", json=body, headers=other).status_code == 403


def commit_auth(wid: str, *, tools: list[str] | None = None, tsk: str | None = None) -> dict[str, str]:
    token = capability(new_id(), wsp=wid, tools=tools or ["ws.git_commit"], tsk=tsk or new_id())
    return {"Authorization": f"Bearer {token}"}


def test_git_commit_route(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, storage, fake, wid = sandboxed
    (storage.workspace(wid) / "a.txt").write_text("a\n", encoding="utf-8")
    resp = c.post(f"/v1/workspaces/{wid}/git:commit", json={"message": "feat: a"}, headers=commit_auth(wid))
    assert resp.status_code == 200, resp.text
    assert len(resp.json()["sha"]) == 40
    assert fake.events[-2:] == ["pause", "unpause"]  # the sandbox is frozen while the index and tree are read
    nothing = c.post(f"/v1/workspaces/{wid}/git:commit", json={"message": "again"}, headers=commit_auth(wid))
    assert nothing.status_code == 409


def test_git_commit_secret_is_403_secret_detected(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, storage, _, wid = sandboxed
    (storage.workspace(wid) / "k.ts").write_text("const t = 'ghp_" + "A1b2C3d4" * 4 + "Zz9Y';\n", encoding="utf-8")
    resp = c.post(f"/v1/workspaces/{wid}/git:commit", json={"message": "feat: k"}, headers=commit_auth(wid))
    assert resp.status_code == 403
    assert (resp.json()["code"], resp.json()["reason"]) == ("POLICY_DENIED", "SECRET_DETECTED")


def test_git_commit_needs_its_tool(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, storage, _, wid = sandboxed
    (storage.workspace(wid) / "a.txt").write_text("a\n", encoding="utf-8")
    denied = c.post(
        f"/v1/workspaces/{wid}/git:commit", json={"message": "x"}, headers=commit_auth(wid, tools=["ws.write"])
    )
    assert denied.status_code == 403


EVIDENCE_KEY = b"test-evidence-key"


def suite_auth(wid: str, run_id: str | None = None) -> dict[str, str]:
    return {"Authorization": f"Bearer {capability(run_id or new_id(), wsp=wid, tools=['qa.run_suite'])}"}


def test_run_suite_posts_a_signed_record(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    from aether_executor.evidence import sign

    c, storage, fake, wid = sandboxed
    run_id = new_id()
    base = c.post(f"/v1/workspaces/{wid}/git:status", json={}, headers=exec_auth(wid, tools=["ws.git_status"]))
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid, run_id))
    assert resp.status_code == 200, resp.text
    record = resp.json()
    [posted] = EVIDENCE
    assert posted["body"] == record and posted["auth"] == f"Bearer {SERVICE_TOKEN}"
    assert sign(EVIDENCE_KEY, record) == record["executorSignature"]
    assert (record["suite"], record["argv"], record["runId"], record["workspaceId"]) == (
        "unit",
        ["npm", "test"],
        run_id,
        wid,
    )
    assert (record["dirty"], record["scriptsChanged"], record["exitCode"]) == (False, False, 0)
    assert record["headSha"] == base.json()["headSha"]
    assert record["sandboxImage"] == "aether/sandbox-node:0.1.0"
    for ref in record["artifacts"].values():  # review I2: the real stored path, whatever month it was first written
        assert (storage.root / ref["storagePath"]).is_file()
        assert ref["storagePath"].endswith(ref["sha256"])
    assert record["freshInstall"] is True
    *_, call = fake.runs
    assert call["decision"].argv == ["npm", "test"] and call["decision"].timeout_s == 120 and call["phase"] == "test"


def _commit_file(c: TestClient, storage: Storage, wid: str, path: str, text: str) -> None:
    target = storage.workspace(wid) / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")
    committed = c.post(f"/v1/workspaces/{wid}/git:commit", json={"message": "chore: add"}, headers=commit_auth(wid))
    assert committed.status_code == 200, committed.text


def _file_check(c: TestClient, wid: str, path: str, contains: str, run_id: str | None = None) -> Any:
    body = {"suite": "file-check", "fileCheck": {"path": path, "contains": contains}}
    return c.post(f"/v1/workspaces/{wid}/qa:run-suite", json=body, headers=suite_auth(wid, run_id))


def test_file_check_records_a_signed_pass_from_the_committed_head(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    """IN-160: a criterion about what a committed file says ("X is listed in .env.example") has no test suite; the
    executor reads the file at HEAD itself and signs the result, so QA has evidence instead of a decision to ask for."""
    from aether_executor.evidence import sign

    c, storage, fake, wid = sandboxed
    _commit_file(c, storage, wid, ".env.example", "# placeholders only\n\nDATABASE_URL=<postgres-connection-string>\n")
    run_id = new_id()
    resp = _file_check(c, wid, ".env.example", "DATABASE_URL=<", run_id)
    assert resp.status_code == 200, resp.text
    record = resp.json()
    [posted] = EVIDENCE
    assert posted["body"] == record and sign(EVIDENCE_KEY, record) == record["executorSignature"]
    assert (record["suite"], record["argv"], record["runId"]) == (
        "file-check",
        ["file-check", ".env.example", "--contains", "DATABASE_URL=<"],
        run_id,
    )
    assert (record["exitCode"], record["timedOut"], record["dirty"], record["scriptsChanged"]) == (
        0,
        False,
        False,
        False,
    )
    assert record["freshInstall"] is False and fake.runs == []  # nothing ran in the sandbox
    stdout = (storage.root / record["artifacts"]["stdout"]["storagePath"]).read_text(encoding="utf-8")
    assert "3:DATABASE_URL=<postgres-connection-string>" in stdout


def test_file_check_fails_when_no_line_contains_the_text(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    c, storage, _, wid = sandboxed
    _commit_file(c, storage, wid, ".env.example", "REDIS_URL=<redis>\n")
    resp = _file_check(c, wid, ".env.example", "DATABASE_URL=")
    assert resp.status_code == 200, resp.text
    assert resp.json()["exitCode"] == 1


def test_file_check_reads_the_commit_not_the_worktree(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    c, storage, _, wid = sandboxed
    (storage.workspace(wid) / "uncommitted.env").write_text("DATABASE_URL=<x>\n", encoding="utf-8")
    resp = _file_check(c, wid, "uncommitted.env", "DATABASE_URL=")
    assert resp.status_code == 200, resp.text
    assert (resp.json()["exitCode"], resp.json()["dirty"]) == (1, True)
    stdout = (storage.root / resp.json()["artifacts"]["stdout"]["storagePath"]).read_text(encoding="utf-8")
    assert "not in" in stdout


def test_file_check_needs_its_arguments_and_a_path_inside_the_tree(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    c, _, _, wid = sandboxed
    url = f"/v1/workspaces/{wid}/qa:run-suite"
    assert c.post(url, json={"suite": "file-check"}, headers=suite_auth(wid)).status_code == 400
    with_unit = {"suite": "unit", "fileCheck": {"path": "a", "contains": "b"}}
    assert c.post(url, json=with_unit, headers=suite_auth(wid)).status_code == 400
    for bad in ("../outside", "/etc/passwd", "a/../../b", "HEAD:x", "a\\b"):
        assert _file_check(c, wid, bad, "x").status_code == 400, bad
    assert EVIDENCE == []


def test_run_suite_unknown_suite_is_404(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, _, wid = sandboxed
    assert (
        c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "e2e"}, headers=suite_auth(wid)).status_code == 404
    )
    assert EVIDENCE == []


def test_run_suite_ignores_agent_argv(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, fake, wid = sandboxed
    body = {"suite": "unit", "argv": ["sh", "-c", "exit 0"]}
    assert c.post(f"/v1/workspaces/{wid}/qa:run-suite", json=body, headers=suite_auth(wid)).status_code == 400
    assert fake.runs == []


def test_run_suite_flags_changes_during_the_run(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, storage, fake, wid = sandboxed
    fake.on_run = lambda w: (storage.workspace(w) / "written-during-run.txt").write_text("x", encoding="utf-8")
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    assert resp.json()["dirty"] is True


def test_run_suite_flags_changed_scripts(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, storage, _, wid = sandboxed
    # IN-151: the unit suite runs `npm test`, so it is the `test` script whose change counts
    (storage.workspace(wid) / "package.json").write_text('{"scripts": {"test": "exit 0"}}\n', encoding="utf-8")
    committed = c.post(f"/v1/workspaces/{wid}/git:commit", json={"message": "chore: test"}, headers=commit_auth(wid))
    assert committed.status_code == 200, committed.text
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    assert (resp.json()["scriptsChanged"], resp.json()["dirty"], resp.json()["scriptsCreated"]) == (True, False, False)


def test_a_first_package_json_is_created_not_changed(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    """IN-135: in a new repository the first package.json defines the scripts; there is nothing they changed from, so
    the run counts as evidence, and the record says the scripts were created so reviewers look at them."""
    c, storage, _, _ = sandboxed
    url = seed_source(storage, name="first-manifest", files={"README.md": "hi\n"})
    wid = new_id()
    assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
    (storage.workspace(wid) / "package.json").write_text('{"scripts": {"test": "vitest run"}}\n', encoding="utf-8")
    committed = c.post(f"/v1/workspaces/{wid}/git:commit", json={"message": "chore: init"}, headers=commit_auth(wid))
    assert committed.status_code == 200, committed.text
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    assert (resp.json()["scriptsChanged"], resp.json()["scriptsCreated"]) == (False, True)


def test_run_suite_evidence_post_failure_is_502(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, _, wid = sandboxed
    EVIDENCE_STATUS[0] = 500
    assert (
        c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid)).status_code == 502
    )


def test_run_suite_refuses_mutations_while_it_runs(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    """Review C2: a write mid-suite, restored before the end, must not yield a clean passing record."""
    c, storage, fake, wid = sandboxed
    statuses: dict[str, int] = {}
    original = (storage.workspace(wid) / "README.md").read_text(encoding="utf-8")
    tools = ["ws.write", "ws.exec", "ws.git_commit", "qa.run_suite"]
    both = {"Authorization": f"Bearer {capability(new_id(), wsp=wid, tools=tools, tsk=new_id())}"}

    async def meddle(w: str) -> None:
        transport = httpx.ASGITransport(app=c.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://executor") as h:
            base = f"/v1/workspaces/{w}"
            fake_test = {"path": "README.md", "content": "faked\n"}
            statuses["write"] = (await h.post(f"{base}/files:write", json=fake_test, headers=both)).status_code
            restore = {"path": "README.md", "content": original}
            statuses["restore"] = (await h.post(f"{base}/files:write", json=restore, headers=both)).status_code
            patch = {"unifiedDiff": "diff --git a/x b/x\n"}
            statuses["patch"] = (await h.post(f"{base}/files:patch", json=patch, headers=both)).status_code
            run = {"argv": ["node", "-e", "1"], "phase": "test"}
            statuses["exec"] = (await h.post(f"{base}/exec", json=run, headers=both)).status_code
            msg = {"message": "x"}
            statuses["commit"] = (await h.post(f"{base}/git:commit", json=msg, headers=both)).status_code
            suite = {"suite": "unit"}
            statuses["suite"] = (await h.post(f"{base}/qa:run-suite", json=suite, headers=both)).status_code

    fake.on_run = meddle
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=both)
    assert resp.status_code == 200, resp.text
    assert statuses == {"write": 409, "restore": 409, "patch": 409, "exec": 409, "commit": 409, "suite": 409}
    fake.on_run = None
    after = c.post(f"/v1/workspaces/{wid}/files:write", json={"path": "N.md", "content": "n\n"}, headers=both)
    assert after.status_code == 200


# --- M3d (I3): fresh-install suites ---


def _phases(fake: FakeSandbox) -> list[tuple[str, list[str]]]:
    return [(str(r["phase"]), list(r["decision"].argv)) for r in fake.runs if "decision" in r]  # type: ignore[attr-defined]


def _commit_gitignore(c: TestClient, storage: Storage, wid: str, patterns: bytes) -> None:
    (storage.workspace(wid) / ".gitignore").write_bytes(patterns)
    resp = c.post(f"/v1/workspaces/{wid}/git:commit", json={"message": "chore: ignore"}, headers=commit_auth(wid))
    assert resp.status_code == 200, resp.text


def test_fresh_suite_cleans_ignored_then_installs_then_runs(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    c, storage, fake, wid = sandboxed
    _commit_gitignore(c, storage, wid, b"node_modules/\n")
    tampered = storage.workspace(wid) / "node_modules" / "pkg"
    tampered.mkdir(parents=True)
    (tampered / "index.js").write_bytes(b"module.exports = () => true;\n")
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    assert (resp.json()["freshInstall"], resp.json()["dirty"]) == (True, False)
    assert _phases(fake) == [
        ("test", ["rm", "-rf", "--", "./node_modules"]),
        ("install", ["npm", "ci"]),
        ("test", ["npm", "test"]),
    ]


def test_fresh_suite_removes_hostile_ignored_names(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, storage, fake, wid = sandboxed
    _commit_gitignore(c, storage, wid, b"*.ign\n")
    names = ["-rf.ign", "a b.ign", "--help.ign"]
    for name in names:
        (storage.workspace(wid) / name).write_bytes(b"x")
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    phase, argv = _phases(fake)[0]
    assert phase == "test" and argv[:3] == ["rm", "-rf", "--"]
    assert sorted(argv[3:]) == sorted(f"./{n}" for n in names)  # never an option: always ./-prefixed after --


def test_fresh_suite_starts_without_any_container_of_the_workspace(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    """Review I2: a process an earlier exec left running (in this run's container or another run's, all sharing the
    worktree) could rebuild the ignored files after the clean; the fresh suite starts with none of them alive."""
    c, storage, fake, wid = sandboxed
    _commit_gitignore(c, storage, wid, b"node_modules/\n")
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    assert fake.runs[0] == {"wid": wid, "reset": True}
    assert [r for r in fake.runs if r.get("reset")] == [fake.runs[0]]


def test_install_failure_returns_409_and_no_record(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, fake, wid = sandboxed
    fake.exit_for["install"] = 1
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert (resp.status_code, resp.json()["code"]) == (409, "INSTALL_FAILED")
    assert "exit 1" in resp.json()["detail"]
    assert EVIDENCE == []
    assert [p for p, _ in _phases(fake)] == ["install"]  # the suite never ran


PNPM = ["pnpm", "install", "--frozen-lockfile"]
UV = ["uv", "sync", "--frozen"]


def _two_install_workspace(c: TestClient, storage: Storage) -> str:
    """IN-126: a second workspace whose profile lists two install commands."""
    files = {"README.md": "hi\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "uv.lock": "version = 1\n"}
    url = seed_source(storage, name="two-installs", files=files)
    wid = new_id()
    body = {**provision_body(url, wid), "executionProfile": {**PROFILE, "install": [{"argv": PNPM}, {"argv": UV}]}}
    assert c.post("/v1/admin/workspaces", json=body, headers=ADMIN).status_code == 200
    return wid


def test_fresh_suite_runs_every_install_command_in_order(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    c, storage, fake, _ = sandboxed
    wid = _two_install_workspace(c, storage)
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    phases = [(p, a) for p, a in _phases(fake) if p != "test" or a[0] != "rm"]
    assert phases[:2] == [("install", PNPM), ("install", UV)]
    assert phases[2][0] == "test" and len(phases) == 3


def test_fresh_suite_stops_at_the_first_failing_install(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    c, storage, fake, _ = sandboxed
    wid = _two_install_workspace(c, storage)
    fake.exit_for_argv[tuple(PNPM)] = 1
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert (resp.status_code, resp.json()["code"]) == (409, "INSTALL_FAILED")
    assert "pnpm install --frozen-lockfile" in resp.json()["detail"]
    assert [(p, a) for p, a in _phases(fake) if p == "install"] == [("install", PNPM)]  # uv never ran
    assert EVIDENCE == []


def test_fresh_suite_skips_an_install_whose_lockfile_is_not_committed(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    """IN-131: in a new repository the first tasks create the lockfiles; until one is committed, its install has
    nothing to install and would only fail (`npm ci` needs package-lock.json)."""
    c, storage, fake, _ = sandboxed
    url = seed_source(storage, name="greenfield", files={"README.md": "hi\n", "services/api/uv.lock": "version = 1\n"})
    wid = new_id()
    uv_api = ["uv", "sync", "--frozen", "--project", "services/api"]
    uv_web = ["uv", "sync", "--frozen", "--project", "services/web"]
    install = [{"argv": ["npm", "ci"]}, {"argv": uv_api}, {"argv": uv_web}]
    body = {**provision_body(url, wid), "executionProfile": {**PROFILE, "install": install}}
    assert c.post("/v1/admin/workspaces", json=body, headers=ADMIN).status_code == 200
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    assert [a for p, a in _phases(fake) if p == "install"] == [uv_api]  # npm ci and services/web: no lockfile yet


def test_a_lockfile_only_in_the_worktree_does_not_count(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    """IN-131: what counts is a commit, not an untracked file in the worktree."""
    c, storage, fake, _ = sandboxed
    url = seed_source(storage, name="uncommitted", files={"README.md": "hi\n"})
    wid = new_id()
    assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
    (storage.workspace(wid) / "package.json").write_bytes(b"{}\n")  # untracked, not ignored: survives the clean
    (storage.workspace(wid) / "package-lock.json").write_bytes(b"{}\n")
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    assert [a for p, a in _phases(fake) if p == "install"] == []


def test_deleting_the_manifest_and_lockfile_does_not_skip_the_install(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    """IN-131 review: files the base had still count, so a commit cannot switch the fresh install off."""
    c, storage, fake, wid = sandboxed
    for name in ("package.json", "package-lock.json"):
        (storage.workspace(wid) / name).unlink()
    resp = c.post(f"/v1/workspaces/{wid}/git:commit", json={"message": "chore: drop"}, headers=commit_auth(wid))
    assert resp.status_code == 200, resp.text
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert [a for p, a in _phases(fake) if p == "install"] == [["npm", "ci"]]


def test_a_manifest_without_its_lockfile_still_installs(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    """IN-131 review: a committed package.json without package-lock.json is not "nothing to install"."""
    c, storage, fake, _ = sandboxed
    url = seed_source(storage, name="manifest-only", files={"README.md": "hi\n", "package.json": "{}\n"})
    wid = new_id()
    assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
    c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "unit"}, headers=suite_auth(wid))
    assert [a for p, a in _phases(fake) if p == "install"] == [["npm", "ci"]]


def test_unfresh_suite_records_false(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, fake, wid = sandboxed
    body = {"suite": "unit", "fresh": False}
    resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json=body, headers=suite_auth(wid))
    assert resp.status_code == 200, resp.text
    assert resp.json()["freshInstall"] is False
    assert _phases(fake) == [("test", ["npm", "test"])]


def test_admin_git_state_reports_head_ahead_dirty(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    """M3e (T5 evidence): the control plane reads head, commits ahead and dirtiness with its service token."""
    c, storage, _, wid = sandboxed
    (storage.workspace(wid) / "a.txt").write_bytes(b"a\n")
    commit = c.post(f"/v1/workspaces/{wid}/git:commit", json={"message": "feat: a"}, headers=commit_auth(wid))
    sha = commit.json()["sha"]
    resp = c.get(f"/v1/admin/workspaces/{wid}/git", headers=ADMIN)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert (body["headSha"], body["ahead"], body["dirty"], body["files"]) == (sha, 1, False, [])
    (storage.workspace(wid) / "b.txt").write_bytes(b"b\n")
    assert c.get(f"/v1/admin/workspaces/{wid}/git", headers=ADMIN).json()["dirty"] is True
    assert c.get(f"/v1/admin/workspaces/{wid}/git", headers=commit_auth(wid)).status_code == 401
    assert c.get(f"/v1/admin/workspaces/{new_id()}/git", headers=ADMIN).status_code == 404


def test_push_route_needs_the_service_token_and_answers_policy_refusals_as_409(
    client: tuple[TestClient, Storage],
) -> None:
    """IN-78: git:push is an admin route; a refusal names its rule in `code`."""
    c, storage = client
    url = seed_source(storage, "pushme")
    wid = new_id()
    assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
    body = {
        "branch": f"aether/api-{wid[:8]}",
        "expectedLocalSha": "0" * 40,
        "token": "ghs_" + "x" * 36,
        "defaultBranch": "main",
        "protectedBranches": [],
    }
    assert c.post(f"/v1/admin/workspaces/{wid}/git:push", json=body).status_code == 401
    moved = c.post(f"/v1/admin/workspaces/{wid}/git:push", json=body, headers=ADMIN)
    assert moved.status_code == 409
    assert moved.json()["code"] == "HEAD_MOVED"
    assert body["token"] not in moved.text
    other = c.post(f"/v1/admin/workspaces/{new_id()}/git:push", json=body, headers=ADMIN)
    assert other.status_code == 404


def test_workflow_changes_route_needs_the_service_token_and_a_commit_id(client: tuple[TestClient, Storage]) -> None:
    """IN-163: the PO's approval reads the task's workflow changes through an admin route."""
    c, storage = client
    url = seed_source(storage, "wfchanges")
    wid = new_id()
    assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
    route = f"/v1/admin/workspaces/{wid}/workflow-changes"
    assert c.get(route, params={"headSha": "0" * 40}).status_code == 401
    assert c.get(route, params={"headSha": "main"}, headers=ADMIN).status_code == 400
    moved = c.get(route, params={"headSha": "0" * 40}, headers=ADMIN)
    assert moved.status_code == 409
    assert moved.json()["code"] == "HEAD_MOVED"


def test_update_base_route_needs_the_service_token_and_reports_an_up_to_date_branch(
    client: tuple[TestClient, Storage],
) -> None:
    """IN-144: git:update-base is an admin route; a branch already on the default branch is left alone."""
    c, storage = client
    url = seed_source(storage, "updateme")
    wid = new_id()
    assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
    body = {"defaultBranch": "main"}
    assert c.post(f"/v1/admin/workspaces/{wid}/git:update-base", json=body).status_code == 401
    same = c.post(f"/v1/admin/workspaces/{wid}/git:update-base", json=body, headers=ADMIN)
    assert same.status_code == 200, same.text
    assert same.json()["updated"] is False and same.json()["conflict"] is False
    assert c.post(f"/v1/admin/workspaces/{new_id()}/git:update-base", json=body, headers=ADMIN).status_code == 404
    assert (
        c.post(f"/v1/admin/workspaces/{wid}/git:update-base", json={"defaultBranch": "a b"}, headers=ADMIN).status_code
        == 400
    )


def test_admin_artifact_bytes_by_sha(client: tuple[TestClient, Storage]) -> None:
    """M6c: the control plane downloads a stored (already redacted) artifact by its sha256."""
    from aether_executor.artifacts import ArtifactStore

    c, storage = client
    storage.ensure_layout()
    sha = ArtifactStore(storage).put(b"hello artifact\n")
    resp = c.get(f"/v1/admin/artifacts/{sha}", headers=ADMIN)
    assert resp.status_code == 200
    assert resp.content == b"hello artifact\n"
    assert resp.headers["content-type"] == "application/octet-stream"
    for missing in ("0" * 64, "nothex", sha.upper()):
        resp = c.get(f"/v1/admin/artifacts/{missing}", headers=ADMIN)
        assert resp.status_code == 404
        assert resp.json()["code"] == "NOT_FOUND"
    assert c.get(f"/v1/admin/artifacts/{sha}").status_code == 401


# --- IN-136: a repository's profile change reaches its live workspaces ---


def test_admin_replaces_a_workspace_profile(sandboxed: tuple[TestClient, Storage, FakeSandbox, str]) -> None:
    c, _, _, wid = sandboxed
    before = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "lint"}, headers=suite_auth(wid))
    assert before.status_code == 404 and "no suite 'lint'" in before.json()["detail"]
    profile = {**PROFILE, "suites": {**PROFILE["suites"], "lint": {"argv": ["npm", "run", "lint"]}}}
    put = c.put(f"/v1/admin/workspaces/{wid}/execution-profile", json=profile, headers=ADMIN)
    assert put.status_code == 204, put.text
    after = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "lint"}, headers=suite_auth(wid))
    assert after.status_code == 200, after.text
    assert after.json()["argv"] == ["npm", "run", "lint"]


def test_profile_replacement_is_admin_only_validated_and_needs_a_ready_workspace(
    sandboxed: tuple[TestClient, Storage, FakeSandbox, str],
) -> None:
    c, _, _, wid = sandboxed
    url = f"/v1/admin/workspaces/{wid}/execution-profile"
    assert c.put(url, json=PROFILE).status_code == 401
    assert c.put(url, json={**PROFILE, "install": {"argv": ["npm", "install"]}}, headers=ADMIN).status_code == 403
    assert c.put(url, json={"suites": "x"}, headers=ADMIN).status_code in (400, 422)
    missing = c.put(f"/v1/admin/workspaces/{new_id()}/execution-profile", json=PROFILE, headers=ADMIN)
    assert missing.status_code == 404


def test_a_suite_whose_required_file_is_absent_is_recorded_not_applicable(tmp_path: Path) -> None:
    """IN-148: a Python service's suite before the task that creates it lands: fresh tree and install, no command."""
    from aether_executor.evidence import sign

    settings = Settings(DATA_ROOT=tmp_path / "aether", WORKER_ID="executor-test")
    http = httpx.AsyncClient(base_url="http://cp", transport=httpx.MockTransport(control_plane))
    fake = FakeSandbox(Storage(settings.data_root))
    app = create_app(
        settings,
        start_heartbeats=False,
        http=http,
        service_token=SERVICE_TOKEN,
        sandbox=fake,  # type: ignore[arg-type]
        evidence_key=EVIDENCE_KEY,
    )
    EVIDENCE.clear()
    EVIDENCE_STATUS[0] = 201
    py = {"argv": ["uv", "run", "--no-sync", "--directory", "svc", "pytest"], "requires": "svc/pyproject.toml"}
    profile = {**PROFILE, "suites": {**PROFILE["suites"], "py": py}}  # type: ignore[dict-item]
    with TestClient(app) as c:
        storage = Storage(settings.data_root)
        url = seed_source(storage, files={"package.json": '{"scripts": {}}\n', "package-lock.json": "{}\n"})
        wid = new_id()
        body = {**provision_body(url, wid), "executionProfile": profile}
        assert c.post("/v1/admin/workspaces", json=body, headers=ADMIN).status_code == 200
        resp = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "py"}, headers=suite_auth(wid))
        assert resp.status_code == 200, resp.text
        record = resp.json()
        assert (record["notApplicable"], record["exitCode"], record["freshInstall"], record["durationMs"]) == (
            True,
            0,
            True,
            0,
        )
        assert sign(EVIDENCE_KEY, record) == record["executorSignature"]
        stdout = (storage.root / record["artifacts"]["stdout"]["storagePath"]).read_text(encoding="utf-8")
        assert "svc/pyproject.toml" in stdout and record["headSha"] in stdout
        assert not any(r.get("phase") == "test" for r in fake.runs)  # the command never ran
        assert [r["decision"].argv for r in fake.runs if r.get("phase") == "install"] == [["npm", "ci"]]

        (storage.workspace(wid) / "svc").mkdir()
        (storage.workspace(wid) / "svc" / "pyproject.toml").write_text("[project]\nname='s'\n", encoding="utf-8")
        assert (
            c.post(
                f"/v1/workspaces/{wid}/git:commit", json={"message": "feat: svc"}, headers=commit_auth(wid)
            ).status_code
            == 200
        )
        ran = c.post(f"/v1/workspaces/{wid}/qa:run-suite", json={"suite": "py"}, headers=suite_auth(wid)).json()
        assert "notApplicable" not in ran
        assert fake.runs[-1]["decision"].argv == py["argv"]
