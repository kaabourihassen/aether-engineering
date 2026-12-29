"""Security scanners (M5c IN-101; doc 05 §5.9, doc 11 §5, TH7).

gitleaks, semgrep and osv-scanner run on an export of the workspace's committed HEAD: regular files and directories
only (no symlink, hard link or gitlink can point a scanner outside the tree), and nothing untracked or ignored. They
read files and execute nothing from the repository. Each run ends as one ScanOutcome:

- ok: the scanner exited with one of its documented "scan completed" codes and its JSON report was read;
- failed: any other exit, a timeout, or a report that is not what the scanner writes;
- unavailable: the scanner is not installed.

Only ok is evidence; the control plane requires an ok run of every required scanner (fail closed). Findings name a
rule and a location, never a secret: gitleaks runs with --redact, semgrep's matched source lines are dropped from
the stored report, and anything a failing scanner printed is redacted.
"""

from __future__ import annotations

import io
import json
import os
import re
import subprocess
import tarfile
import tempfile
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .redact import redact

NAMES: tuple[str, ...] = ("gitleaks", "semgrep", "osv-scanner")
DEFAULT_RULES = Path(__file__).with_name("semgrep_rules.yml")
# No project data leaves the host: osv-scanner downloads the advisory databases and matches locally.
OSV_DOWNLOAD = "--download-offline-databases"
DEFAULT_OSV_ARGS: tuple[str, ...] = ("--offline-vulnerabilities", OSV_DOWNLOAD)
# IN-152: osv-scanner's answer when an ecosystem's database is not cached.
OSV_NO_DB = b"no offline version of the OSV database"
# IN-152: a manifest per ecosystem that makes osv-scanner download that ecosystem's database (refresh_osv_databases).
OSV_REFRESH_MANIFESTS: dict[str, tuple[str, str]] = {
    "npm": (
        "package-lock.json",
        '{"name":"r","lockfileVersion":3,"packages":{"":{"name":"r"},"node_modules/ms":{"version":"2.1.3"}}}',
    ),
    "PyPI": ("requirements.txt", "idna==3.7\n"),
    "Go": ("go.mod", "module r\n\ngo 1.22\n\nrequire golang.org/x/text v0.14.0\n"),
    "crates.io": ("Cargo.lock", 'version = 3\n\n[[package]]\nname = "smallvec"\nversion = "1.13.2"\n'),
}
# Documented "the scan ran" exit codes: semgrep 1 = findings (documented); osv-scanner 1 = vulnerabilities found,
# 128 = no packages found. gitleaks runs with --exit-code 0.
OK_EXITS: dict[str, frozenset[int]] = {
    "gitleaks": frozenset({0}),
    "semgrep": frozenset({0, 1}),
    "osv-scanner": frozenset({0, 1, 128}),
}
SEMGREP_SEVERITY = {"ERROR": "HIGH", "WARNING": "MEDIUM", "INFO": "LOW"}
SEVERITY_RANK = {"CRITICAL": 0, "HIGH": 1, "MEDIUM": 2, "LOW": 3}
MAX_FINDINGS = 5000
MAX_FAILURE_BYTES = 64 * 1024
_CWE = re.compile(r"CWE-(\d{1,5})")
_VERSION = re.compile(r"(\d+\.\d+\.\d+)")


@dataclass
class ScannerSet:
    """Where each scanner is and how it runs. `prefixes` go before the scanner's arguments (tests run a stand-in
    script through the interpreter)."""

    paths: dict[str, str | None]
    prefixes: dict[str, list[str]] = field(default_factory=dict)
    semgrep_rules: Path = DEFAULT_RULES
    osv_args: tuple[str, ...] = DEFAULT_OSV_ARGS
    timeout_s: float = 300.0
    names: tuple[str, ...] = NAMES
    # IN-152: where osv-scanner caches its databases (OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY); with every cached
    # database younger than osv_db_max_age_s, a scan first runs without downloading.
    osv_db_dir: Path | None = None
    osv_db_max_age_s: float = 24 * 3600
    osv_download_timeout_s: float = 900.0


@dataclass
class ScanOutcome:
    scanner: str
    version: str
    exit_code: int | None
    status: str
    findings: list[dict[str, Any]]
    report: bytes
    started_at: datetime
    duration_ms: int


def _rel(path: object, root: str) -> str | None:
    if not isinstance(path, str) or not path:
        return None
    p = path.replace("\\", "/")
    r = root.replace("\\", "/").rstrip("/")
    if p.startswith(r + "/"):
        p = p[len(r) + 1 :]
    return p.lstrip("/")[:1024] or None


def _line(value: object) -> int | None:
    return value if isinstance(value, int) and value >= 1 else None


def _finding(
    rule: str, severity: str, title: str, file: str | None, line: int | None, cwe: str | None
) -> dict[str, Any]:
    f: dict[str, Any] = {"ruleId": rule[:200], "severity": severity, "title": (title.strip() or rule)[:500]}
    if file:
        f["file"] = file
    if line:
        f["line"] = line
    if cwe:
        f["cwe"] = cwe
    return f


def _cwe(value: object) -> str | None:
    items = value if isinstance(value, list) else [value]
    for item in items:
        m = _CWE.search(str(item))
        if m:
            return f"CWE-{m.group(1)}"
    return None


def parse_gitleaks(report: object, root: str) -> list[dict[str, Any]]:
    if not isinstance(report, list):
        raise ValueError("a gitleaks report is a JSON array")
    out = []
    for item in report:
        rule = str(item["RuleID"])
        title = f"Secret: {item.get('Description') or rule}"
        out.append(
            _finding(
                f"gitleaks.{rule}", "HIGH", title, _rel(item.get("File"), root), _line(item.get("StartLine")), "CWE-798"
            )
        )
    return out


def parse_semgrep(report: object, root: str) -> list[dict[str, Any]]:
    if not isinstance(report, dict) or not isinstance(report.get("results"), list):
        raise ValueError("a semgrep report is an object with results")
    out = []
    for r in report["results"]:
        extra = r.get("extra") or {}
        rule = "aether." + str(r["check_id"]).rsplit(".", 1)[-1]
        severity = SEMGREP_SEVERITY.get(str(extra.get("severity", "")).upper(), "MEDIUM")
        cwe = _cwe((extra.get("metadata") or {}).get("cwe"))
        start = r.get("start") or {}
        out.append(
            _finding(
                rule, severity, str(extra.get("message", "")), _rel(r.get("path"), root), _line(start.get("line")), cwe
            )
        )
    return out


def osv_severity(score: object) -> str:
    """CVSS base score → severity. An advisory without a readable score is HIGH: unknown is not safe."""
    try:
        value = float(str(score))
    except (TypeError, ValueError):
        return "HIGH"
    if value != value:  # NaN
        return "HIGH"
    if value >= 9.0:
        return "CRITICAL"
    if value >= 7.0:
        return "HIGH"
    if value >= 4.0:
        return "MEDIUM"
    return "LOW"


def parse_osv(report: object, root: str) -> list[dict[str, Any]]:
    if not isinstance(report, dict):
        raise ValueError("an osv-scanner report is an object")
    out = []
    for result in report.get("results") or []:
        file = _rel((result.get("source") or {}).get("path"), root)
        for pkg in result.get("packages") or []:
            meta = pkg.get("package") or {}
            name = f"{meta.get('name', '?')}@{meta.get('version', '?')}"
            summaries = {v.get("id"): v.get("summary") for v in pkg.get("vulnerabilities") or [] if isinstance(v, dict)}
            for group in pkg.get("groups") or []:
                ids = [str(i) for i in group.get("ids") or []]
                if not ids:
                    continue
                summary = next((summaries[i] for i in ids if summaries.get(i)), None)
                title = f"{name}: {', '.join(ids)}" + (f" ({summary})" if summary else "")
                out.append(_finding(f"osv.{ids[0]}", osv_severity(group.get("max_severity")), title, file, None, None))
    return out


PARSERS = {"gitleaks": parse_gitleaks, "semgrep": parse_semgrep, "osv-scanner": parse_osv}

# Final review C-1: files the scanners read from the scanned tree to suppress findings. Only a person may close a
# scanner finding, so the repository must not configure them away: they are removed from the exported copy.
SUPPRESSION_FILES = frozenset({".gitleaks.toml", ".gitleaksignore", ".semgrepignore", "osv-scanner.toml"})
# gitleaks' inline allow marker (semgrep's `nosemgrep` is turned off with --disable-nosem).
INLINE_ALLOW = b"gitleaks:allow"
SEMGREP_MAX_TARGET_BYTES = 64 * 1024 * 1024
# semgrep errors that mean a file was not (fully) scanned: the run is then no evidence (final review I-4).
_INCOMPLETE = {"Timeout", "OutOfMemory", "Out of memory", "Fatal error", "Stack overflow"}


def neutralise_suppressions(tree: Path) -> list[str]:
    """Removes scanner suppression files and inline allow markers from an exported tree (a copy); returns the
    removed files' relative paths. Run once, before any scanner."""
    removed: list[str] = []
    for path in sorted(tree.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        if path.name in SUPPRESSION_FILES:
            removed.append(path.relative_to(tree).as_posix())
            path.unlink()
            continue
        data = path.read_bytes()
        if INLINE_ALLOW in data:
            path.write_bytes(data.replace(INLINE_ALLOW, b""))
    return removed


def _semgrep_incomplete(report: dict[str, Any]) -> bool:
    for err in report.get("errors") or []:
        if not isinstance(err, dict):
            return True
        kind = err.get("type")
        name = kind[0] if isinstance(kind, list) and kind else kind
        if err.get("level") == "error" or (isinstance(name, str) and name in _INCOMPLETE):
            return True
    return False


def _argv(name: str, tree: Path, scanners: ScannerSet) -> list[str]:
    if name == "gitleaks":
        return [
            "dir",
            str(tree),
            "--no-banner",
            "--redact",
            "--exit-code",
            "0",
            "--report-format",
            "json",
            "--report-path",
            "-",
        ]
    if name == "semgrep":
        return [
            "scan", "--config", str(scanners.semgrep_rules), "--json", "--metrics", "off", "--disable-version-check",
            "--disable-nosem", "--max-target-bytes", str(SEMGREP_MAX_TARGET_BYTES), "--quiet", str(tree),
        ]  # fmt: skip
    return ["scan", "source", "-r", str(tree), "--format", "json", *scanners.osv_args]


def _env() -> dict[str, str]:
    return os.environ | {"SEMGREP_SEND_METRICS": "off", "SEMGREP_ENABLE_VERSION_CHECK": "0"}


def _version(name: str, exe: str, prefix: list[str], report: object, timeout_s: float) -> str:
    if name == "semgrep" and isinstance(report, dict) and isinstance(report.get("version"), str):
        return str(report["version"])[:64]
    flag = "version" if name == "gitleaks" else "--version"
    try:
        proc = subprocess.run(  # noqa: S603 - argv, no shell
            [exe, *prefix, flag], capture_output=True, timeout=min(timeout_s, 30), check=False, env=_env()
        )
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"
    m = _VERSION.search(proc.stdout.decode("utf-8", "replace"))
    return m.group(1) if m else "unknown"


def _strip_semgrep_lines(report: dict[str, Any]) -> bytes:
    for r in report.get("results") or []:
        (r.get("extra") or {}).pop("lines", None)
    return json.dumps(report, sort_keys=True).encode("utf-8")


def run_scanner(name: str, tree: Path, scanners: ScannerSet) -> ScanOutcome:
    """Runs one scanner on `tree` (blocking: call it in a thread)."""
    started = datetime.now(UTC)
    t0 = time.monotonic()

    def done(
        status: str,
        *,
        version: str = "unknown",
        exit_code: int | None = None,
        findings: list[dict[str, Any]] | None = None,
        report: bytes = b"",
    ) -> ScanOutcome:
        return ScanOutcome(
            name, version, exit_code, status, findings or [], report, started, int((time.monotonic() - t0) * 1000)
        )

    exe = scanners.paths.get(name)
    if not exe:
        return done("unavailable")
    prefix = scanners.prefixes.get(name, [])
    argv, timeout = _argv(name, tree, scanners), scanners.timeout_s
    try:
        proc = None
        if name == "osv-scanner" and OSV_DOWNLOAD in argv:
            timeout = scanners.osv_download_timeout_s
            if _osv_cache_fresh(scanners):
                offline = [a for a in argv if a != OSV_DOWNLOAD]
                proc = subprocess.run(  # noqa: S603 - argv, no shell
                    [exe, *prefix, *offline],
                    capture_output=True, timeout=scanners.timeout_s, check=False, cwd=tree, env=_env(),
                )  # fmt: skip
                if proc.returncode not in OK_EXITS[name] and OSV_NO_DB in proc.stderr:
                    proc = None  # an ecosystem this tree needs is not cached yet: download it
        if proc is None:
            proc = subprocess.run(  # noqa: S603 - argv, no shell
                [exe, *prefix, *argv], capture_output=True, timeout=timeout, check=False, cwd=tree, env=_env()
            )
    except FileNotFoundError:
        return done("unavailable")
    except (OSError, subprocess.TimeoutExpired) as exc:
        return done("failed", report=redact(str(exc).encode())[:MAX_FAILURE_BYTES])
    failure = redact(proc.stdout[-MAX_FAILURE_BYTES // 2 :] + b"\n" + proc.stderr[-MAX_FAILURE_BYTES // 2 :])
    if proc.returncode not in OK_EXITS[name]:
        return done("failed", exit_code=proc.returncode, report=failure)
    if name == "osv-scanner" and proc.returncode == 128 and not proc.stdout.strip():
        return done("ok", version=_version(name, exe, prefix, None, scanners.timeout_s), exit_code=128)
    try:
        report = json.loads(proc.stdout)
        findings = PARSERS[name](report, str(tree))
    except (ValueError, KeyError, TypeError, AttributeError):
        return done("failed", exit_code=proc.returncode, report=failure)
    if name == "semgrep" and _semgrep_incomplete(report):
        return done("failed", exit_code=proc.returncode, report=_strip_semgrep_lines(report)[:MAX_FAILURE_BYTES])
    findings.sort(key=lambda f: SEVERITY_RANK[f["severity"]])
    stored = _strip_semgrep_lines(report) if name == "semgrep" else proc.stdout
    return done(
        "ok",
        version=_version(name, exe, prefix, report, scanners.timeout_s),
        exit_code=proc.returncode,
        findings=findings[:MAX_FINDINGS],
        report=stored,
    )


def _osv_databases(scanners: ScannerSet) -> list[Path]:
    root = scanners.osv_db_dir
    return sorted(root.glob("osv-scalibr/*/all.zip")) if root is not None and root.is_dir() else []


def _osv_cache_fresh(scanners: ScannerSet) -> bool:
    """IN-152: some database is cached and none is older than the allowed age."""
    zips = _osv_databases(scanners)
    now = time.time()
    return bool(zips) and all(now - z.stat().st_mtime < scanners.osv_db_max_age_s for z in zips)


def refresh_osv_databases(scanners: ScannerSet) -> list[str]:
    """IN-152: downloads again the database of every ecosystem osv-scanner has cached (blocking: call it in a
    thread), so scans run offline without waiting for a download. Returns the ecosystems refreshed."""
    exe = scanners.paths.get("osv-scanner")
    root = scanners.osv_db_dir
    if not exe or root is None or not (root / "osv-scalibr").is_dir():
        return []
    done: list[str] = []
    for eco in sorted(p.name for p in (root / "osv-scalibr").iterdir() if p.is_dir()):
        manifest = OSV_REFRESH_MANIFESTS.get(eco)
        if manifest is None:
            continue
        with tempfile.TemporaryDirectory(prefix="osv-refresh-") as tmp:
            Path(tmp, manifest[0]).write_text(manifest[1], encoding="utf-8")
            argv = ["scan", "source", "-r", tmp, "--format", "json", "--offline-vulnerabilities", OSV_DOWNLOAD]
            try:
                proc = subprocess.run(  # noqa: S603 - argv, no shell
                    [exe, *scanners.prefixes.get("osv-scanner", []), *argv],
                    capture_output=True, timeout=scanners.osv_download_timeout_s, check=False, cwd=tmp, env=_env(),
                )  # fmt: skip
            except (OSError, subprocess.TimeoutExpired):
                continue
            if proc.returncode in OK_EXITS["osv-scanner"]:
                done.append(eco)
    return done


def extract_tree(data: bytes, dest: Path) -> None:
    """Extracts a tar of the committed tree: regular files and directories only, never outside `dest`."""
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
        for member in tar.getmembers():
            if not (member.isreg() or member.isdir()):
                continue
            try:
                tar.extract(member, dest, filter="data")
            except tarfile.FilterError:
                continue
