"""Secret scan of a staged diff (doc 11 §5, doc 13 TH7). The built-in token patterns (the same ones redaction uses)
run first, on added lines only; gitleaks then runs on the whole diff when it is installed. A scanner that fails
blocks the commit: the scan fails closed. Findings never contain the secret itself."""

from __future__ import annotations

import asyncio
import json
import re
import subprocess
from collections.abc import Sequence

from .errors import Upstream
from .redact import PATTERNS

_NAMES = ("AWS access key", "GitHub token", "GitHub PAT", "Anthropic key", "Slack token", "JWT")
_COMPILED = [re.compile(p) for p in PATTERNS]


def _builtin(diff: bytes) -> list[str]:
    findings: list[str] = []
    line_no = 0
    for raw in diff.split(b"\n"):
        line_no += 1
        if not raw.startswith(b"+") or raw.startswith(b"+++"):
            continue
        for name, pattern in zip(_NAMES, _COMPILED, strict=True):
            if pattern.search(raw):
                findings.append(f"{name} on diff line {line_no}")
        if b"PRIVATE KEY-----" in raw and b"-----BEGIN" in raw:
            findings.append(f"private key on diff line {line_no}")
    return findings


def _gitleaks(diff: bytes, exe: str, args: Sequence[str], timeout_s: float) -> list[str]:
    cmd = [
        exe,
        *args,
        "stdin",
        "--no-banner",
        "--redact",
        "--exit-code",
        "0",
        "--report-format",
        "json",
        "--report-path",
        "-",
    ]
    try:
        proc = subprocess.run(cmd, input=diff, capture_output=True, timeout=timeout_s, check=False)  # noqa: S603
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise Upstream("secret scanner failed: gitleaks did not run") from exc
    if proc.returncode != 0:
        raise Upstream(f"secret scanner failed: gitleaks exited {proc.returncode}")
    try:
        report = json.loads(proc.stdout or b"[]")
    except ValueError as exc:
        raise Upstream("secret scanner failed: unreadable gitleaks report") from exc
    if not isinstance(report, list):
        raise Upstream("secret scanner failed: unexpected gitleaks report")
    return [f"gitleaks {item.get('RuleID', 'rule')} on diff line {item.get('StartLine', '?')}" for item in report]


async def scan_diff(
    diff: bytes, *, gitleaks: str | None, timeout_s: float = 60.0, gitleaks_args: Sequence[str] = ()
) -> list[str]:
    """`gitleaks_args` go before the gitleaks subcommand (tests run a stand-in script through the interpreter)."""
    findings = await asyncio.to_thread(_builtin, diff)
    if gitleaks:
        findings += await asyncio.to_thread(_gitleaks, diff, gitleaks, gitleaks_args, timeout_s)
    return findings
