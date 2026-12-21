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

from .errors import PolicyDenied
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


def build_spec(
    *,
    image_ref: str,
    workspace_id: str,
    run_id: str,
    project_id: str,
    profile: ExecutionProfile,
    data_volume: str,
    network: str = "none",
) -> dict[str, Any]:
    """The create kwargs of a run's sandbox. The profile's limits may only lower the doc 11 defaults."""
    wid = checked_id(workspace_id, "workspaceId")
    limits = profile.limits
    cpus = min(DEFAULT_CPUS, limits.cpus) if limits and limits.cpus else DEFAULT_CPUS
    memory_mb = min(DEFAULT_MEMORY_MB, limits.memory_mb) if limits and limits.memory_mb else DEFAULT_MEMORY_MB
    pids = min(DEFAULT_PIDS, limits.pids_limit) if limits and limits.pids_limit else DEFAULT_PIDS
    memory = memory_mb * 1024 * 1024
    return {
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
        "network_mode": network,
        "environment": {"CI": "true", "HOME": "/home/sandbox"},
        "labels": {
            "aether.workspace": wid,
            "aether.run": checked_id(run_id, "runId"),
            "aether.project": checked_id(project_id, "projectId"),
            "aether.managed": "true",
        },
        "init": True,
        "stop_timeout": 10,
        "mounts": [
            {
                "Type": "volume",
                "Source": data_volume,
                "Target": WORKSPACE_TARGET,
                "ReadOnly": False,
                "VolumeOptions": {"NoCopy": True, "Subpath": f"workspaces/{wid}"},
            }
        ],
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
    network = spec.get("network_mode")
    if not isinstance(network, str) or not (network == "none" or network.startswith(SANDBOX_NETWORK_PREFIX)):
        raise _deny("network_mode", f"must be none or an {SANDBOX_NETWORK_PREFIX}* network")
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
