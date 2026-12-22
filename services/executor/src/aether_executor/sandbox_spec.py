"""The sandbox container spec (doc 11 §4) and the validator every create goes through (doc 13 TH3/TH4).

`build_spec` returns docker SDK `containers.create` keyword arguments. `validate_spec` is a pure allow-list check:
any key it does not know, and any value outside doc 11 §4, is refused, so no code path can start a container that
is privileged, shares a host namespace, mounts the host, the Docker socket or another service's data.
"""

from __future__ import annotations

import json
import posixpath
from typing import Any

from aether_contracts import ExecutionProfile

from .errors import InvalidInput, PolicyDenied
from .storage import checked_id

SANDBOX_USER = "10001:10001"
WORKSPACE_TARGET = "/workspace"
TMPFS = {"/tmp": "size=1g,mode=1777", "/home/sandbox": "size=512m,uid=10001,gid=10001"}  # noqa: S108 (container path)
DEFAULT_CPUS = 2.0
DEFAULT_MEMORY_MB = 4096
DEFAULT_PIDS = 512
MAX_MEMORY_BYTES = 16 * 1024**3
MAX_PIDS = 4096
NOFILE = 4096
ALLOWED_ENV = frozenset({"CI", "HOME", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"})
ALLOWED_KEYS = frozenset(
    {
        "image",
        "command",
        "user",
        "working_dir",
        "read_only",
        "tmpfs",
        "cap_drop",
        "security_opt",
        "pids_limit",
        "nano_cpus",
        "mem_limit",
        "memswap_limit",
        "ulimits",
        "network_mode",
        "environment",
        "labels",
        "init",
        "stop_timeout",
        "mounts",
        "privileged",
        "name",
        "detach",
        "auto_remove",
    }
)
SANDBOX_NETWORK_PREFIX = "aether-sandbox-"
ALLOWED_SUBPATH_ROOTS = ("workspaces", "caches")
# Per-project package caches, mounted in install containers only (doc 11 §2 caches/{projectId}/{ecosystem}).
CACHE_TARGETS = {"npm": "/home/sandbox/.npm", "pip": "/home/sandbox/.cache/pip", "uv": "/home/sandbox/.cache/uv"}
EGRESS_PROXY_URL = "http://egress-proxy:3128"
NETWORK_KEYS = frozenset({"name", "driver", "internal", "labels"})


def network_name(workspace_id: str) -> str:
    return f"{SANDBOX_NETWORK_PREFIX}{checked_id(workspace_id, 'workspaceId')}"


def build_network_spec(workspace_id: str) -> dict[str, Any]:
    """The install network of one workspace (doc 11 §6): internal, so its only way out is the egress proxy."""
    wid = checked_id(workspace_id, "workspaceId")
    return {
        "name": network_name(wid),
        "driver": "bridge",
        "internal": True,
        "labels": {"aether.workspace": wid, "aether.managed": "true"},
    }


def validate_network(spec: dict[str, Any]) -> None:
    for key in spec:
        if key not in NETWORK_KEYS:
            raise _deny(f"network.{key}", "is not an allowed network setting")
    labels = spec.get("labels")
    wid = labels.get("aether.workspace") if isinstance(labels, dict) else None
    if not isinstance(labels, dict) or labels.get("aether.managed") != "true" or not isinstance(wid, str):
        raise _deny("network.labels", "must carry aether.managed and aether.workspace")
    if spec.get("name") != f"{SANDBOX_NETWORK_PREFIX}{wid}" or checked_or_none(wid) is None:
        raise _deny("network.name", f"must be {SANDBOX_NETWORK_PREFIX}<its workspace id>")
    if spec.get("internal") is not True:
        raise _deny("network.internal", "must be true (no route out but the egress proxy)")
    if spec.get("driver") != "bridge":
        raise _deny("network.driver", "must be bridge")


def checked_or_none(value: str) -> str | None:
    try:
        return checked_id(value, "id")
    except InvalidInput:
        return None


def build_spec(
    *,
    image_ref: str,
    workspace_id: str,
    run_id: str,
    project_id: str,
    profile: ExecutionProfile,
    data_volume: str,
    install: bool = False,
    command: list[str] | None = None,
) -> dict[str, Any]:
    """The create kwargs of a sandbox. The profile's limits may only lower the doc 11 defaults.

    A run container has no network. An install container (doc 11 §6) is on the workspace's internal network, reaches
    out only through the egress proxy, and mounts the project's package caches.
    """
    wid = checked_id(workspace_id, "workspaceId")
    pid = checked_id(project_id, "projectId")
    limits = profile.limits
    cpus = min(DEFAULT_CPUS, limits.cpus) if limits and limits.cpus else DEFAULT_CPUS
    memory_mb = min(DEFAULT_MEMORY_MB, limits.memory_mb) if limits and limits.memory_mb else DEFAULT_MEMORY_MB
    pids = min(DEFAULT_PIDS, limits.pids_limit) if limits and limits.pids_limit else DEFAULT_PIDS
    memory = memory_mb * 1024 * 1024
    env = {"CI": "true", "HOME": "/home/sandbox"}
    mounts = [_volume(data_volume, WORKSPACE_TARGET, f"workspaces/{wid}")]
    if install:
        env |= {"HTTPS_PROXY": EGRESS_PROXY_URL, "HTTP_PROXY": EGRESS_PROXY_URL, "NO_PROXY": ""}
        mounts += [_volume(data_volume, target, f"caches/{pid}/{kind}") for kind, target in CACHE_TARGETS.items()]
    spec: dict[str, Any] = {
        "image": image_ref,
        "user": SANDBOX_USER,
        "working_dir": WORKSPACE_TARGET,
        "read_only": True,
        "tmpfs": dict(TMPFS),
        "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "pids_limit": pids,
        "nano_cpus": int(cpus * 1_000_000_000),
        "mem_limit": memory,
        "memswap_limit": memory,  # = memory: no swap
        "ulimits": [{"Name": "nofile", "Soft": NOFILE, "Hard": NOFILE}],
        "network_mode": network_name(wid) if install else "none",
        "environment": env,
        "labels": {
            "aether.workspace": wid,
            "aether.run": checked_id(run_id, "runId"),
            "aether.project": pid,
            "aether.kind": "install" if install else "run",
            "aether.managed": "true",
        },
        "init": True,
        "stop_timeout": 10,
        "mounts": mounts,
    }
    if command is not None:
        spec["command"] = list(command)
    return spec


def _volume(data_volume: str, target: str, subpath: str) -> dict[str, Any]:
    return {
        "Type": "volume",
        "Source": data_volume,
        "Target": target,
        "ReadOnly": False,
        "VolumeOptions": {"NoCopy": True, "Subpath": subpath},
    }


def _deny(field: str, why: str) -> PolicyDenied:
    return PolicyDenied(f"sandbox spec refused: {field} {why}")


def validate_spec(spec: dict[str, Any], *, allowed_images: set[str], data_volume: str) -> None:
    """Raises PolicyDenied naming the first offending field."""
    if "docker.sock" in json.dumps(spec, default=str):
        raise _deny("docker.sock", "must never reach a sandbox")
    for key in spec:
        if key not in ALLOWED_KEYS:
            raise _deny(key, "is not an allowed sandbox setting")
    if spec.get("privileged", False) is not False:
        raise _deny("privileged", "must be false")
    if spec.get("image") not in allowed_images:
        raise _deny("image", f"{spec.get('image')!r} is not a sandbox image")
    if spec.get("user") != SANDBOX_USER:
        raise _deny("user", f"must be {SANDBOX_USER}")
    if spec.get("read_only") is not True:
        raise _deny("read_only", "must be true (read-only root filesystem)")
    if spec.get("cap_drop") != ["ALL"]:
        raise _deny("cap_drop", "must be ['ALL']")
    opts = spec.get("security_opt") or []
    if "no-new-privileges:true" not in opts:
        raise _deny("security_opt", "must contain no-new-privileges:true")
    if any(o != "no-new-privileges:true" for o in opts):
        raise _deny("security_opt", "may only contain no-new-privileges:true (default seccomp/AppArmor stay on)")
    labels = spec.get("labels")
    wid = labels.get("aether.workspace") if isinstance(labels, dict) else None
    pid = labels.get("aether.project") if isinstance(labels, dict) else None
    if (
        not isinstance(wid, str)
        or not isinstance(pid, str)
        or checked_or_none(wid) is None
        or checked_or_none(pid) is None
    ):
        raise _deny("labels", "must name the sandbox's workspace and project")
    network = spec.get("network_mode")
    if network not in ("none", f"{SANDBOX_NETWORK_PREFIX}{wid}"):
        raise _deny("network_mode", f"must be none or {SANDBOX_NETWORK_PREFIX}<its workspace id>")
    mem = spec.get("mem_limit")
    if not isinstance(mem, int) or mem <= 0 or mem > MAX_MEMORY_BYTES:
        raise _deny("mem_limit", "must be set and at most 16g")
    if spec.get("memswap_limit") != mem:
        raise _deny("memswap_limit", "must equal mem_limit (no swap)")
    pids = spec.get("pids_limit")
    if not isinstance(pids, int) or pids <= 0 or pids > MAX_PIDS:
        raise _deny("pids_limit", f"must be set and at most {MAX_PIDS}")
    cpus = spec.get("nano_cpus")
    if not isinstance(cpus, int) or cpus <= 0 or cpus > 8_000_000_000:
        raise _deny("nano_cpus", "must be set and at most 8 CPUs")
    env = spec.get("environment") or {}
    if not isinstance(env, dict) or any(k not in ALLOWED_ENV for k in env):
        raise _deny("environment", f"may only contain {sorted(ALLOWED_ENV)}")
    tmpfs = spec.get("tmpfs") or {}
    if not isinstance(tmpfs, dict) or any(k not in TMPFS for k in tmpfs):
        raise _deny("tmpfs", f"may only mount {sorted(TMPFS)}")
    _validate_mounts(spec.get("mounts"), data_volume)
    _pin_mounts(spec["mounts"], wid, pid)


def _pin_mounts(mounts: list[dict[str, Any]], wid: str, pid: str) -> None:
    """M-6: exactly the sandbox's own worktree at /workspace, and only its project's caches at their fixed targets."""
    targets = [m.get("Target") for m in mounts]
    if len(set(targets)) != len(targets):
        raise _deny("mounts", "may not mount two volumes at one target")
    workspace = [m for m in mounts if m["VolumeOptions"]["Subpath"].startswith("workspaces/")]
    if len(workspace) != 1 or workspace[0].get("Target") != WORKSPACE_TARGET:
        raise _deny("mounts", "must mount exactly one worktree, at /workspace")
    if workspace[0]["VolumeOptions"]["Subpath"] != f"workspaces/{wid}":
        raise _deny("mounts", "may only mount the sandbox's own worktree")
    for m in mounts:
        if m is workspace[0]:
            continue
        expected = {f"caches/{pid}/{kind}": target for kind, target in CACHE_TARGETS.items()}
        if expected.get(m["VolumeOptions"]["Subpath"]) != m.get("Target"):
            raise _deny("mounts", "may only mount the project's npm, pip and uv caches at their targets")


def _validate_mounts(mounts: object, data_volume: str) -> None:
    if not isinstance(mounts, list) or not mounts:
        raise _deny("mounts", "must mount the workspace")
    for m in mounts:
        if not isinstance(m, dict) or m.get("Type") != "volume" or m.get("Source") != data_volume:
            raise _deny("mounts", f"may only be subpaths of the {data_volume} volume")
        options = m.get("VolumeOptions")
        subpath = options.get("Subpath") if isinstance(options, dict) else None
        if not isinstance(subpath, str) or not subpath:
            raise _deny("mounts", "must name a subpath of the data volume")
        parts = subpath.split("/")
        if (
            ".." in parts
            or posixpath.normpath(subpath) != subpath
            or parts[0] not in ALLOWED_SUBPATH_ROOTS
            or len(parts) < 2
        ):
            raise _deny("mounts", f"subpath {subpath!r} is outside workspaces/ and caches/")
