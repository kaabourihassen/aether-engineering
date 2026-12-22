"""A stand-in scanner for tests: `python scanner_standin.py <mode> [<fixture> <exit>] <scanner args...>`.

replay <fixture> <exit>: prints a recorded real report (tests/fixtures/scanners) and exits with <exit>.
list: prints a gitleaks-format report naming every file under the scanned directory (to see what was exported).
empty <exit>: prints nothing. garbage: prints text that is not JSON. sleep: never finishes in time.
The `version` and `--version` calls print the pinned versions.
"""

import json
import os
import sys
import time
from pathlib import Path

HERE = Path(__file__).parent / "fixtures" / "scanners"


def main() -> int:
    args = sys.argv[1:]
    if args[-1] == "version":
        print("8.30.1")
        return 0
    if args[-1] == "--version":
        print("osv-scanner version: 2.8.1\ncommit: n/a")
        return 0
    mode = args[0]
    if mode == "replay":
        sys.stdout.write((HERE / args[1]).read_text(encoding="utf-8"))
        return int(args[2])
    if mode == "list":
        root = Path(args[args.index("dir") + 1])
        found = [
            {"RuleID": "seen", "Description": "seen", "File": str(Path(d) / f), "StartLine": 1}
            for d, _, files in os.walk(root)
            for f in files
        ]
        print(json.dumps(found))
        return 0
    if mode == "empty":
        return int(args[1])
    if mode == "garbage":
        print("this is not json")
        return 0
    if mode == "sleep":
        time.sleep(30)
        return 0
    return 2


sys.exit(main())
