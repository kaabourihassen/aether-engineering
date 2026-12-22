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


def seed_caches(client: docker.DockerClient, volume: str, project_id: str) -> None:
    """Test setup only: the per-project cache directories the executor creates before an install."""
    client.containers.run(
        IMAGE,
        [
            "sh",
            "-c",
            f"mkdir -p /d/caches/{project_id}/npm /d/caches/{project_id}/pip /d/caches/{project_id}/uv"
            " && chown -R 10001:10001 /d/caches",
        ],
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


# --- M3b primitives: exec streaming, pause, the internal install network ---


def long_running(volume: str, wid: str, *, install: bool = False, project: str | None = None) -> dict[str, object]:
    return build_spec(
        image_ref=IMAGE,
        workspace_id=wid,
        run_id=new_id(),
        project_id=project or new_id(),
        profile=ExecutionProfile.model_validate({"sandboxImage": "node", "suites": {}}),
        data_volume=volume,
        install=install,
        command=["sleep", "infinity"],
    )


def drain(stream: Iterator[tuple[bytes | None, bytes | None]]) -> tuple[bytes, bytes]:
    out, err = b"", b""
    for o, e in stream:
        out += o or b""
        err += e or b""
    return out, err


def test_exec_stream_returns_output_and_exit_code(client: docker.DockerClient, volume: str) -> None:
    sd = SandboxDocker(client, allowed_images={IMAGE}, data_volume=volume)
    wid = new_id()
    seed_workspace(client, volume, wid)
    cid = sd.create(long_running(volume, wid))
    try:
        sd.start(cid)
        exec_id, stream = sd.exec_stream(
            cid,
            ["node", "-e", "process.stdout.write('hi');process.stderr.write('oops');process.exit(3)"],
            workdir="/workspace",
        )
        assert drain(stream) == (b"hi", b"oops")
        assert sd.exec_exit_code(exec_id) == 3
        exec_id, stream = sd.exec_stream(cid, ["id", "-u"], workdir="/workspace")
        assert drain(stream)[0].strip() == b"10001"
        assert sd.state(cid) == "running"
    finally:
        sd.remove(cid)
    assert sd.state(cid) is None


def test_pause_unpause(client: docker.DockerClient, volume: str) -> None:
    sd = SandboxDocker(client, allowed_images={IMAGE}, data_volume=volume)
    wid = new_id()
    seed_workspace(client, volume, wid)
    cid = sd.create(long_running(volume, wid))
    try:
        sd.start(cid)
        sd.pause(cid)
        assert sd.state(cid) == "paused"
        sd.unpause(cid)
        assert sd.state(cid) == "running"
        assert [c["Id"] for c in sd.list_managed({"aether.workspace": wid})] == [cid]
    finally:
        sd.remove(cid)


def test_internal_network_has_no_route(client: docker.DockerClient, volume: str) -> None:
    from aether_executor.sandbox_spec import build_network_spec

    sd = SandboxDocker(client, allowed_images={IMAGE}, data_volume=volume)
    wid = new_id()
    seed_workspace(client, volume, wid)
    project = new_id()
    seed_caches(client, volume, project)
    net = build_network_spec(wid)
    sd.create_network(net)
    try:
        assert sd.network_subnet(net["name"])
        assert [n["Name"] for n in sd.list_networks({"aether.workspace": wid})] == [net["name"]]
        cid = sd.create(long_running(volume, wid, install=True, project=project))
        try:
            sd.start(cid)
            probe = (
                "require('dns').lookup('registry.npmjs.org',e=>{"
                "require('net').connect({host:'1.1.1.1',port:443,timeout:3000})"
                ".on('connect',()=>process.exit(0)).on('error',()=>process.exit(e?7:8)).on('timeout',()=>process.exit(9))})"
            )
            exec_id, stream = sd.exec_stream(cid, ["node", "-e", probe], workdir="/workspace")
            drain(stream)
            assert sd.exec_exit_code(exec_id) in (7, 8, 9)  # no name resolution and no route: never 0
        finally:
            sd.remove(cid)
    finally:
        sd.remove_network(net["name"])
    assert sd.list_networks({"aether.workspace": wid}) == []
