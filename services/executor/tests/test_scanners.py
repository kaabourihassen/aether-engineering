"""Security scanners (M5c IN-101): normalised findings from the real reports of the pinned scanners, fail-closed
statuses, and a HEAD export that holds no symlink or link."""

from __future__ import annotations

import io
import json
import os
import sys
import tarfile
import time
from pathlib import Path

import pytest
from aether_executor.scanners import (
    ScannerSet,
    _argv,
    extract_tree,
    neutralise_suppressions,
    osv_severity,
    parse_gitleaks,
    parse_osv,
    parse_semgrep,
    refresh_osv_databases,
    run_scanner,
)

FIX = Path(__file__).parent / "fixtures" / "scanners"
STANDIN = str(Path(__file__).parent / "scanner_standin.py")
SECRET = "hX9q2LmZ7vR4tB8nW3kY6pD1sF5jC0aE"


def load(name: str) -> object:
    return json.loads((FIX / name).read_text(encoding="utf-8"))


def test_semgrep_error_is_high_with_cwe() -> None:
    findings = parse_semgrep(load("semgrep.json"), "/src")
    assert findings[0] == {
        "ruleId": "aether.js-command-injection",
        "severity": "HIGH",
        "title": findings[0]["title"],
        "file": "src/middleware/auth.ts",
        "line": 8,
        "cwe": "CWE-78",
    }
    assert "shell command" in findings[0]["title"]
    assert [f["ruleId"] for f in findings] == ["aether.js-command-injection", "aether.py-subprocess-shell"]


def test_gitleaks_finding_is_high_and_redacted() -> None:
    findings = parse_gitleaks(load("gitleaks.json"), "/src")
    assert [(f["ruleId"], f["severity"], f["file"], f["line"], f["cwe"]) for f in findings] == [
        ("gitleaks.generic-api-key", "HIGH", "src/middleware/auth.ts", 4, "CWE-798")
    ]
    assert SECRET not in json.dumps(findings)


def test_osv_findings_per_advisory_group_with_cvss_severity() -> None:
    findings = parse_osv(load("osv-scanner.json"), "/src")
    assert [(f["ruleId"], f["severity"]) for f in findings] == [
        ("osv.GHSA-29mw-wpgm-hmr9", "MEDIUM"),
        ("osv.GHSA-35jh-r3h4-6jhm", "HIGH"),
        ("osv.GHSA-p6mc-m468-83gw", "HIGH"),
        ("osv.GHSA-r5fr-rjxr-66jc", "HIGH"),
        ("osv.GHSA-xxjr-mmjv-4gpg", "MEDIUM"),
    ]
    assert {f["file"] for f in findings} == {"package-lock.json"}
    assert all("lodash@4.17.15" in f["title"] for f in findings)


@pytest.mark.parametrize(
    ("score", "severity"),
    [
        ("9.8", "CRITICAL"),
        ("9.0", "CRITICAL"),
        ("7.0", "HIGH"),
        ("6.9", "MEDIUM"),
        ("4.0", "MEDIUM"),
        ("3.9", "LOW"),
        ("0.1", "LOW"),
        ("", "HIGH"),
        (None, "HIGH"),
        ("n/a", "HIGH"),
    ],
)
def test_osv_severity_from_cvss_and_unknown_is_high(score: str | None, severity: str) -> None:
    assert osv_severity(score) == severity


def standin(**prefixes: list[str]) -> ScannerSet:
    return ScannerSet(
        paths={name: sys.executable for name in prefixes},
        prefixes={name: [STANDIN, *p] for name, p in prefixes.items()},
        semgrep_rules=Path("rules.yml"),
        osv_args=(),
        timeout_s=5,
    )


def test_a_real_report_is_ok_with_its_version_and_findings(tmp_path: Path) -> None:
    out = run_scanner("semgrep", tmp_path, standin(semgrep=["replay", "semgrep.json", "0"]))
    assert (out.status, out.version, out.exit_code, len(out.findings)) == ("ok", "1.190.0", 0, 2)
    assert b"exec(req.query.cmd" not in out.report  # semgrep's matched source lines are not kept
    osv = run_scanner("osv-scanner", tmp_path, standin(**{"osv-scanner": ["replay", "osv-scanner.json", "1"]}))
    assert (osv.status, osv.version, osv.exit_code, len(osv.findings)) == ("ok", "2.8.1", 1, 5)
    leaks = run_scanner("gitleaks", tmp_path, standin(gitleaks=["replay", "gitleaks.json", "0"]))
    assert (leaks.status, leaks.version, len(leaks.findings)) == ("ok", "8.30.1", 1)
    assert SECRET.encode() not in leaks.report


DL = ("--offline-vulnerabilities", "--download-offline-databases")


def osv_logged(tmp_path: Path, mode: str, db_age_s: float | None) -> tuple[ScannerSet, Path]:
    """IN-152: an osv-scanner stand-in that logs its calls, with a cached npm database `db_age_s` seconds old."""
    log, db = tmp_path / "calls.log", tmp_path / "osvdb"
    tmp_path.mkdir(parents=True, exist_ok=True)
    if db_age_s is not None:
        zipped = db / "osv-scalibr" / "npm" / "all.zip"
        zipped.parent.mkdir(parents=True)
        zipped.write_bytes(b"db")
        old = time.time() - db_age_s
        os.utime(zipped, (old, old))
    scanners = standin(**{"osv-scanner": [mode, str(log), "osv-scanner.json", "1"]})
    scanners.osv_args, scanners.osv_db_dir = DL, db
    return scanners, log


def calls(log: Path) -> list[str]:
    return [line.split(" ")[0] for line in log.read_text(encoding="utf-8").splitlines()]


def test_osv_with_a_fresh_cached_database_scans_without_downloading(tmp_path: Path) -> None:
    """IN-152 (LW-58, 2026-12-29): every scan re-downloaded the advisory databases and one timed out after 300 s."""
    scanners, log = osv_logged(tmp_path, "logged", db_age_s=60)
    (tmp_path / "tree").mkdir()
    out = run_scanner("osv-scanner", tmp_path / "tree", scanners)
    assert (out.status, len(out.findings), calls(log)) == ("ok", 5, ["offline"])


def test_osv_downloads_when_a_database_is_missing_or_stale(tmp_path: Path) -> None:
    scanners, log = osv_logged(tmp_path, "nodb", db_age_s=60)
    (tmp_path / "tree").mkdir()
    out = run_scanner("osv-scanner", tmp_path / "tree", scanners)
    assert (out.status, len(out.findings), calls(log)) == ("ok", 5, ["offline", "download"])
    stale, stale_log = osv_logged(tmp_path / "s", "logged", db_age_s=2 * 24 * 3600)
    (tmp_path / "s" / "tree").mkdir()
    assert run_scanner("osv-scanner", tmp_path / "s" / "tree", stale).status == "ok"
    assert calls(stale_log) == ["download"]
    none, none_log = osv_logged(tmp_path / "n", "logged", db_age_s=None)
    (tmp_path / "n" / "tree").mkdir()
    assert run_scanner("osv-scanner", tmp_path / "n" / "tree", none).status == "ok"
    assert calls(none_log) == ["download"]


def test_refreshing_downloads_each_cached_ecosystem(tmp_path: Path) -> None:
    scanners, log = osv_logged(tmp_path, "logged", db_age_s=60)
    (tmp_path / "osvdb" / "osv-scalibr" / "PyPI").mkdir(parents=True)
    (tmp_path / "osvdb" / "osv-scalibr" / "Unknown").mkdir(parents=True)
    assert sorted(refresh_osv_databases(scanners)) == ["PyPI", "npm"]
    lines = sorted(log.read_text(encoding="utf-8").splitlines())
    assert lines == ["download package-lock.json", "download requirements.txt"]


def test_missing_binary_is_unavailable(tmp_path: Path) -> None:
    out = run_scanner("semgrep", tmp_path, ScannerSet(paths={}, prefixes={}, semgrep_rules=Path("r"), osv_args=()))
    assert (out.status, out.findings) == ("unavailable", [])


@pytest.mark.parametrize("mode", [["replay", "semgrep.json", "2"], ["garbage"], ["sleep"]])
def test_an_error_exit_an_unreadable_report_or_a_timeout_is_failed(tmp_path: Path, mode: list[str]) -> None:
    scanners = standin(semgrep=mode)
    scanners.timeout_s = 1
    out = run_scanner("semgrep", tmp_path, scanners)
    assert (out.status, out.findings) == ("failed", [])


def test_osv_no_packages_exit_128_is_ok_without_findings(tmp_path: Path) -> None:
    nothing = run_scanner("osv-scanner", tmp_path, standin(**{"osv-scanner": ["empty", "128"]}))
    assert (nothing.status, nothing.findings) == ("ok", [])


def tar_with(*members: tuple[str, bytes | None, bytes]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for name, data, kind in members:
            info = tarfile.TarInfo(name)
            info.type = kind
            if kind == tarfile.SYMTYPE:
                info.linkname = "/etc/passwd"
            if kind == tarfile.LNKTYPE:
                info.linkname = "a.txt"
            info.size = len(data or b"")
            tar.addfile(info, io.BytesIO(data or b""))
    return buf.getvalue()


def test_export_keeps_files_and_directories_only(tmp_path: Path) -> None:
    data = tar_with(
        ("src/", None, tarfile.DIRTYPE),
        ("src/a.txt", b"a", tarfile.REGTYPE),
        ("a.txt", b"b", tarfile.REGTYPE),
        ("leak", None, tarfile.SYMTYPE),
        ("hard", None, tarfile.LNKTYPE),
        ("../escape.txt", b"x", tarfile.REGTYPE),
    )
    extract_tree(data, tmp_path / "tree")
    found = sorted(p.relative_to(tmp_path / "tree").as_posix() for p in (tmp_path / "tree").rglob("*"))
    assert found == ["a.txt", "src", "src/a.txt"]
    assert not (tmp_path / "escape.txt").exists()


def test_the_repository_cannot_configure_the_scanners_away(tmp_path: Path) -> None:
    """Final review C-1: ignore files and inline allow markers in the tree are removed before any scanner runs."""
    for rel in [".gitleaks.toml", ".gitleaksignore", ".semgrepignore", "osv-scanner.toml", "pkg/sub/osv-scanner.toml"]:
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / rel).write_text("x", encoding="utf-8")
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "auth.ts").write_text(
        'const key = "hX9q2LmZ7vR4tB8nW3kY6pD1sF5jC0aE"; // gitleaks:allow\n', encoding="utf-8"
    )
    (tmp_path / "src" / "keep.ts").write_text("export const a = 1;\n", encoding="utf-8")
    removed = neutralise_suppressions(tmp_path)
    assert sorted(removed) == sorted(
        [".gitleaks.toml", ".gitleaksignore", ".semgrepignore", "osv-scanner.toml", "pkg/sub/osv-scanner.toml"]
    )
    assert sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*") if p.is_file()) == [
        "src/auth.ts",
        "src/keep.ts",
    ]
    assert "gitleaks:allow" not in (tmp_path / "src" / "auth.ts").read_text(encoding="utf-8")
    assert "hX9q2LmZ7vR4tB8nW3kY6pD1sF5jC0aE" in (tmp_path / "src" / "auth.ts").read_text(encoding="utf-8")


def test_semgrep_ignores_nosemgrep_comments_and_scans_large_files(tmp_path: Path) -> None:
    argv = _argv("semgrep", tmp_path, standin())
    assert "--disable-nosem" in argv
    assert int(argv[argv.index("--max-target-bytes") + 1]) >= 50 * 1024 * 1024


def test_a_semgrep_scan_with_timeouts_or_errors_is_failed_not_ok(tmp_path: Path) -> None:
    """Final review I-4: a semgrep run that did not finish every file is no evidence (fail closed)."""
    out = run_scanner("semgrep", tmp_path, standin(semgrep=["replay", "semgrep-incomplete.json", "0"]))
    assert out.status == "failed"
