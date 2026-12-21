"""Live sandbox checks through docker-socket-proxy (M3 AC 2, inspection half; doc 13 TH3/TH4).

Run with DOCKER_HOST pointing at the proxy and the sandbox images built:
    docker compose -f infra/compose/docker-compose.yml up -d docker-socket-proxy  (or the CI service)
    DOCKER_HOST=tcp://127.0.0.1:23750 uv run pytest services/executor -m docker
"""

from __future__ import annotations

import os
from collections.abc import Iterator

import docker
import pytest
from aether_contracts import ExecutionProfile
from aether_executor.docker_client import SandboxDocker
from aether_executor.errors import PolicyDenied
from aether_executor.sandbox_spec import build_spec
from docker.errors import APIError
from executor_fixtures import new_id

pytestmark = pytest.mark.docker

IMAGE = os.environ.get("SANDBOX_TEST_IMAGE", "aether/sandbox-node:0.1.0")
GIB = 1024**3


@pytest.fixture(scope="module")
def client() -> Iterator[docker.DockerClient]:
    host = os.environ.get("DOCKER_HOST")
    if not host or not host.startswith("tcp://"):
        pytest.skip("set DOCKER_HOST=tcp://<docker-socket-proxy> to run the live sandbox checks")
    c = docker.DockerClient(base_url=host, timeout=60)
    try:
        c.api.version()
    except Exception as exc:
        pytest.skip(f"docker-socket-proxy unreachable: {exc}")
    yield c
    c.close()


@pytest.fixture(scope="module")
def volume(client: docker.DockerClient) -> Iterator[str]:
    name = f"aether-test-data-{new_id()[:8]}"
    client.volumes.create(name)
    yield name
    client.volumes.get(name).remove(force=True)


def seed_workspace(client: docker.DockerClient, volume: str, workspace_id: str) -> None:
    """Test setup only (not a sandbox): what the executor does when it provisions a worktree."""
    client.containers.run(
        IMAGE,
        ["sh", "-c", f"mkdir -p /d/workspaces/{workspace_id} && chown -R 10001:10001 /d/workspaces"],
        user="0",
        volumes={volume: {"bind": "/d", "mode": "rw"}},
        remove=True,
    )


def read_volume(client: docker.DockerClient, volume: str, command: str) -> str:
    out = client.containers.run(
        IMAGE, ["sh", "-c", command], user="0", volumes={volume: {"bind": "/d", "mode": "ro"}}, remove=True
    )
    return bytes(out).decode().strip()


def sandbox(volume: str, workspace_id: str) -> dict[str, object]:
    return build_spec(
        image_ref=IMAGE,
        workspace_id=workspace_id,
        run_id=new_id(),
        project_id=new_id(),
        profile=ExecutionProfile.model_validate({"sandboxImage": "node", "suites": {}}),
        data_volume=volume,
    )


def test_sandbox_container_inspection(client: docker.DockerClient, volume: str) -> None:
    sd = SandboxDocker(client, allowed_images={IMAGE}, data_volume=volume)
    wid = new_id()
    seed_workspace(client, volume, wid)
    cid = sd.create(sandbox(volume, wid))
    try:
        info = sd.inspect(cid)
        host, config = info["HostConfig"], info["Config"]
        assert config["User"] == "10001:10001"
        assert host["ReadonlyRootfs"] is True
        assert host["CapDrop"] == ["ALL"]
        assert "no-new-privileges:true" in host["SecurityOpt"]
        assert (host["Memory"], host["MemorySwap"], host["PidsLimit"], host["NanoCpus"]) == (
            4 * GIB,
            4 * GIB,
            512,
            2_000_000_000,
        )
        assert host["NetworkMode"] == "none"
        assert host["Privileged"] is False
        assert host["Init"] is True
        assert host["Binds"] in (None, [])
        assert [m["Target"] for m in host["Mounts"]] == ["/workspace"]
        assert host["Mounts"][0]["VolumeOptions"]["Subpath"] == f"workspaces/{wid}"
        assert config["Labels"]["aether.managed"] == "true"
        image_env = set(client.images.get(IMAGE).attrs["Config"]["Env"])
        assert set(config["Env"]) - image_env <= {"CI=true", "HOME=/home/sandbox"}  # nothing else, no secrets
        assert config["StopTimeout"] == 10
    finally:
        sd.remove(cid)


def test_running_sandbox_cannot_write_outside_workspace(client: docker.DockerClient, volume: str) -> None:
    sd = SandboxDocker(client, allowed_images={IMAGE}, data_volume=volume)
    wid = new_id()
    seed_workspace(client, volume, wid)
    spec = sandbox(volume, wid)
    spec["command"] = [
        "sh",
        "-c",
        "touch /etc/x 2>/dev/null && echo etc-writable; echo ok > /workspace/f; touch /home/sandbox/h && echo home-ok; "
        "touch /tmp/t && echo tmp-ok; id -u",
    ]
    cid = sd.create(spec)
    try:
        sd.start(cid)
        assert sd.wait(cid, timeout_s=60) == 0
        logs = sd.logs(cid)
    finally:
        sd.remove(cid)
    assert "etc-writable" not in logs
    assert "home-ok" in logs
    assert "tmp-ok" in logs
    assert logs.strip().endswith("10001")
    assert read_volume(client, volume, f"cat /d/workspaces/{wid}/f; stat -c %u /d/workspaces/{wid}/f") == "ok\n10001"


def test_validator_runs_before_any_create(client: docker.DockerClient, volume: str) -> None:
    sd = SandboxDocker(client, allowed_images={IMAGE}, data_volume=volume)
    spec = sandbox(volume, new_id())
    spec["privileged"] = True
    before = {c.id for c in client.containers.list(all=True)}
    with pytest.raises(PolicyDenied):
        sd.create(spec)
    assert {c.id for c in client.containers.list(all=True)} == before


def test_proxy_denies_build_and_system(client: docker.DockerClient) -> None:
    sd = SandboxDocker(client, allowed_images={IMAGE}, data_volume="unused")
    assert sd.proxy_is_filtering()
    for call in (lambda: client.api.info(), lambda: client.api.df(), lambda: list(client.api.build(path=".", tag="x"))):
        with pytest.raises(APIError) as exc:
            call()
        assert exc.value.status_code == 403
