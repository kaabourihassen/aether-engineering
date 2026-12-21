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
