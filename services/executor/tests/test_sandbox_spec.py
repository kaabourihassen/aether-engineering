"""Sandbox container spec (doc 11 §4) and the create-spec validator (doc 13 TH3/TH4, doc 14 §2 hostile row
"executor create-spec with privileged/host mounts")."""

from __future__ import annotations

import copy
from collections.abc import Callable
from typing import Any

import pytest
from aether_contracts import ExecutionProfile
from aether_executor.errors import PolicyDenied
from aether_executor.sandbox_spec import build_spec, validate_spec

IMAGE = "aether/sandbox-node:0.1.0"
ALLOWED = {IMAGE}
VOLUME = "aether-data"
WS = "0193f2c1-7b2a-7cc0-8f00-0000000000d1"
RUN = "0193f2c1-7b2a-7cc0-8f00-0000000000d2"
PRJ = "0193f2c1-7b2a-7cc0-8f00-0000000000d3"
GIB = 1024**3


def profile(**over: Any) -> ExecutionProfile:
    return ExecutionProfile.model_validate(
        {"sandboxImage": "node", "suites": {"unit": {"argv": ["npm", "test"]}}, **over}
    )


def spec(**over: Any) -> dict[str, Any]:
    return build_spec(
        image_ref=IMAGE, workspace_id=WS, run_id=RUN, project_id=PRJ, profile=profile(**over), data_volume=VOLUME
    )


def test_built_spec_passes_and_carries_doc11_values() -> None:
    s = spec()
    validate_spec(s, allowed_images=ALLOWED, data_volume=VOLUME)
    assert s["image"] == IMAGE
    assert s["user"] == "10001:10001"
    assert s["read_only"] is True
    assert s["cap_drop"] == ["ALL"]
    assert "no-new-privileges:true" in s["security_opt"]
    assert s["pids_limit"] == 512
    assert s["mem_limit"] == 4 * GIB
    assert s["memswap_limit"] == 4 * GIB
    assert s["nano_cpus"] == 2_000_000_000
    assert s["tmpfs"] == {"/tmp": "size=1g,mode=1777", "/home/sandbox": "size=512m,uid=10001,gid=10001"}  # noqa: S108 (container path)
    assert s["ulimits"] == [{"Name": "nofile", "Soft": 4096, "Hard": 4096}]
    assert s["network_mode"] == "none"
    assert s["environment"] == {"CI": "true", "HOME": "/home/sandbox"}
    assert s["labels"] == {
        "aether.workspace": WS,
        "aether.run": RUN,
        "aether.project": PRJ,
        "aether.kind": "run",
        "aether.managed": "true",
    }
    assert s["init"] is True
    assert s["stop_timeout"] == 10
    assert s["working_dir"] == "/workspace"
    assert s["mounts"] == [
        {
            "Type": "volume",
            "Source": VOLUME,
            "Target": "/workspace",
            "ReadOnly": False,
            "VolumeOptions": {"NoCopy": True, "Subpath": f"workspaces/{WS}"},
        }
    ]
    assert "privileged" not in s or s["privileged"] is False


def test_profile_limits_only_lower() -> None:
    assert spec(limits={"memoryMb": 16384, "cpus": 8, "pidsLimit": 4096})["mem_limit"] == 4 * GIB
    lowered = spec(limits={"memoryMb": 1024, "cpus": 1, "pidsLimit": 128})
    assert (lowered["mem_limit"], lowered["memswap_limit"], lowered["nano_cpus"], lowered["pids_limit"]) == (
        GIB,
        GIB,
        1_000_000_000,
        128,
    )
    validate_spec(lowered, allowed_images=ALLOWED, data_volume=VOLUME)


def _set(key: str, value: Any) -> Callable[[dict[str, Any]], None]:
    return lambda s: s.__setitem__(key, value)


def _mount(**over: Any) -> Callable[[dict[str, Any]], None]:
    return lambda s: s["mounts"][0].update(over)


def _subpath(value: str) -> Callable[[dict[str, Any]], None]:
    return lambda s: s["mounts"][0]["VolumeOptions"].__setitem__("Subpath", value)


MUTATIONS: list[tuple[str, Callable[[dict[str, Any]], None], str]] = [
    ("privileged", _set("privileged", True), "privileged"),
    ("cap_add", _set("cap_add", ["SYS_ADMIN"]), "cap_add"),
    ("cap_drop partial", _set("cap_drop", ["NET_RAW"]), "cap_drop"),
    ("network host", _set("network_mode", "host"), "network_mode"),
    ("network container", _set("network_mode", "container:abc"), "network_mode"),
    ("network bridge", _set("network_mode", "bridge"), "network_mode"),
    ("pid host", _set("pid_mode", "host"), "pid_mode"),
    ("ipc host", _set("ipc_mode", "host"), "ipc_mode"),
    ("userns host", _set("userns_mode", "host"), "userns_mode"),
    ("devices", _set("devices", ["/dev/kvm:/dev/kvm"]), "devices"),
    ("bind volumes", _set("volumes", {"/": {"bind": "/host", "mode": "rw"}}), "volumes"),
    ("bind mount", _mount(Type="bind", Source="/"), "mounts"),
    ("other volume", _mount(Source="postgres-data"), "mounts"),
    ("subpath mirrors", _subpath("mirrors/x.git"), "mounts"),
    ("subpath traversal", _subpath("workspaces/../mirrors"), "mounts"),
    ("subpath absent", lambda s: s["mounts"][0].pop("VolumeOptions"), "mounts"),
    ("docker socket", _mount(Source="/var/run/docker.sock", Type="bind"), "docker.sock"),
    (
        "docker socket env",
        lambda s: s["environment"].__setitem__("DOCKER_HOST", "unix:///var/run/docker.sock"),
        "docker.sock",
    ),
    ("writable rootfs", _set("read_only", False), "read_only"),
    ("root user", _set("user", "0:0"), "user"),
    ("no user", lambda s: s.pop("user"), "user"),
    ("new privileges", _set("security_opt", []), "security_opt"),
    ("seccomp unconfined", lambda s: s["security_opt"].append("seccomp=unconfined"), "security_opt"),
    ("apparmor unconfined", lambda s: s["security_opt"].append("apparmor=unconfined"), "security_opt"),
    ("unknown image", _set("image", "ubuntu:latest"), "image"),
    ("secret env", lambda s: s["environment"].__setitem__("GITHUB_TOKEN", "x"), "environment"),
    ("memory over 16g", _set("mem_limit", 17 * GIB), "mem_limit"),
    ("no memory limit", lambda s: s.pop("mem_limit"), "mem_limit"),
    ("pids over 4096", _set("pids_limit", 5000), "pids_limit"),
    ("unlimited pids", _set("pids_limit", -1), "pids_limit"),
    ("sysctls", _set("sysctls", {"net.ipv4.ip_forward": "1"}), "sysctls"),
    ("volumes_from", _set("volumes_from", ["control-plane"]), "volumes_from"),
    ("tmpfs elsewhere", lambda s: s["tmpfs"].__setitem__("/etc", "size=1m"), "tmpfs"),
    ("runtime override", _set("runtime", "nvidia"), "runtime"),
]


@pytest.mark.parametrize(("mutate", "field"), [(m, f) for _, m, f in MUTATIONS], ids=[n for n, _, _ in MUTATIONS])
def test_validator_rejects(mutate: Callable[[dict[str, Any]], None], field: str) -> None:
    s = copy.deepcopy(spec())
    mutate(s)
    with pytest.raises(PolicyDenied) as exc:
        validate_spec(s, allowed_images=ALLOWED, data_volume=VOLUME)
    assert field in exc.value.detail


# --- M3b: install containers, networks, and mounts pinned to the spec's own labels (M-6) ---

OTHER = "0193f2c1-7b2a-7cc0-8f00-0000000000d9"


def install_spec() -> dict[str, Any]:
    return build_spec(
        image_ref=IMAGE,
        workspace_id=WS,
        run_id=RUN,
        project_id=PRJ,
        profile=profile(),
        data_volume=VOLUME,
        install=True,
        command=["sleep", "infinity"],
    )


def test_install_spec_has_proxy_env_caches_and_its_network() -> None:
    s = install_spec()
    validate_spec(s, allowed_images=ALLOWED, data_volume=VOLUME)
    assert s["network_mode"] == f"aether-sandbox-{WS}"
    assert s["environment"]["HTTPS_PROXY"] == "http://egress-proxy:3128"
    assert s["environment"]["HTTP_PROXY"] == "http://egress-proxy:3128"
    assert s["labels"]["aether.kind"] == "install"
    assert s["command"] == ["sleep", "infinity"]
    targets = {m["Target"]: m["VolumeOptions"]["Subpath"] for m in s["mounts"]}
    assert targets == {
        "/workspace": f"workspaces/{WS}",
        "/home/sandbox/.npm": f"caches/{PRJ}/npm",
        "/home/sandbox/.cache/pip": f"caches/{PRJ}/pip",
        "/home/sandbox/.cache/uv": f"caches/{PRJ}/uv",
    }
    assert spec()["labels"]["aether.kind"] == "run"


def _mount(target: str, subpath: str) -> dict[str, Any]:
    return {"Type": "volume", "Source": VOLUME, "Target": target, "VolumeOptions": {"NoCopy": True, "Subpath": subpath}}


PINNING: list[tuple[str, Callable[[dict[str, Any]], None]]] = [
    ("second workspace mount", lambda s: s["mounts"].append(_mount("/workspace", f"workspaces/{OTHER}"))),
    ("workspace of another wid", lambda s: s["mounts"].__setitem__(0, _mount("/workspace", f"workspaces/{OTHER}"))),
    ("workspace subpath elsewhere", lambda s: s["mounts"].__setitem__(0, _mount("/src", f"workspaces/{WS}"))),
    ("cache of another project", lambda s: s["mounts"].append(_mount("/home/sandbox/.npm", f"caches/{OTHER}/npm"))),
    ("cache at an odd target", lambda s: s["mounts"].append(_mount("/opt/cache", f"caches/{PRJ}/npm"))),
    ("cache target/kind mismatch", lambda s: s["mounts"].append(_mount("/home/sandbox/.npm", f"caches/{PRJ}/pip"))),
    ("unknown cache kind", lambda s: s["mounts"].append(_mount("/home/sandbox/.npm", f"caches/{PRJ}/cargo"))),
    (
        "duplicate target",
        lambda s: s["mounts"].extend(
            [_mount("/home/sandbox/.npm", f"caches/{PRJ}/npm"), _mount("/home/sandbox/.npm", f"caches/{PRJ}/npm")]
        ),
    ),
    ("missing workspace label", lambda s: s["labels"].pop("aether.workspace")),
    ("missing project label", lambda s: s["labels"].pop("aether.project")),
    ("another workspace's network", lambda s: s.__setitem__("network_mode", f"aether-sandbox-{OTHER}")),
]


@pytest.mark.parametrize(("why", "mutate"), PINNING, ids=[p[0] for p in PINNING])
def test_mounts_and_network_pinned_to_labels(why: str, mutate: Callable[[dict[str, Any]], None]) -> None:
    s = copy.deepcopy(spec())
    mutate(s)
    with pytest.raises(PolicyDenied):
        validate_spec(s, allowed_images=ALLOWED, data_volume=VOLUME)


def test_network_spec_and_validation() -> None:
    from aether_executor.sandbox_spec import build_network_spec, validate_network

    n = build_network_spec(WS)
    validate_network(n)
    assert n == {
        "name": f"aether-sandbox-{WS}",
        "driver": "bridge",
        "internal": True,
        "labels": {"aether.workspace": WS, "aether.managed": "true"},
    }
    bad: list[dict[str, Any]] = [
        {**n, "internal": False},
        {**n, "name": "aether-sandbox-x"},
        {**n, "name": f"bridge-{WS}"},
        {**n, "driver": "host"},
        {**n, "options": {"com.docker.network.bridge.enable_ip_masquerade": "true"}},
        {**n, "labels": {"aether.managed": "true"}},
        {**n, "labels": {"aether.workspace": OTHER, "aether.managed": "true"}},
    ]
    for b in bad:
        with pytest.raises(PolicyDenied):
            validate_network(b)
