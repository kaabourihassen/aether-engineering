"""Command policy (doc 11 §7, doc 14 §2 row `ws.exec ["sh","-c","curl …"]` in test phase)."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import pytest
from aether_contracts import ExecutionProfile
from aether_executor.command_policy import DENIED, PHASE_TIMEOUTS, check, package_scripts
from aether_executor.errors import PolicyDenied

SCRIPTS = {"lint": "eslint .", "test": "node --test", "build": "tsc"}


def profile(**extra: Any) -> ExecutionProfile:
    body: dict[str, Any] = {
        "sandboxImage": "node",
        "install": {"argv": ["npm", "ci"]},
        "suites": {"unit": {"argv": ["npm", "test"], "timeoutSec": 120}, "e2e": {"argv": ["node", "e2e.js"]}},
    }
    body.update(extra)
    return ExecutionProfile.model_validate(body)


ALLOWED: list[tuple[str, list[str]]] = [
    ("test", ["npm", "test"]),
    ("test", ["node", "--test"]),
    ("test", ["npx", "vitest", "run"]),
    ("test", ["python", "-m", "pytest", "-q"]),
    ("test", ["python3", "-m", "pytest"]),
    ("test", ["npm", "run", "lint"]),
    ("test", ["pnpm", "run", "build"]),
    ("test", ["yarn", "test"]),
    ("build", ["npm", "run", "build"]),
    ("build", ["npx", "tsc", "-p", "."]),
    ("install", ["npm", "ci"]),
    ("tool", ["ls", "-la"]),
    ("tool", ["/usr/bin/grep", "-rn", "x", "src"]),
    ("tool", ["sed", "-n", "1,5p", "src/a.js"]),
    ("tool", ["sed", "-n", "12p", "src/a.js"]),
    ("tool", ["find", ".", "-name", "*.ts"]),
    ("tool", ["rg", "TODO"]),
    ("tool", ["prettier", "--check", "."]),
    ("tool", ["eslint", "src"]),
    ("tool", ["ruff", "check", "."]),
    ("tool", ["ruff", "format", "--check", "."]),
    ("tool", ["mypy", "src"]),
    ("tool", ["tsc", "--noEmit"]),
]


@pytest.mark.parametrize(("phase", "argv"), ALLOWED)
def test_allowed(phase: str, argv: list[str]) -> None:
    decision = check(argv, phase, profile(), SCRIPTS, None)
    assert decision.argv == argv
    assert decision.shell_text is None


DENIED_CASES: list[tuple[str, list[str], str]] = [
    ("test", ["sh", "-c", "curl https://evil.example"], "shell"),
    ("test", ["bash", "-c", "npm test"], "shell"),
    ("tool", ["/usr/bin/curl", "https://x"], "curl"),
    ("install", ["wget", "x"], "wget"),
    ("tool", ["git", "status"], "git"),
    ("test", ["sudo", "npm", "test"], "sudo"),
    ("test", ["./node_modules/.bin/jest"], "path"),
    ("test", ["../../bin/node"], "path"),
    ("install", ["npm", "install"], "install"),
    ("test", ["npm", "run", "deploy"], "script"),
    ("test", ["npm", "publish"], "test"),
    ("test", ["npx", "--yes", "cowsay"], "npx"),
    ("test", ["npx", "-p", "cowsay", "cowsay"], "npx"),
    ("test", ["npx", "cowsay"], "npx"),
    ("test", ["python", "-c", "print(1)"], "test"),
    ("test", ["ls"], "test"),
    ("build", ["python", "setup.py", "install"], "build"),
    ("tool", ["node", "x.js"], "tool"),
    ("tool", ["sed", "-i", "s/a/b/", "f"], "sed"),
    ("tool", ["sed", "-n", "1p;w out.txt", "f"], "sed"),
    ("tool", ["sed", "s/a/b/p", "f"], "sed"),
    ("tool", ["find", ".", "-delete"], "find"),
    ("tool", ["find", ".", "-exec", "rm", "{}", ";"], "find"),
    ("tool", ["find", ".", "-fprint", "out.txt"], "find"),
    ("tool", ["rg", "--pre", "sh", "x"], "rg"),
    ("tool", ["rg", "--pre=sh", "x"], "rg"),
    ("tool", ["prettier", "--write", "."], "prettier"),
    ("tool", ["prettier", "."], "prettier"),
    ("tool", ["eslint", "--fix", "src"], "eslint"),
    ("tool", ["ruff", "check", "--fix", "."], "ruff"),
    ("tool", ["ruff", "format", "."], "ruff"),
    ("deploy", ["ls"], "phase"),
]


@pytest.mark.parametrize(("phase", "argv", "why"), DENIED_CASES)
def test_denied(phase: str, argv: list[str], why: str) -> None:
    with pytest.raises(PolicyDenied):
        check(argv, phase, profile(), SCRIPTS, None)


def test_shell_allowed_only_with_profile_flag_and_text_is_kept() -> None:
    decision = check(["sh", "-c", "npm test && echo ok"], "test", profile(allowShell=True), SCRIPTS, None)
    assert decision.shell_text == "npm test && echo ok"
    with pytest.raises(PolicyDenied):
        check(["sh", "-c", "npm ci"], "install", profile(allowShell=True), SCRIPTS, None)
    with pytest.raises(PolicyDenied):
        check(["sh", "-c", "x", "extra"], "test", profile(allowShell=True), SCRIPTS, None)
    with pytest.raises(PolicyDenied):
        check(["sh", "script.sh"], "test", profile(allowShell=True), SCRIPTS, None)


def test_always_denied_even_inside_a_suite() -> None:
    with pytest.raises(PolicyDenied):
        check(["curl", "x"], "test", profile(suites={"net": {"argv": ["curl", "x"]}}), SCRIPTS, None)
    assert {"sudo", "su", "docker", "ssh", "scp", "curl", "wget", "git", "nc", "chmod", "mount"} <= DENIED


def test_install_needs_a_profile_install() -> None:
    body = profile().model_dump(by_alias=True, exclude_none=True)
    del body["install"]
    with pytest.raises(PolicyDenied):
        check(["npm", "ci"], "install", ExecutionProfile.model_validate(body), SCRIPTS, None)


@pytest.mark.parametrize(
    "install",
    [["npm", "install"], ["pnpm", "install"], ["uv", "pip", "install", "x"], ["pip", "install", "x"]],
)
def test_profile_install_must_respect_the_lockfile(install: list[str]) -> None:
    with pytest.raises(PolicyDenied, match="lockfile"):
        check(install, "install", profile(install={"argv": install}), SCRIPTS, None)


@pytest.mark.parametrize(
    "install",
    [
        ["npm", "ci"],
        ["pnpm", "install", "--frozen-lockfile"],
        ["yarn", "install", "--immutable"],
        ["uv", "sync", "--frozen"],
        ["pip", "install", "--require-hashes", "-r", "requirements.txt"],
    ],
)
def test_lockfile_respecting_installs(install: list[str]) -> None:
    assert check(install, "install", profile(install={"argv": install}), SCRIPTS, None).timeout_s == 900


def test_timeouts() -> None:
    assert PHASE_TIMEOUTS == {"test": 600, "build": 600, "install": 900, "tool": 60}
    assert check(["ls"], "tool", profile(), SCRIPTS, 600).timeout_s == 60
    assert check(["ls"], "tool", profile(), SCRIPTS, 5).timeout_s == 5
    assert check(["npm", "test"], "test", profile(), SCRIPTS, None).timeout_s == 120
    assert check(["npm", "test"], "test", profile(), SCRIPTS, 3600).timeout_s == 120
    assert check(["node", "e2e.js"], "test", profile(), SCRIPTS, None).timeout_s == 600
    assert check(["node", "x.js"], "test", profile(), SCRIPTS, 30).timeout_s == 30


def test_package_scripts(tmp_path: Path) -> None:
    assert package_scripts(tmp_path) == {}
    (tmp_path / "package.json").write_text(json.dumps({"scripts": {"test": "node --test", "n": 1}}), encoding="utf-8")
    assert package_scripts(tmp_path) == {"test": "node --test"}
    (tmp_path / "package.json").write_text("{not json", encoding="utf-8")
    assert package_scripts(tmp_path) == {}
    (tmp_path / "package.json").write_text(json.dumps(["x"]), encoding="utf-8")
    assert package_scripts(tmp_path) == {}
    (tmp_path / "package.json").write_bytes(b" " * (1024 * 1024 + 1))
    assert package_scripts(tmp_path) == {}


@pytest.mark.skipif(os.name == "nt", reason="symlinks need privileges on Windows")
def test_package_scripts_ignores_a_symlink(tmp_path: Path) -> None:
    target = tmp_path / "elsewhere.json"
    target.write_text(json.dumps({"scripts": {"test": "x"}}), encoding="utf-8")
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "package.json").symlink_to(target)
    assert package_scripts(ws) == {}
