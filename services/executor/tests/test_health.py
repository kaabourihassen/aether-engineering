from pathlib import Path

from aether_executor.main import Settings, create_app
from fastapi.testclient import TestClient


def test_health_reports_ok(tmp_path: Path) -> None:
    app = create_app(Settings(WORKER_ID="executor-test", DATA_ROOT=tmp_path), start_heartbeats=False)
    with TestClient(app) as client:
        resp = client.get("/v1/health")
    assert resp.status_code == 200
    assert resp.json()["status"] == "ok"
    assert resp.json()["workerId"] == "executor-test"


def test_docs_are_not_exposed(tmp_path: Path) -> None:
    with TestClient(create_app(Settings(DATA_ROOT=tmp_path), start_heartbeats=False)) as client:
        assert client.get("/docs").status_code == 404
        assert client.get("/openapi.json").status_code == 404


def _guard(pct: float):  # type: ignore[no-untyped-def]
    from aether_executor.disk import DiskGuard

    return lambda root: DiskGuard(root, 85, usage=lambda _r: (10000, round(pct * 100), 10000 - round(pct * 100)))


def test_health_degraded_above_watermark(tmp_path: Path) -> None:
    app = create_app(Settings(DATA_ROOT=tmp_path), start_heartbeats=False, disk=_guard(91.24)(tmp_path))
    with TestClient(app) as client:
        body = client.get("/v1/health").json()
    assert body["status"] == "degraded"
    assert body["disk"] == {"usedPct": 91.2, "watermarkPct": 85.0}


def test_health_reports_disk_when_ok(tmp_path: Path) -> None:
    app = create_app(Settings(DATA_ROOT=tmp_path), start_heartbeats=False, disk=_guard(40)(tmp_path))
    with TestClient(app) as client:
        body = client.get("/v1/health").json()
    assert body["status"] == "ok" and body["disk"]["usedPct"] == 40.0


class _Sandbox:
    def __init__(self, fail: bool) -> None:
        self.fail = fail

    async def running_count(self) -> int:
        if self.fail:
            raise ConnectionError("docker down")
        return 3


async def test_heartbeat_meta_reports_docker_and_disk(tmp_path: Path) -> None:
    from aether_executor.main import heartbeat_meta

    disk = _guard(42.06)(tmp_path)
    up = await heartbeat_meta(_Sandbox(fail=False), disk)  # type: ignore[arg-type]
    assert (up["docker"], up["diskUsedPct"], up["sandboxes"]) == ("up", 42.1, "enabled")
    down = await heartbeat_meta(_Sandbox(fail=True), disk)  # type: ignore[arg-type]
    assert down["docker"] == "down"
    none = await heartbeat_meta(None, disk)
    assert (none["docker"], none["sandboxes"]) == ("not_configured", "not_configured")
