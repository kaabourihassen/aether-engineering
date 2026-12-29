"""Command policy for `exec` (doc 11 §7): argv only, an allowlist per phase, limits per command.

The sandbox container is the security boundary; this policy cuts wasted or dangerous runs before they start.
It is a pure function of the argv, the phase, the workspace's execution profile and its package.json scripts.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass

from aether_contracts import ExecutionProfile, InstallCommand

from .errors import PolicyDenied

PHASE_TIMEOUTS = {"test": 600, "build": 600, "install": 900, "lock": 600, "tool": 60}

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

# IN-126: the lock phase writes lockfiles after an agent edits a manifest. Exactly these argv, nothing added: package
# names and registries never reach the command line, and dependency install scripts are off where the tool has the
# switch. Config files in the worktree (.npmrc, .pnpmfile.cjs, .yarnrc.yml, pyproject build backends) still apply, as
# they do to the install phase; a lock is therefore allowed only for a tool the profile already installs with, so it
# never opens network the profile did not. The CI-default immutability (CI=true in every sandbox) is switched off
# explicitly for pnpm and yarn.
LOCK_COMMANDS = (
    ("pnpm", "install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile"),
    ("npm", "install", "--package-lock-only", "--ignore-scripts"),
    ("yarn", "install", "--mode", "update-lockfile", "--no-immutable"),
    ("uv", "lock"),
)

NPX_BINS = frozenset({"jest", "vitest", "mocha", "tsc", "eslint", "prettier", "tsx"})
NPX_FETCH_FLAGS = frozenset({"--yes", "-y", "-p", "--package"})
PACKAGE_MANAGERS = frozenset({"npm", "pnpm", "yarn"})
TOOLS = frozenset(
    {"ls", "cat", "grep", "rg", "find", "sed", "head", "tail", "wc", "diff"}
    | {"tsc", "eslint", "prettier", "ruff", "mypy"}
)
# IN-130: `<runtime> --version` is read-only; agents probe it before writing a toolchain config.
VERSION_PROBES = frozenset({"node", "npm", "npx", "uv", "python", "python3"})  # not yarn: `yarn -v` honours yarnPath
VERSION_FLAGS = (["--version"], ["-v"], ["-V"])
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


def install_commands(profile: ExecutionProfile) -> list[list[str]]:
    """IN-126: the profile's install commands in order ([] when it has none); `install` is one command or a list."""
    install = profile.install
    if install is None:
        return []
    if isinstance(install, InstallCommand):
        return [_argv(install.argv)]
    return [_argv(c.argv) for c in install.root]


def _option(args: list[str], *names: str) -> str | None:
    """The value of `--name value` or `--name=value`, for the first of `names` present."""
    for i, a in enumerate(args):
        for n in names:
            if a == n and i + 1 < len(args):
                return args[i + 1]
            if a.startswith(n + "="):
                return a[len(n) + 1 :]
    return None


DIR_FLAGS = ("--prefix", "-C", "--dir", "--cwd", "--directory", "--project")


def install_inputs(argv: list[str]) -> list[str] | None:
    """IN-131: the committed files an install reads (manifest and lockfile); None when that cannot be told.

    When none of them is in the commit a fresh suite verifies, there is nothing to install (a new repository whose
    first tasks have not created them yet). A manifest without its lockfile still runs the install, which fails."""
    name, args = argv[0], argv[1:]
    if name in PACKAGE_MANAGERS:
        if any(a == f or a.startswith(f + "=") for a in args for f in DIR_FLAGS):
            return None  # installs elsewhere than the root: never skipped
        lock = {"npm": ["package-lock.json", "npm-shrinkwrap.json"], "pnpm": ["pnpm-lock.yaml"], "yarn": ["yarn.lock"]}
        return ["package.json", *lock[name]]
    if name == "uv":
        if any(a.startswith("--") and a.split("=", 1)[0] in ("--project", "--directory") for a in args):
            base = _option(args, "--project", "--directory") or ""
            if not base or base.startswith("/") or ".." in base.split("/"):
                return None
            base = base.strip("/").removeprefix("./")
            return (
                [f"{base}/pyproject.toml", f"{base}/uv.lock"]
                if base not in ("", ".")
                else ["pyproject.toml", "uv.lock"]
            )
        return ["pyproject.toml", "uv.lock"]
    if name == "pip":
        requirements = _option(args, "-r", "--requirement")
        if not requirements or requirements.startswith("/") or ".." in requirements.split("/"):
            return None
        return [requirements]
    return None


def validate_profile(profile: ExecutionProfile) -> None:
    """IN-136: refuses, when a profile replaces a workspace's, what every exec would refuse (a non-frozen install)."""
    for install in install_commands(profile):
        if not any(tuple(install[: len(p)]) == p for p in LOCKFILE_INSTALLS):
            raise _deny(f"install command {install!r} is not lockfile-respecting")


def _check_install(argv: list[str], profile: ExecutionProfile) -> None:
    installs = install_commands(profile)
    if not installs:
        raise _deny("the repository profile has no install command")
    for install in installs:  # one non-frozen entry invalidates the profile as a whole
        if not any(tuple(install[: len(p)]) == p for p in LOCKFILE_INSTALLS):
            raise _deny(f"install command {install!r} is not lockfile-respecting")
    if argv not in installs:
        listed = " or ".join(f"`{' '.join(i)}`" for i in installs)
        tools = {install[0] for install in installs}
        locks = " or ".join(f"`{' '.join(c)}`" for c in LOCK_COMMANDS if c[0] in tools)
        # IN-156: an agent adding a package (`npm install mongoose`) is told how a dependency is added here.
        how = f"; to add or change a dependency, edit the manifest, run phase `lock` with {locks}, then this phase"
        how = how if locks else ""
        raise _deny(f"the install phase runs exactly the profile's install commands: {listed}{how}")


def _lock_commands(profile: ExecutionProfile) -> set[tuple[str, ...]]:
    """The lock commands, plus each with the project directory of a profile install by the same tool (IN-144: a
    uv project in services/analytics locks where the profile installs it, and nowhere else)."""
    allowed = set(LOCK_COMMANDS)
    for install in install_commands(profile):
        args = install[1:]
        for i, a in enumerate(args):
            flag = a.split("=", 1)[0]
            if flag not in DIR_FLAGS:
                continue
            tokens = (a,) if "=" in a else tuple(args[i : i + 2])
            allowed.update(c + tokens for c in LOCK_COMMANDS if c[0] == install[0])
    return allowed


def _check_lock(argv: list[str], profile: ExecutionProfile) -> None:
    if tuple(argv) not in _lock_commands(profile):
        tools = {install[0] for install in install_commands(profile)}
        mine = [c for c in LOCK_COMMANDS if c[0] in tools] or list(LOCK_COMMANDS)
        allowed = " or ".join(f"`{' '.join(c)}`" for c in mine)
        raise _deny(f"the lock phase runs exactly {allowed}, nothing added")
    if argv[0] not in {install[0] for install in install_commands(profile)}:
        raise _deny(f"`{argv[0]}` locks only in a repository whose profile installs with {argv[0]}")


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
            # IN-144: only the root package.json's scripts are read, `-w <workspace>` included.
            raise _deny(
                f"script {script!r} is not in the root package.json scripts (the policy reads only the root one, also "
                f'with -w): add it there, e.g. "{script}": "{name} run {script} --workspaces --if-present", and commit'
            )
        return
    raise _deny(
        f"{name!r} is not allowed in the {phase} phase: `build` and `test` run the profile's suites, `node` with a "
        f"script, `npx` with one of {sorted(NPX_BINS)}, `python -m pytest`, and package.json scripts "
        "(`npm test`, `npm run <script>`)"
    )


RUNS_IN_BUILD_OR_TEST = frozenset({"node", "npx", "python", "python3", *PACKAGE_MANAGERS})


# IN-156: commands that change files; the worktree changes only through the file tools.
FILE_CHANGERS = frozenset({"rm", "rmdir", "mv", "cp", "mkdir", "touch", "ln", "chmod", "tee", "truncate"})


def _check_tool(name: str, argv: list[str]) -> None:
    if name in VERSION_PROBES and argv[1:] in VERSION_FLAGS:
        return
    if name == "npx" and len(argv) > 1 and argv[1] in TOOLS:
        raise _deny(
            f"`npx {argv[1]}` is not allowed in the tool phase: run `{' '.join(argv[1:])}` directly in phase `tool`, "
            "or `npx` in phase `build` or `test`"
        )
    if name in FILE_CHANGERS:
        raise _deny(
            f"{name!r} is not allowed: files change only through ws_write_file (create or overwrite) and "
            "ws_apply_patch (a unified diff; to delete a file, a diff with `deleted file mode 100644`, `--- a/<path>`, "
            "`+++ /dev/null` and every line removed; a rename is a delete plus a create)"
        )
    if name not in TOOLS:
        if name in RUNS_IN_BUILD_OR_TEST:
            raise _deny(
                f"{name!r} is not allowed in the tool phase (only `{name} --version` is): run it in phase `build` or "
                "`test`"
            )
        raise _deny(f"{name!r} is not allowed in the tool phase: `tool` runs {sorted(TOOLS)} and `--version` probes")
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
        if not profile.allow_shell or phase in ("install", "lock"):
            raise _deny(
                "shell commands need allowShell in the repository profile (and never in install or lock): "
                "give the program and its arguments as argv, one command per call"
            )
        if len(argv) != 3 or argv[1] != "-c":
            raise _deny("a shell is allowed only as `sh -c <command>`")
        shell_text = argv[2]
    elif phase == "install":
        _check_install(argv, profile)
    elif phase == "lock":
        _check_lock(argv, profile)
    elif phase in ("test", "build"):
        suites = _suites(profile)
        if tuple(argv) in suites:
            default = suites[tuple(argv)] or default
        else:
            _check_test_or_build(name, argv, phase, scripts)
    else:
        _check_tool(name, argv)
    return Decision(argv=list(argv), timeout_s=min(timeout_sec or default, default), shell_text=shell_text)


def scripts_of(package_json: bytes) -> dict[str, str]:
    """The string-valued scripts of a package.json document; {} when it is invalid or has none. Reading the file
    safely (it is sandbox-writable) is the caller's job: WorkspaceFiles.package_scripts."""
    try:
        data = json.loads(package_json)
    except ValueError:
        return {}
    scripts = data.get("scripts") if isinstance(data, dict) else None
    if not isinstance(scripts, dict):
        return {}
    return {k: v for k, v in scripts.items() if isinstance(k, str) and isinstance(v, str)}
