"""POST /v1/workspaces/{id}/security:scan (M5c IN-101): signed scanner runs on the committed HEAD tree."""

from __future__ import annotations

import json
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from aether_executor.evidence import sign
from aether_executor.main import Settings, create_app
from aether_executor.scanners import ScannerSet
from aether_executor.storage import Storage
from executor_fixtures import JWKS, SERVICE_TOKEN, capability, git, new_id, seed_source
from fastapi.testclient import TestClient
from test_api import ADMIN, provision_body

KEY = b"test-evidence-key"
STANDIN = str(Path(__file__).parent / "scanner_standin.py")
POSTED: list[dict[str, Any]] = []


def control_plane(request: httpx.Request) -> httpx.Response:
    if request.url.path == "/internal/v1/evidence/scanner-runs":
        POSTED.append({"auth": request.headers.get("authorization"), "body": json.loads(request.content)})
        return httpx.Response(201, json={"id": "x"})
    if request.url.path == "/internal/v1/.well-known/jwks.json":
        return httpx.Response(200, json=JWKS)
    if request.url.path == "/internal/v1/revocations":
        return httpx.Response(200, json={"items": [], "cursor": "c0"})
    return httpx.Response(404)


def scanners(**modes: list[str]) -> ScannerSet:
    return ScannerSet(
        paths={n: sys.executable for n in modes},
        prefixes={n: [STANDIN, *m] for n, m in modes.items()},
        osv_args=(),
        timeout_s=10,
        names=("gitleaks", "semgrep", "osv-scanner"),
    )


def seed(storage: Storage) -> str:
    url = seed_source(
        storage,
        files={
            "README.md": "hi\n",
            "src/index.js": "module.exports = 1;\n",
            ".gitattributes": "src/index.js export-ignore\n",
        },
    )
    # A committed symlink, made without the OS's symlink support.
    work = storage.root / "seed" / "hello"
    target = work / "target.txt"
    target.write_text("/etc/passwd", encoding="utf-8")
    blob = git("hash-object", "-w", str(target), cwd=work)
    target.unlink()
    git("update-index", "--add", "--cacheinfo", f"120000,{blob},leak", cwd=work)
    git("commit", "-m", "link", cwd=work)
    bare = storage.sources / "hello.git"
    git("push", str(bare), "HEAD:main", cwd=work)
    return url


@pytest.fixture
def app(tmp_path: Path) -> Iterator[tuple[TestClient, Storage, str, list[ScannerSet]]]:
    settings = Settings(DATA_ROOT=tmp_path / "aether", WORKER_ID="executor-test")
    http = httpx.AsyncClient(base_url="http://cp", transport=httpx.MockTransport(control_plane))
    holder = [scanners(gitleaks=["list"], semgrep=["replay", "semgrep.json", "0"])]
    application = create_app(
        settings, start_heartbeats=False, http=http, service_token=SERVICE_TOKEN, evidence_key=KEY, scanners=holder[0]
    )
    POSTED.clear()
    with TestClient(application) as c:
        storage = Storage(settings.data_root)
        url = seed(storage)
        wid = new_id()
        assert c.post("/v1/admin/workspaces", json=provision_body(url, wid), headers=ADMIN).status_code == 200
        (storage.workspace(wid) / "untracked.txt").write_text("not committed\n", encoding="utf-8")
        yield c, storage, wid, holder


def auth(wid: str, run_id: str, tools: list[str] | None = None) -> dict[str, str]:
    return {"Authorization": f"Bearer {capability(run_id, wsp=wid, tools=tools or ['security.scan'])}"}


def test_one_signed_record_per_configured_scanner_on_the_head(app: Any) -> None:
    c, storage, wid, _ = app
    run_id = new_id()
    head = c.post(f"/v1/workspaces/{wid}/git:status", json={}, headers=auth(wid, run_id, ["ws.git_status"]))
    resp = c.post(f"/v1/workspaces/{wid}/security:scan", json={}, headers=auth(wid, run_id))
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["headSha"] == head.json()["headSha"]
    records = {r["scanner"]: r for r in body["records"]}
    assert set(records) == {"gitleaks", "semgrep", "osv-scanner"}
    assert (records["semgrep"]["status"], len(records["semgrep"]["findings"])) == ("ok", 2)
    assert records["osv-scanner"]["status"] == "unavailable"  # not installed here: fail closed upstream
    for r in body["records"]:
        assert (r["runId"], r["workspaceId"], r["headSha"]) == (run_id, wid, body["headSha"])
        assert sign(KEY, r) == r["executorSignature"]
        ref = r["artifacts"]["report"]
        assert (storage.root / ref["storagePath"]).is_file()
    assert [p["body"] for p in POSTED] == body["records"]
    assert {p["auth"] for p in POSTED} == {f"Bearer {SERVICE_TOKEN}"}


def test_the_export_is_head_without_links_untracked_files_or_export_ignore(app: Any) -> None:
    c, _, wid, _ = app
    resp = c.post(f"/v1/workspaces/{wid}/security:scan", json={"scanners": ["gitleaks"]}, headers=auth(wid, new_id()))
    assert resp.status_code == 200, resp.text
    [record] = resp.json()["records"]
    seen = sorted(f["file"] for f in record["findings"])
    assert seen == [".gitattributes", "README.md", "src/index.js"]


def test_needs_the_security_scan_tool_and_the_workspace(app: Any) -> None:
    c, _, wid, _ = app
    assert (
        c.post(f"/v1/workspaces/{wid}/security:scan", json={}, headers=auth(wid, new_id(), ["ws.read"])).status_code
        == 403
    )
    other = {"Authorization": f"Bearer {capability(new_id(), wsp=new_id(), tools=['security.scan'])}"}
    assert c.post(f"/v1/workspaces/{wid}/security:scan", json={}, headers=other).status_code == 403
    assert POSTED == []


def test_an_unknown_scanner_is_400(app: Any) -> None:
    c, _, wid, _ = app
    resp = c.post(f"/v1/workspaces/{wid}/security:scan", json={"scanners": ["trivy"]}, headers=auth(wid, new_id()))
    assert resp.status_code == 400
