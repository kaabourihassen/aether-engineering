"""Command policy for `exec` (doc 11 §7): argv only, an allowlist per phase, limits per command.

The sandbox container is the security boundary; this policy cuts wasted or dangerous runs before they start.
It is a pure function of the argv, the phase, the workspace's execution profile and its package.json scripts.
"""

from __future__ import annotations

import json
import re
import stat
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

from aether_contracts import ExecutionProfile

from .errors import PolicyDenied

PHASE_TIMEOUTS = {"test": 600, "build": 600, "install": 900, "tool": 60}

DENIED = frozenset(
    {"sudo", "su", "docker", "ssh", "scp", "curl", "wget", "git", "nc", "ncat", "netcat", "chmod", "mount"}
)

# Install commands that respect the lockfile (doc 11 §6); a profile's install argv must start with one of these.
LOCKFILE_INSTALLS = (
    ("npm", "ci"),
    ("pnpm", "install", "--frozen-lockfile"),
    ("yarn", "install", "--immutable"),
    ("uv", "sync", "--frozen"),
    ("pip", "install", "--require-hashes"),
)

NPX_BINS = frozenset({"jest", "vitest", "mocha", "tsc", "eslint", "prettier", "tsx"})
NPX_FETCH_FLAGS = frozenset({"--yes", "-y", "-p", "--package"})
PACKAGE_MANAGERS = frozenset({"npm", "pnpm", "yarn"})
TOOLS = frozenset(
    {"ls", "cat", "grep", "rg", "find", "sed", "head", "tail", "wc", "diff"}
    | {"tsc", "eslint", "prettier", "ruff", "mypy"}
)
FIND_ACTIONS = frozenset({"-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"})
SED_SCRIPT = re.compile(r"^\d+(,\d+)?p$")
SYSTEM_BIN = re.compile(r"^/(usr/(local/)?)?s?bin/[^/]+$")
MAX_PACKAGE_JSON = 1024 * 1024


@dataclass(frozen=True)
class Decision:
    argv: list[str]
    timeout_s: int
    shell_text: str | None


def _argv(items: Iterable[object]) -> list[str]:
    return [str(getattr(a, "root", a)) for a in items]


def _deny(reason: str) -> PolicyDenied:
    return PolicyDenied(f"command policy: {reason}")


def _program(argv: list[str]) -> str:
    first = argv[0]
    if "/" in first and not SYSTEM_BIN.match(first):
        raise _deny(f"{first!r}: programs are named, not given by path")
    name = first.rsplit("/", 1)[-1]
    if name in DENIED:
        raise _deny(f"{name!r} is always denied")
    return name


def _suites(profile: ExecutionProfile) -> dict[tuple[str, ...], int | None]:
    return {tuple(_argv(s.argv)): s.timeout_sec for s in (profile.suites or {}).values()}


def _check_install(argv: list[str], profile: ExecutionProfile) -> None:
    if profile.install is None:
        raise _deny("the repository profile has no install command")
    install = _argv(profile.install.argv)
    if not any(tuple(install[: len(p)]) == p for p in LOCKFILE_INSTALLS):
        raise _deny(f"install command {install!r} is not lockfile-respecting")
    if argv != install:
        raise _deny("the install phase runs the profile's install command only")


def _check_test_or_build(name: str, argv: list[str], phase: str, scripts: Mapping[str, str]) -> None:
    args = argv[1:]
    if name == "node":
        return
    if name == "npx":
        # npx's own options come before the program; what follows belongs to the program (tsc -p is a project).
        first = next((i for i, a in enumerate(args) if not a.startswith("-")), len(args))
        if any(a in NPX_FETCH_FLAGS or a.startswith("--package=") for a in args[:first]):
            raise _deny("npx may not fetch packages")
        if first == len(args) or args[first] not in NPX_BINS:
            raise _deny(f"npx runs only {sorted(NPX_BINS)}")
        return
    if name in ("python", "python3") and args[:2] == ["-m", "pytest"]:
        return
    if name in PACKAGE_MANAGERS:
        if len(args) >= 2 and args[0] == "run":
            script = args[1]
        elif args[:1] == ["test"]:
            script = "test"
        else:
            raise _deny(f"{name} may only run package.json scripts")
        if script not in scripts:
            raise _deny(f"script {script!r} is not in package.json")
        return
    raise _deny(f"{name!r} is not allowed in the {phase} phase")


def _check_tool(name: str, argv: list[str]) -> None:
    if name not in TOOLS:
        raise _deny(f"{name!r} is not allowed in the tool phase")
    args = argv[1:]
    if name == "sed":
        options = [a for a in args if a.startswith("-")]
        operands = [a for a in args if not a.startswith("-")]
        if options != ["-n"] or not operands or not SED_SCRIPT.match(operands[0]):
            raise _deny("sed is allowed only as `sed -n <N[,M]>p <files>`")
    elif name == "find":
        if any(a in FIND_ACTIONS for a in args):
            raise _deny("find may not run commands, delete or write files")
    elif name == "rg":
        if any(a == "--pre" or a.startswith("--pre=") for a in args):
            raise _deny("rg --pre runs commands")
    elif name == "prettier":
        if "--check" not in args or any(a in ("--write", "-w") for a in args):
            raise _deny("prettier is allowed only with --check")
    elif name == "eslint":
        if any(a == "--fix" or a.startswith("--fix=") for a in args):
            raise _deny("eslint --fix writes files")
    elif name == "ruff":
        fixes = any(a == "--fix" or a.startswith("--fix=") or a == "--unsafe-fixes" for a in args)
        if not ((args[:1] == ["check"] and not fixes) or (args[:1] == ["format"] and "--check" in args)):
            raise _deny("ruff is allowed as `ruff check` (no --fix) or `ruff format --check`")


def check(
    argv: list[str], phase: str, profile: ExecutionProfile, scripts: Mapping[str, str], timeout_sec: int | None
) -> Decision:
    """The policy decision for one exec call; raises PolicyDenied with the reason."""
    if phase not in PHASE_TIMEOUTS:
        raise _deny(f"unknown phase {phase!r}")
    if not argv:
        raise _deny("argv is empty")
    name = _program(argv)
    default = PHASE_TIMEOUTS[phase]
    shell_text: str | None = None
    if name in ("sh", "bash"):
        if not profile.allow_shell or phase == "install":
            raise _deny("shell commands need allowShell in the repository profile (and never in install)")
        if len(argv) != 3 or argv[1] != "-c":
            raise _deny("a shell is allowed only as `sh -c <command>`")
        shell_text = argv[2]
    elif phase == "install":
        _check_install(argv, profile)
    elif phase in ("test", "build"):
        suites = _suites(profile)
        if tuple(argv) in suites:
            default = suites[tuple(argv)] or default
        else:
            _check_test_or_build(name, argv, phase, scripts)
    else:
        _check_tool(name, argv)
    return Decision(argv=list(argv), timeout_s=min(timeout_sec or default, default), shell_text=shell_text)


def package_scripts(worktree: Path) -> dict[str, str]:
    """The worktree's package.json scripts; empty when the file is absent, not a regular file, too big or invalid."""
    path = worktree / "package.json"
    try:
        st = path.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_PACKAGE_JSON:
            return {}
        data = json.loads(path.read_bytes()[: MAX_PACKAGE_JSON + 1])
    except (OSError, ValueError):
        return {}
    scripts = data.get("scripts") if isinstance(data, dict) else None
    if not isinstance(scripts, dict):
        return {}
    return {k: v for k, v in scripts.items() if isinstance(k, str) and isinstance(v, str)}
