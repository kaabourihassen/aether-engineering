"""The executor HTTP API: admin routes (service token) and file tools (capability token), problem+json errors."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest
from aether_executor.main import Settings, create_app
from aether_executor.storage import Storage
from executor_fixtures import JWKS, PROFILE, SERVICE_TOKEN, capability, new_id, seed_source
from fastapi.testclient import TestClient

REPO = "0193f2c1-7b2a-7cc0-8f00-0000000000a3"


def control_plane(request: httpx.Request) -> httpx.Response:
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
