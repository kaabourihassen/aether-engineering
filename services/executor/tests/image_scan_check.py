"""Run inside the executor image (CI, M5c IN-101): the installed, pinned scanners on the seeded fixture.

`docker run --rm -v <repo>/services/executor/tests/fixtures/seeded:/src:ro --entrypoint python aether/executor:ci \
    /check/image_scan_check.py /src`

The fixture also carries an ignore file per scanner and inline allow markers; they are removed first, so every
scanner must run ok, and the seeded vulnerabilities must come out as findings: semgrep's command injection
(HIGH, CWE-78) in the auth middleware, gitleaks' API key (HIGH, redacted) and osv-scanner's lodash advisories.
"""

import json
import shutil
import sys
import tempfile
from pathlib import Path

from aether_executor.scanners import ScannerSet, neutralise_suppressions, run_scanner


def main(src: str) -> int:
    with tempfile.TemporaryDirectory() as tmp:
        tree = Path(tmp) / "tree"
        shutil.copytree(src, tree)
        # The fixture carries suppression files and markers that would hide every seeded finding (final review C-1).
        assert sorted(neutralise_suppressions(tree)) == [".gitleaksignore", ".semgrepignore", "osv-scanner.toml"]
        paths = {n: shutil.which(n) for n in ("gitleaks", "semgrep", "osv-scanner")}
        scanners = ScannerSet(paths=paths, timeout_s=600)
        out = {n: run_scanner(n, tree, scanners) for n in paths}
    summary = {}
    for n, o in out.items():
        summary[n] = (o.status, o.version, [(f["ruleId"], f["severity"], f.get("file")) for f in o.findings])
    print(json.dumps(summary, indent=1))
    assert all(o.status == "ok" for o in out.values()), "every scanner must run ok"
    assert ("aether.js-command-injection", "HIGH", "src/middleware/auth.ts") in summary["semgrep"][2]
    # IN-158: RegExp.prototype.exec and a query's exec() run no shell (LW-62 was blocked three times on one).
    assert not [f for f in summary["semgrep"][2] if f[2] == "src/redact.ts"], "redact.ts has no shell command"
    lines = [f["line"] for f in out["semgrep"].findings if f["ruleId"] == "aether.js-command-injection"]
    assert len(lines) == 2, f"both seeded shell commands (import and require) are found: {lines}"
    assert ("gitleaks.generic-api-key", "HIGH", "src/middleware/auth.ts") in summary["gitleaks"][2]
    assert b"hX9q2LmZ7vR4tB8nW3kY6pD1sF5jC0aE" not in out["gitleaks"].report
    assert any(r.startswith("osv.GHSA-") and s == "HIGH" for r, s, _ in summary["osv-scanner"][2])
    return 0


sys.exit(main(sys.argv[1]))
