"""Secret scan of a staged diff: built-in token patterns, then gitleaks (doc 11 §5, doc 13 TH7)."""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

import pytest
from aether_executor.errors import PolicyDenied, Upstream
from aether_executor.secret_scan import scan_diff

TOKEN = "ghp_" + "A1b2C3d4" * 4 + "Zz9Y"


def diff(*lines: str) -> bytes:
    return ("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n" + "\n".join(lines) + "\n").encode()


async def test_builtin_pattern_on_added_line() -> None:
    findings = await scan_diff(diff(f"+token = '{TOKEN}'"), gitleaks=None)
    assert len(findings) == 1
    assert TOKEN not in findings[0]


async def test_removed_lines_are_not_findings() -> None:
    assert await scan_diff(diff(f"-token = '{TOKEN}'", "+token = env()"), gitleaks=None) == []


@pytest.mark.skipif(shutil.which("gitleaks") is None, reason="gitleaks is not installed here")
async def test_gitleaks_finds_what_the_patterns_miss() -> None:
    secret = "glpat-" + "x7Kp2Lm9Qr4Tv8Wz1Yb3"  # a GitLab token shape: no built-in pattern covers it
    findings = await scan_diff(diff(f'+gitlab_token = "{secret}"'), gitleaks=shutil.which("gitleaks"))
    assert findings == ["gitleaks gitlab-pat on diff line 5"]
    assert secret not in " ".join(findings)


async def test_scanner_failure_fails_closed(tmp_path: Path) -> None:
    script = tmp_path / "broken.py"
    script.write_text("import sys; sys.exit(2)\n", encoding="utf-8")
    with pytest.raises(Upstream):
        await scan_diff(diff("+x"), gitleaks=sys.executable, gitleaks_args=[str(script)])


def test_policy_denied_carries_a_reason() -> None:
    assert PolicyDenied("x", reason="SECRET_DETECTED").body()["reason"] == "SECRET_DETECTED"
    assert "reason" not in PolicyDenied("x").body()
