"""Live sandbox checks through docker-socket-proxy (M3 AC 2, inspection half; doc 13 TH3/TH4).

Run with DOCKER_HOST pointing at the proxy and the sandbox images built:
    docker compose -f infra/compose/docker-compose.yml up -d docker-socket-proxy  (or the CI service)
    DOCKER_HOST=tcp://127.0.0.1:23750 uv run pytest services/executor -m docker
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any

import docker
import httpx
import pytest
from aether_contracts import ExecutionProfile
from aether_executor.artifacts import ArtifactStore
from aether_executor.command_policy import Decision
from aether_executor.docker_client import SandboxDocker
from aether_executor.egress import EgressClient
from aether_executor.errors import PolicyDenied, Upstream
from aether_executor.sandbox import SandboxManager
from aether_executor.sandbox_spec import build_spec
from aether_executor.storage import Storage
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


# --- M3b: the sandbox manager end to end (doc 14 §2 exec, network and sandbox rows) ---

EGRESS_URL = os.environ.get("EGRESS_TEST_ADMIN_URL")
EGRESS_TOKEN = os.environ.get("EGRESS_TEST_ADMIN_TOKEN", "")
EGRESS_CONTAINER = os.environ.get("EGRESS_TEST_CONTAINER")
NODE_PROFILE = ExecutionProfile.model_validate(
    {"sandboxImage": "node", "install": {"argv": ["npm", "ci"]}, "suites": {}}
)


@pytest.fixture
async def live(
    client: docker.DockerClient, volume: str, tmp_path: Path
) -> AsyncIterator[tuple[SandboxManager, str, str, httpx.AsyncClient | None]]:
    storage = Storage(tmp_path / "data")
    storage.ensure_layout()
    http = httpx.AsyncClient(base_url=EGRESS_URL, timeout=10) if EGRESS_URL else None
    egress = EgressClient(http, EGRESS_TOKEN) if http else None
    sd = SandboxDocker(client, allowed_images={IMAGE}, data_volume=volume)
    m = SandboxManager(
        sd,
        storage,
        ArtifactStore(storage),
        egress,
        images={"node": IMAGE},
        data_volume=volume,
        proxy_container=EGRESS_CONTAINER if egress else None,
    )
    wid, project = new_id(), new_id()
    seed_workspace(client, volume, wid)
    seed_caches(client, volume, project)
    yield m, wid, project, http
    await m.remove_workspace(wid)
    if http:
        await http.aclose()


def needs_egress() -> None:
    if not (EGRESS_URL and EGRESS_CONTAINER):
        pytest.skip("set EGRESS_TEST_ADMIN_URL, EGRESS_TEST_ADMIN_TOKEN and EGRESS_TEST_CONTAINER (an egress proxy)")


async def mexec(
    m: SandboxManager, wid: str, project: str, argv: list[str], phase: str = "test", timeout_s: int = 60
) -> Any:
    return await m.run(
        wid,
        RUN_ID,
        Decision(argv=argv, timeout_s=timeout_s, shell_text=None),
        phase=phase,
        cwd=None,
        profile=NODE_PROFILE,
        project_id=project,
    )


RUN_ID = "0193f2c1-7b2a-7cc0-8f00-0000000000f1"


async def test_install_allowlisted_registry_reachable(live: Any) -> None:
    needs_egress()
    m, wid, project, _ = live
    result = await mexec(m, wid, project, ["npm", "view", "is-number@7.0.0", "version"], phase="install", timeout_s=120)
    assert result.exit_code == 0, result.stderr
    assert result.stdout.strip() == "7.0.0"
    assert result.egress.allowed == ["registry.npmjs.org"]
    assert result.artifacts.egress
    assert [n["Name"] for n in m.docker.list_networks({"aether.workspace": wid})] == []


async def test_install_non_allowlisted_denied_and_logged(live: Any) -> None:
    needs_egress()
    m, wid, project, _ = live
    argv = ["npm", "view", "--registry=https://example.com/", "is-number", "version", "--fetch-retries=0"]
    result = await mexec(m, wid, project, argv, phase="install", timeout_s=120)
    assert result.exit_code != 0
    assert "example.com" in result.egress.denied
    log = m.artifacts.path(result.artifacts.egress)
    assert log is not None
    entries = json.loads(log.read_bytes())["connections"]
    assert {"host": "example.com", "allowed": False, "reason": "not-allowlisted"}.items() <= next(
        e for e in entries if e["host"] == "example.com"
    ).items()


async def test_test_phase_has_no_network(live: Any) -> None:
    m, wid, project, _ = live
    probe = "fetch('https://registry.npmjs.org/').then(()=>process.exit(0),()=>process.exit(7))"
    result = await mexec(m, wid, project, ["node", "-e", probe])
    assert result.exit_code == 7


async def test_hostile_sandbox_rows(live: Any) -> None:
    m, wid, project, _ = live
    write = await mexec(m, wid, project, ["sh", "-c", "touch /etc/x"])
    assert write.exit_code != 0
    mount = await mexec(m, wid, project, ["mount", "-t", "tmpfs", "none", "/mnt"])
    assert mount.exit_code != 0
    ulimit = await mexec(m, wid, project, ["sh", "-c", "ulimit -n 100000"])
    assert ulimit.exit_code != 0
    pids = await mexec(m, wid, project, ["cat", "/sys/fs/cgroup/pids.max"])
    assert pids.stdout.strip() == "512"
    bomb = await mexec(m, wid, project, ["sh", "-c", "while true; do sleep 60 & done"], timeout_s=30)
    assert bomb.exit_code != 0 and "Cannot fork" in bomb.stderr  # stopped by the pids limit, not by the timeout
    await m.remove_run(RUN_ID)  # the saturated container goes; the next exec gets a fresh one
    after = await mexec(m, wid, project, ["node", "-e", "process.stdout.write('alive')"])
    assert after.stdout == "alive"
    oom = await mexec(
        m, wid, project, ["node", "-e", "const a=[];for(;;)a.push(Buffer.alloc(256*1024*1024,1))"], timeout_s=120
    )
    assert oom.exit_code == 137  # killed by the 4 GiB memory limit
    assert (await mexec(m, wid, project, ["node", "-e", "process.exit(0)"])).exit_code == 0


async def test_timeout_and_output_cap_live(live: Any) -> None:
    m, wid, project, _ = live
    slow = await mexec(m, wid, project, ["node", "-e", "setTimeout(()=>{}, 60000)"], timeout_s=2)
    assert (slow.timed_out, slow.exit_code) == (True, 124)
    assert slow.duration_ms < 2000 + 15000
    assert m.docker.list_managed({"aether.workspace": wid}) == []  # killed with its container
    flood = await mexec(m, wid, project, ["node", "-e", "process.stdout.write('x'.repeat(3*1024*1024))"])
    assert flood.truncated and len(flood.stdout) == 2 * 1024 * 1024
    path = m.artifacts.path(flood.artifacts.stdout)
    assert path is not None and path.stat().st_size == 3 * 1024 * 1024


async def test_command_that_closes_its_output_is_stopped_live(live: Any) -> None:
    """I1 against a real daemon: a process that closes stdout/stderr and keeps running must not outlive the call.
    Observed (Docker 2026-12-22, through docker-socket-proxy): the attach stream stays open until the process exits,
    so it ends at its timeout; if a daemon ended the stream at stdio EOF instead, the missing exit code removes the
    container (Upstream). Either way nothing is left running."""
    m, wid, project, _ = live
    detach = "const fs=require('fs');fs.closeSync(1);fs.closeSync(2);setInterval(()=>{},1000)"
    started = time.monotonic()
    try:
        result = await mexec(m, wid, project, ["node", "-e", detach], timeout_s=3)
        assert (result.timed_out, result.exit_code) == (True, 124)
    except Upstream:
        pass
    assert time.monotonic() - started < 3 + 15
    assert m.docker.list_managed({"aether.workspace": wid}) == []
    after = await mexec(m, wid, project, ["node", "-e", "console.log('fresh')"])
    assert (after.exit_code, after.stdout) == (0, "fresh\n")


# --- M3c: host-side git and signed evidence against a real daemon (M3 AC 4-6) ---

PACKAGE_JSON = '{"name":"live","version":"1.0.0","scripts":{"test":"node --test"}}\n'
PASSING_TEST = "const test = require('node:test');\ntest('adds', () => { if (1 + 1 !== 2) throw new Error('no'); });\n"
SUITE_PROFILE = ExecutionProfile.model_validate({"sandboxImage": "node", "suites": {"unit": {"argv": ["npm", "test"]}}})


def seed_volume_files(client: docker.DockerClient, volume: str, workspace_id: str) -> None:
    """Test setup only: the sandbox side of the worktree. Host-side git here works on host storage, which a
    native test cannot share with a Docker volume; the compose live check runs both on one volume."""
    root = f"/d/workspaces/{workspace_id}"
    script = (
        f"mkdir -p {root}/test && printf '%s' \"$PKG\" > {root}/package.json"
        f" && printf '%s' \"$TEST\" > {root}/test/a.test.js && chown -R 10001:10001 {root}"
    )
    client.containers.run(
        IMAGE,
        ["sh", "-c", script],
        user="0",
        environment={"PKG": PACKAGE_JSON, "TEST": PASSING_TEST},
        volumes={volume: {"bind": "/d", "mode": "rw"}},
        remove=True,
    )


async def test_commit_and_suite_live(live: Any, client: docker.DockerClient, volume: str, tmp_path: Path) -> None:
    import shutil

    from aether_contracts import WorkspaceProvisionRequest
    from aether_executor.command_policy import check
    from aether_executor.evidence import run_suite_record, sign
    from aether_executor.git import Git
    from aether_executor.workspace_git import WorkspaceGit
    from aether_executor.workspaces import Workspaces
    from executor_fixtures import git, seed_source

    m, wid, project, _ = live
    # The sandbox has no git, and the policy refuses it before any container is touched.
    probe = await mexec(m, wid, project, ["sh", "-c", "command -v git || echo no-git"])
    assert probe.stdout.strip() == "no-git"
    with pytest.raises(PolicyDenied):
        check(["git", "status"], "test", SUITE_PROFILE, {}, None)

    storage = m.storage
    url = seed_source(storage, "live", {"package.json": PACKAGE_JSON, "test/a.test.js": PASSING_TEST})
    workspaces = Workspaces(storage, Git(storage))
    request = {
        "workspaceId": wid,
        "repositoryId": project,
        "projectId": project,
        "cloneUrl": url,
        "baseRef": "main",
        "branch": f"aether/hn-1-{wid[:8]}",
        "mode": "write",
        "executionProfile": SUITE_PROFILE.model_dump(by_alias=True, exclude_none=True),
        "taskKey": "HN-1",
    }
    await workspaces.provision(WorkspaceProvisionRequest.model_validate(request))
    g = WorkspaceGit(storage, Git(storage), workspaces, gitleaks=shutil.which("gitleaks"))
    tree = storage.workspace(wid)

    (tree / "notes.md").write_text("live\n", encoding="utf-8")
    agent = "backend-developer@1.0.0"
    await g.commit(wid, message="docs: notes", paths=None, task="HN-1", run_id=RUN_ID, agent=agent)
    body = git(*g.tree_args(wid), "log", "-1", "--format=%B")
    assert f"Aether-Task: HN-1\nAether-Run: {RUN_ID}\nAether-Agent: {agent}" in body

    (tree / "config.js").write_text("module.exports = 'ghp_" + "A1b2C3d4" * 4 + "Zz9Y';\n", encoding="utf-8")
    with pytest.raises(PolicyDenied) as denied:
        await g.commit(wid, message="feat: config", paths=None, task="HN-1", run_id=RUN_ID, agent=agent)
    assert denied.value.reason == "SECRET_DETECTED"
    (tree / "config.js").unlink()

    seed_volume_files(client, volume, wid)
    key = b"live-evidence-key"
    record = await run_suite_record(
        git=g,
        sandbox=m,
        artifacts=m.artifacts,
        workspace_id=wid,
        run_id=RUN_ID,
        suite_name="unit",
        suite=SUITE_PROFILE.suites["unit"],
        profile=SUITE_PROFILE,
        base=workspaces.base_of(wid),
        project_id=project,
        key=key,
    )
    flags = (record["exitCode"], record["timedOut"], record["dirty"], record["scriptsChanged"])
    assert flags == (0, False, False, False)
    assert record["headSha"] == await g.head(wid)
    assert record["sandboxImage"] == IMAGE
    assert record["executorSignature"] == sign(key, record)
    stdout = m.artifacts.path(record["artifacts"]["stdout"]["sha256"])
    assert stdout is not None and b"pass 1" in stdout.read_bytes()


# --- M3d: admission, restart recovery and fresh suites (doc 11 §9, §10; M3 AC 8) ---------------------------------


def managed(client: docker.DockerClient, **labels: str) -> list[Any]:
    filters = ["aether.managed=true", *(f"{k}={v}" for k, v in labels.items())]
    return list(client.containers.list(all=True, filters={"label": filters}))


def sibling(m: SandboxManager, **kw: Any) -> SandboxManager:
    """Another manager on the same Docker and volume (a restarted executor, or one with other limits)."""
    return SandboxManager(
        m.docker,
        m.storage,
        m.artifacts,
        m.egress,
        images=m.images,
        data_volume=m.data_volume,
        proxy_container=m.proxy_container,
        **kw,
    )


async def test_admission_live(live: Any, client: docker.DockerClient, volume: str) -> None:
    import asyncio

    from aether_executor.errors import SandboxBusy

    m0, wid_a, project, _ = live
    m = sibling(m0, max_per_project=1)
    wid_b = new_id()
    seed_workspace(client, volume, wid_b)
    try:
        hold = asyncio.create_task(mexec(m, wid_a, project, ["node", "-e", "setTimeout(() => {}, 4000)"]))
        deadline = time.monotonic() + 30
        while not any(c.status == "running" for c in managed(client, **{"aether.workspace": wid_a})):
            assert time.monotonic() < deadline
            await asyncio.sleep(0.2)
        await asyncio.sleep(0.5)  # the exec has started: the container is busy
        with pytest.raises(SandboxBusy):
            await mexec(m, wid_b, project, ["true"])
        assert (await hold).exit_code == 0
        assert (await mexec(m, wid_b, project, ["true"])).exit_code == 0  # A is idle now: evicted to admit B
        assert managed(client, **{"aether.workspace": wid_a}) == []
        assert len(managed(client, **{"aether.workspace": wid_b})) == 1
    finally:
        await m.remove_workspace(wid_b)
        await m.remove_workspace(wid_a)


async def test_executor_restart_sweeps_orphans_live(live: Any, client: docker.DockerClient) -> None:
    from aether_executor.git import Git
    from aether_executor.reconcile import Reconciler
    from aether_executor.workspace_git import WorkspaceGit
    from aether_executor.workspaces import Workspaces

    m, wid, project, _ = live
    if managed(client):
        pytest.skip("other aether sandboxes exist on this Docker daemon: a startup sweep would remove them")
    assert (await mexec(m, wid, project, ["true"])).exit_code == 0
    assert len(managed(client, **{"aether.workspace": wid})) == 1  # left behind by the "crashed" executor
    restarted = sibling(m)
    git = Git(m.storage)
    workspaces = Workspaces(m.storage, git)

    def unreachable(_: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("control plane down")

    cp = httpx.AsyncClient(base_url="http://cp", transport=httpx.MockTransport(unreachable))
    wg = WorkspaceGit(m.storage, git, workspaces)
    reconciler = Reconciler(m.storage, git, workspaces, wg, restarted, cp, "token", "executor-live")
    assert await reconciler.run(startup=True) is None  # no control plane: only the container sweep happened
    assert managed(client) == []
    assert (await mexec(restarted, wid, project, ["true"])).exit_code == 0  # and the workspace works again
    await cp.aclose()


async def test_killed_container_recovered_live(live: Any, client: docker.DockerClient) -> None:
    """A Docker daemon restart stops every sandbox (no restart policy): the reaper removes stopped ones at once and
    the next exec recreates the run's container."""
    m, wid, project, _ = live
    assert (await mexec(m, wid, project, ["true"])).exit_code == 0
    [c] = managed(client, **{"aether.workspace": wid})
    c.kill()
    c.wait(timeout=30)  # stopped, as after a daemon restart
    await m.reap_idle()
    assert managed(client, **{"aether.workspace": wid}) == []
    assert (await mexec(m, wid, project, ["node", "-e", "process.exit(0)"])).exit_code == 0
    [again] = managed(client, **{"aether.workspace": wid})
    assert again.id != c.id


FRESH_PROFILE = ExecutionProfile.model_validate(
    {
        "sandboxImage": "node",
        "install": {"argv": ["npm", "install", "--no-audit", "--no-fund"]},
        "suites": {"unit": {"argv": ["npm", "test"]}},
    }
)
TAMPER_CHECK = (
    "const test = require('node:test');\n"
    "const fs = require('node:fs');\n"
    "test('no tampered module', () => {\n"
    "  if (fs.existsSync('node_modules/tampered.js')) throw new Error('tampered');\n"
    "});\n"
)


async def test_fresh_suite_live(live: Any, client: docker.DockerClient, volume: str) -> None:
    """I3: a gitignored file planted before the suite (node_modules/tampered.js) is gone when the suite runs, the
    install ran through the egress proxy, and the signed record says freshInstall."""
    from aether_contracts import WorkspaceProvisionRequest
    from aether_executor.evidence import run_suite_record, sign
    from aether_executor.git import Git
    from aether_executor.workspace_git import WorkspaceGit
    from aether_executor.workspaces import Workspaces
    from executor_fixtures import seed_source

    needs_egress()
    m, wid, project, _ = live
    storage = m.storage
    files = {"package.json": PACKAGE_JSON, "test/a.test.js": TAMPER_CHECK, ".gitignore": "node_modules/\n"}
    url = seed_source(storage, "fresh", files)
    workspaces = Workspaces(storage, Git(storage))
    request = {
        "workspaceId": wid,
        "repositoryId": project,
        "projectId": project,
        "cloneUrl": url,
        "baseRef": "main",
        "branch": f"aether/hn-2-{wid[:8]}",
        "mode": "write",
        "executionProfile": FRESH_PROFILE.model_dump(by_alias=True, exclude_none=True),
    }
    await workspaces.provision(WorkspaceProvisionRequest.model_validate(request))
    g = WorkspaceGit(storage, Git(storage), workspaces)
    (storage.workspace(wid) / "node_modules").mkdir()  # the host tree tells what is ignored
    (storage.workspace(wid) / "node_modules" / "tampered.js").write_bytes(b"module.exports = 1;\n")
    # The sandbox side (the volume): the same files, plus the planted module.
    root = f"/d/workspaces/{wid}"
    script = (
        f"mkdir -p {root}/test {root}/node_modules && printf '%s' \"$PKG\" > {root}/package.json"
        f" && printf '%s' \"$TEST\" > {root}/test/a.test.js"
        f" && echo 'module.exports = 1;' > {root}/node_modules/tampered.js"
        f" && chown -R 10001:10001 {root}"
    )
    client.containers.run(
        IMAGE,
        ["sh", "-c", script],
        user="0",
        environment={"PKG": PACKAGE_JSON, "TEST": TAMPER_CHECK},
        volumes={volume: {"bind": "/d", "mode": "rw"}},
        remove=True,
    )
    unfresh = await run_suite_record(
        git=g,
        sandbox=m,
        artifacts=m.artifacts,
        workspace_id=wid,
        run_id=RUN_ID,
        suite_name="unit",
        suite=FRESH_PROFILE.suites["unit"],
        profile=FRESH_PROFILE,
        base=workspaces.base_of(wid),
        project_id=project,
        key=b"k",
        fresh=False,
    )
    assert unfresh["exitCode"] != 0 and unfresh["freshInstall"] is False  # the planted module fails the check
    record = await run_suite_record(
        git=g,
        sandbox=m,
        artifacts=m.artifacts,
        workspace_id=wid,
        run_id=RUN_ID,
        suite_name="unit",
        suite=FRESH_PROFILE.suites["unit"],
        profile=FRESH_PROFILE,
        base=workspaces.base_of(wid),
        project_id=project,
        key=b"k",
    )
    assert (record["exitCode"], record["freshInstall"]) == (0, True)
    assert record["executorSignature"] == sign(b"k", record)
    assert (
        read_volume(client, volume, f"test -e {root}/node_modules/tampered.js && echo present || echo gone") == "gone"
    )
