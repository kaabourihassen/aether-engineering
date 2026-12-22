"""Per-run sandbox lifecycle, exec limits and the install phase (doc 11 §3, §6, §7, §10), against a fake Docker."""

from __future__ import annotations

import asyncio
import itertools
import json
import threading
import time
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from aether_contracts import ExecutionProfile
from aether_executor.artifacts import ArtifactStore
from aether_executor.command_policy import Decision
from aether_executor.errors import Upstream
from aether_executor.sandbox import DEFAULT_ALLOW, SandboxManager
from aether_executor.sandbox_spec import validate_network, validate_spec
from aether_executor.storage import Storage
from executor_fixtures import new_id

IMAGE = "aether/sandbox-node:0.1.0"
VOLUME = "aether-data"
PROXY = "aether-egress-proxy-1"
PROFILE = ExecutionProfile.model_validate(
    {
        "sandboxImage": "node",
        "install": {"argv": ["npm", "ci"]},
        "suites": {"unit": {"argv": ["npm", "test"]}},
        "egressAllowlist": ["npm.pkg.github.com"],
    }
)

Script = Callable[[list[str]], tuple[list[tuple[bytes | None, bytes | None]], int]]


class FakeDocker:
    """Records calls; containers and networks live in dicts. exec output comes from `script`."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, Any]] = []
        self.containers: dict[str, dict[str, Any]] = {}
        self.networks: dict[str, dict[str, Any]] = {}
        self.execs: dict[str, int | None] = {}
        self.ids = itertools.count(1)
        self.script: Script = lambda argv: ([(b"ok\n", None)], 0)
        self.removed = threading.Event()
        self.block_exec = False

    def create(self, spec: dict[str, Any]) -> str:
        validate_spec(spec, allowed_images={IMAGE}, data_volume=VOLUME)
        cid = f"c{next(self.ids)}"
        self.containers[cid] = {"Id": cid, "State": "created", "Labels": dict(spec["labels"]), "spec": spec}
        self.calls.append(("create", spec["labels"]["aether.kind"]))
        return cid

    def start(self, cid: str) -> None:
        self.containers[cid]["State"] = "running"
        self.calls.append(("start", cid))

    def remove(self, cid: str) -> None:
        self.calls.append(("remove", cid))
        self.containers.pop(cid, None)
        self.removed.set()

    def state(self, cid: str) -> str | None:
        c = self.containers.get(cid)
        return c["State"] if c else None

    def pause(self, cid: str) -> None:
        self.calls.append(("pause", cid))
        self.containers[cid]["State"] = "paused"

    def unpause(self, cid: str) -> None:
        self.calls.append(("unpause", cid))
        self.containers[cid]["State"] = "running"

    def list_managed(self, labels: dict[str, str] | None = None) -> list[dict[str, Any]]:
        return [
            {"Id": c["Id"], "State": c["State"], "Labels": c["Labels"]}
            for c in self.containers.values()
            if all(c["Labels"].get(k) == v for k, v in (labels or {}).items())
        ]

    def exec_stream(self, cid: str, argv: list[str], *, workdir: str) -> tuple[str, Iterator[Any]]:
        assert self.containers[cid]["State"] == "running", "exec into a container that is not running"
        self.calls.append(("exec", (cid, argv, workdir)))
        exec_id = f"e{next(self.ids)}"
        if self.block_exec:
            self.removed.clear()

            def blocking() -> Iterator[Any]:
                yield (b"started\n", None)
                self.removed.wait(10)

            self.execs[exec_id] = None
            return exec_id, blocking()
        chunks, code = self.script(argv)
        self.execs[exec_id] = code
        return exec_id, iter(chunks)

    def exec_exit_code(self, exec_id: str) -> int | None:
        return self.execs[exec_id]

    def create_network(self, spec: dict[str, Any]) -> str:
        validate_network(spec)
        self.networks[spec["name"]] = {"Name": spec["name"], "Labels": spec["labels"], "members": set()}
        self.calls.append(("create_network", spec["name"]))
        return spec["name"]

    def remove_network(self, name: str) -> None:
        assert not self.networks.get(name, {}).get("members"), "network still has members"
        self.networks.pop(name, None)
        self.calls.append(("remove_network", name))

    def list_networks(self, labels: dict[str, str] | None = None) -> list[dict[str, Any]]:
        return [
            {"Name": n["Name"], "Labels": n["Labels"]}
            for n in self.networks.values()
            if all(n["Labels"].get(k) == v for k, v in (labels or {}).items())
        ]

    def network_subnet(self, name: str) -> str:
        return "172.30.0.0/16"

    def connect_network(self, network: str, container: str, aliases: list[str]) -> None:
        self.networks[network]["members"].add(container)
        self.calls.append(("connect", (network, container, tuple(aliases))))

    def disconnect_network(self, network: str, container: str) -> None:
        if network in self.networks:
            self.networks[network]["members"].discard(container)
        self.calls.append(("disconnect", (network, container)))


class FakeEgress:
    def __init__(self) -> None:
        self.opened: list[tuple[str, str, list[str]]] = []
        self.closed: list[str] = []
        self.log: dict[str, Any] = {
            "connections": [
                {"host": "registry.npmjs.org", "port": 443, "allowed": True, "reason": "allowed"},
                {"host": "registry.npmjs.org", "port": 443, "allowed": True, "reason": "allowed"},
                {"host": "evil.example", "port": 443, "allowed": False, "reason": "not-allowlisted"},
            ],
            "dropped": 0,
        }

    async def open(self, sid: str, subnet: str, allow: list[str]) -> None:
        self.opened.append((sid, subnet, allow))

    async def close(self, sid: str) -> dict[str, Any]:
        self.closed.append(sid)
        return self.log


def manager(storage: Storage, docker: FakeDocker, egress: FakeEgress | None = None, **kw: Any) -> SandboxManager:
    return SandboxManager(
        docker,  # type: ignore[arg-type]
        storage,
        ArtifactStore(storage),
        egress,  # type: ignore[arg-type]
        images={"node": IMAGE},
        data_volume=VOLUME,
        proxy_container=PROXY if egress else None,
        **kw,
    )


def decision(argv: list[str], timeout_s: int = 60) -> Decision:
    return Decision(argv=argv, timeout_s=timeout_s, shell_text=None)


async def run(m: SandboxManager, wid: str, run_id: str, argv: list[str], phase: str = "test", **kw: Any) -> Any:
    return await m.run(
        wid,
        run_id,
        decision(argv, kw.pop("timeout_s", 60)),
        phase=phase,
        cwd=kw.pop("cwd", None),
        profile=PROFILE,
        project_id=kw.pop("project_id", PRJ),
    )


PRJ = "0193f2c1-7b2a-7cc0-8f00-0000000000b1"


async def test_exec_creates_run_container_once_and_reuses(storage: Storage) -> None:
    d = FakeDocker()
    m = manager(storage, d)
    wid, rid = new_id(), new_id()
    r1 = await run(m, wid, rid, ["npm", "test"])
    r2 = await run(m, wid, rid, ["node", "x.js"], cwd="src")
    assert [c for c in d.calls if c[0] == "create"] == [("create", "run")]
    execs = [c[1] for c in d.calls if c[0] == "exec"]
    assert execs[0][2] == "/workspace" and execs[1][2] == "/workspace/src"
    assert (r1.exit_code, r1.stdout, r1.timed_out, r1.truncated) == (0, "ok\n", False, False)
    assert r1.command_run_id != r2.command_run_id
    [c] = d.containers.values()
    assert c["spec"]["network_mode"] == "none"
    assert c["Labels"]["aether.run"] == rid
    assert c["spec"]["command"] == ["sleep", "infinity"]


async def test_other_run_container_replaced(storage: Storage) -> None:
    d = FakeDocker()
    m = manager(storage, d)
    wid = new_id()
    await run(m, wid, new_id(), ["npm", "test"])
    first = next(iter(d.containers))
    second_run = new_id()
    await run(m, wid, second_run, ["npm", "test"])
    assert first not in d.containers
    [c] = d.containers.values()
    assert c["Labels"]["aether.run"] == second_run


async def test_dead_container_recreated(storage: Storage) -> None:
    d = FakeDocker()
    m = manager(storage, d)
    wid, rid = new_id(), new_id()
    await run(m, wid, rid, ["npm", "test"])
    first = next(iter(d.containers))
    d.containers[first]["State"] = "exited"
    await run(m, wid, rid, ["npm", "test"])
    assert first not in d.containers
    assert len(d.containers) == 1


async def test_timeout_kills_container_and_reports(storage: Storage) -> None:
    d = FakeDocker()
    d.block_exec = True
    m = manager(storage, d)
    wid, rid = new_id(), new_id()
    started = time.monotonic()
    result = await run(m, wid, rid, ["node", "spin.js"], timeout_s=1)
    assert time.monotonic() - started < 1 + 15
    assert (result.timed_out, result.exit_code) == (True, 124)
    assert result.stdout == "started\n"
    assert d.containers == {}  # the container was killed with the command


async def test_output_stored_as_artifacts_redacted_and_truncated(storage: Storage) -> None:
    d = FakeDocker()
    token = b"ghp_" + b"a" * 36
    d.script = lambda argv: ([(b"x" * (3 * 1024 * 1024), None), (b"\n" + token, b"warn " + token)], 1)
    m = manager(storage, d)
    result = await run(m, new_id(), new_id(), ["npm", "test"])
    assert result.exit_code == 1
    assert result.truncated is True
    assert len(result.stdout) == 2 * 1024 * 1024
    assert result.stderr == "warn [REDACTED]"
    store = ArtifactStore(storage)
    out = store.path(result.artifacts.stdout)
    err = store.path(result.artifacts.stderr)
    assert out is not None and err is not None
    assert out.stat().st_size == 3 * 1024 * 1024 + len(b"\n[REDACTED]")
    assert token not in out.read_bytes()
    assert err.read_bytes() == b"warn [REDACTED]"


async def test_exec_error_when_the_container_dies(storage: Storage) -> None:
    d = FakeDocker()
    d.script = lambda argv: ([(b"partial", None)], None)  # type: ignore[assignment,return-value]
    m = manager(storage, d)
    with pytest.raises(Upstream):
        await run(m, new_id(), new_id(), ["npm", "test"])


async def test_install_uses_network_session_and_cleans_up(storage: Storage) -> None:
    d = FakeDocker()
    e = FakeEgress()
    m = manager(storage, d, e)
    wid, rid = new_id(), new_id()
    result = await run(m, wid, rid, ["npm", "ci"], phase="install")
    net = f"aether-sandbox-{wid}"
    order = [c[0] for c in d.calls]
    assert order[:4] == ["create_network", "connect", "create", "start"]
    assert ("connect", (net, PROXY, ("egress-proxy",))) in d.calls
    [(sid, subnet, allow)] = e.opened
    assert sid == str(result.command_run_id)
    assert subnet == "172.30.0.0/16"
    assert allow == sorted({*DEFAULT_ALLOW, "npm.pkg.github.com"})
    assert e.closed == [sid]
    assert d.containers == {} and d.networks == {}
    assert order[-3:] == ["remove", "disconnect", "remove_network"]
    install_spec = next(c for c in d.calls if c == ("create", "install"))
    assert install_spec
    assert result.egress is not None
    assert (result.egress.allowed, result.egress.denied) == (["registry.npmjs.org"], ["evil.example"])
    assert result.artifacts.egress is not None
    log = ArtifactStore(storage).path(result.artifacts.egress)
    assert log is not None and json.loads(log.read_bytes())["connections"][2]["host"] == "evil.example"
    for kind in ("npm", "pip", "uv"):
        assert (storage.root / "caches" / PRJ / kind).is_dir()


async def test_install_cleans_up_when_exec_fails(storage: Storage) -> None:
    d = FakeDocker()
    e = FakeEgress()
    d.script = lambda argv: ([], None)  # type: ignore[assignment,return-value]
    m = manager(storage, d, e)
    with pytest.raises(Upstream):
        await run(m, new_id(), new_id(), ["npm", "ci"], phase="install")
    assert d.containers == {} and d.networks == {}
    assert len(e.closed) == 1


async def test_install_removes_leftovers_of_a_crashed_install(storage: Storage) -> None:
    d = FakeDocker()
    e = FakeEgress()
    m = manager(storage, d, e)
    wid = new_id()
    d.create_network(
        {
            "name": f"aether-sandbox-{wid}",
            "driver": "bridge",
            "internal": True,
            "labels": {"aether.workspace": wid, "aether.managed": "true"},
        }
    )
    d.connect_network(f"aether-sandbox-{wid}", PROXY, ["egress-proxy"])
    await run(m, wid, new_id(), ["npm", "ci"], phase="install")
    assert d.networks == {}


async def test_install_without_proxy_is_upstream_error(storage: Storage) -> None:
    m = manager(storage, FakeDocker())
    with pytest.raises(Upstream, match="egress proxy"):
        await run(m, new_id(), new_id(), ["npm", "ci"], phase="install")


async def test_paused_pauses_and_unpauses_on_error(storage: Storage) -> None:
    d = FakeDocker()
    m = manager(storage, d)
    wid = new_id()
    await run(m, wid, new_id(), ["npm", "test"])
    cid = next(iter(d.containers))
    with pytest.raises(RuntimeError):
        async with m.paused(wid):
            assert d.containers[cid]["State"] == "paused"
            raise RuntimeError("git apply failed")
    assert d.containers[cid]["State"] == "running"
    async with m.paused(new_id()):  # nothing running there: a no-op
        pass


async def test_revoked_run_containers_removed(storage: Storage) -> None:
    d = FakeDocker()
    m = manager(storage, d)
    rid = new_id()
    await run(m, new_id(), rid, ["npm", "test"])
    await run(m, new_id(), new_id(), ["npm", "test"])
    await m.remove_run(rid)
    assert [c["Labels"]["aether.run"] for c in d.containers.values()] != [rid]
    assert len(d.containers) == 1


async def test_teardown_removes_everything(storage: Storage) -> None:
    d = FakeDocker()
    m = manager(storage, d, FakeEgress())
    wid = new_id()
    await run(m, wid, new_id(), ["npm", "test"])
    d.create_network(
        {
            "name": f"aether-sandbox-{wid}",
            "driver": "bridge",
            "internal": True,
            "labels": {"aether.workspace": wid, "aether.managed": "true"},
        }
    )
    d.connect_network(f"aether-sandbox-{wid}", PROXY, ["egress-proxy"])
    other = new_id()
    await run(m, other, new_id(), ["npm", "test"])
    await m.remove_workspace(wid)
    assert [c["Labels"]["aether.workspace"] for c in d.containers.values()] == [other]
    assert d.networks == {}


async def test_reap_idle(storage: Storage) -> None:
    d = FakeDocker()
    clock = [1000.0]
    m = manager(storage, d, idle_seconds=900, clock=lambda: clock[0])
    await run(m, new_id(), new_id(), ["npm", "test"])
    await m.reap_idle()
    assert len(d.containers) == 1
    clock[0] += 901
    await m.reap_idle()
    assert d.containers == {}
    assert await m.running_count() == 0


async def test_concurrent_execs_on_one_workspace_share_the_container(storage: Storage) -> None:
    d = FakeDocker()
    m = manager(storage, d)
    wid, rid = new_id(), new_id()
    results = await asyncio.gather(*(run(m, wid, rid, ["npm", "test"]) for _ in range(5)))
    assert all(r.exit_code == 0 for r in results)
    assert [c for c in d.calls if c[0] == "create"] == [("create", "run")]
    assert await m.running_count() == 1


class HungDocker(FakeDocker):
    """Every exec hangs, and does not close its output, until its own container is removed."""

    def __init__(self) -> None:
        super().__init__()
        self.gone: dict[str, threading.Event] = {}

    def start(self, cid: str) -> None:
        super().start(cid)
        self.gone[cid] = threading.Event()

    def remove(self, cid: str) -> None:
        super().remove(cid)
        if cid in self.gone:
            self.gone[cid].set()

    def exec_stream(self, cid: str, argv: list[str], *, workdir: str) -> tuple[str, Iterator[Any]]:
        exec_id = f"e{next(self.ids)}"
        self.execs[exec_id] = None
        gone = self.gone[cid]

        def hang() -> Iterator[Any]:
            yield (b"started\n", None)
            gone.wait(60)

        return exec_id, hang()


async def test_more_hung_commands_than_pool_threads_all_time_out(storage: Storage) -> None:
    """C2: a command's output pump must not hold a default-pool thread, or hung commands starve the timeout kill."""
    from concurrent.futures import ThreadPoolExecutor

    loop = asyncio.get_running_loop()
    pool = ThreadPoolExecutor(max_workers=2)
    loop.set_default_executor(pool)
    d = HungDocker()
    m = manager(storage, d, capacity=4)
    results = await asyncio.wait_for(
        asyncio.gather(*(run(m, new_id(), new_id(), ["node", "spin.js"], timeout_s=1) for _ in range(4))), 30
    )
    assert [r.timed_out for r in results] == [True] * 4
    assert d.containers == {}


async def test_execs_beyond_capacity_wait_for_a_slot(storage: Storage) -> None:
    d = HungDocker()
    m = manager(storage, d, capacity=1)
    started = time.monotonic()
    results = await asyncio.wait_for(
        asyncio.gather(*(run(m, new_id(), new_id(), ["node", "spin.js"], timeout_s=1) for _ in range(2))), 30
    )
    assert [r.timed_out for r in results] == [True, True]
    assert time.monotonic() - started >= 2  # one at a time


async def test_command_that_closes_its_output_does_not_outlive_the_call(storage: Storage) -> None:
    """I1: the attach stream ends at stdio EOF, not at process exit. No exit code → the container goes."""
    d = FakeDocker()
    d.script = lambda argv: ([(b"bye", None)], None)  # type: ignore[assignment,return-value]
    m = manager(storage, d, exit_poll_s=0.05)
    with pytest.raises(Upstream):
        await run(m, new_id(), new_id(), ["node", "detach.js"])
    assert d.containers == {}


async def test_exit_code_that_arrives_late_is_used(storage: Storage) -> None:
    d = FakeDocker()
    reads = itertools.count()
    d.script = lambda argv: ([(b"ok", None)], 0)
    original = d.exec_exit_code
    d.exec_exit_code = lambda exec_id: None if next(reads) < 2 else original(exec_id)  # type: ignore[method-assign]
    m = manager(storage, d, exit_poll_s=1.0)
    result = await run(m, new_id(), new_id(), ["npm", "test"])
    assert result.exit_code == 0
    assert len(d.containers) == 1


async def test_revocation_during_container_creation_leaves_no_container(storage: Storage) -> None:
    """I2: remove_run must not miss a container that an exec of the run is creating."""
    d = FakeDocker()
    gate = threading.Event()
    creating = threading.Event()
    original = d.create

    def slow_create(spec: dict[str, Any]) -> str:
        creating.set()
        gate.wait(10)
        return original(spec)

    d.create = slow_create  # type: ignore[method-assign]
    m = manager(storage, d)
    wid, rid = new_id(), new_id()
    revoked = [False]
    exec_task = asyncio.ensure_future(
        m.run(
            wid,
            rid,
            decision(["npm", "test"]),
            phase="test",
            cwd=None,
            profile=PROFILE,
            project_id=PRJ,
            active=lambda: not revoked[0],
        )
    )
    await asyncio.to_thread(creating.wait, 10)
    revoked[0] = True
    removal = asyncio.ensure_future(m.remove_run(rid))
    await asyncio.sleep(0.1)
    gate.set()
    await asyncio.gather(exec_task, removal, return_exceptions=True)
    assert d.containers == {}


async def test_exec_of_a_revoked_run_creates_nothing(storage: Storage) -> None:
    from aether_executor.errors import RunNotActive

    d = FakeDocker()
    m = manager(storage, d)
    with pytest.raises(RunNotActive):
        await m.run(
            new_id(),
            new_id(),
            decision(["npm", "test"]),
            phase="test",
            cwd=None,
            profile=PROFILE,
            project_id=PRJ,
            active=lambda: False,
        )
    assert d.containers == {} and not [c for c in d.calls if c[0] == "create"]


async def test_exec_after_teardown_creates_nothing(storage: Storage) -> None:
    """I2: an exec queued behind remove_workspace must not start a container on a worktree being deleted."""
    from aether_executor.errors import NotFound

    d = FakeDocker()
    m = manager(storage, d, FakeEgress())
    wid = new_id()
    await m.remove_workspace(wid)
    with pytest.raises(NotFound):
        await run(m, wid, new_id(), ["npm", "test"])
    with pytest.raises(NotFound):
        await run(m, wid, new_id(), ["npm", "ci"], phase="install")
    assert d.containers == {} and d.networks == {}


async def test_reaper_sweeps_install_leftovers_of_a_crash(storage: Storage) -> None:
    """I4: an install container and network that no install in this process owns (executor crash) are removed."""
    from aether_executor.sandbox_spec import build_network_spec, build_spec

    d = FakeDocker()
    m = manager(storage, d, FakeEgress())
    orphan, live = new_id(), new_id()
    for wid in (orphan, live):
        net = build_network_spec(wid)
        d.create_network(net)
        d.connect_network(net["name"], PROXY, ["egress-proxy"])
        spec = build_spec(
            image_ref=IMAGE,
            workspace_id=wid,
            run_id=new_id(),
            project_id=PRJ,
            profile=PROFILE,
            data_volume=VOLUME,
            install=True,
            command=["sleep", "infinity"],
        )
        d.start(d.create(spec))
    m._installing.add(live)  # an install of this process is under way there
    await m.reap_idle()
    assert [c["Labels"]["aether.workspace"] for c in d.containers.values()] == [live]
    assert list(d.networks) == [f"aether-sandbox-{live}"]
