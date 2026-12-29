"""A stand-in scanner for tests: `python scanner_standin.py <mode> [<fixture> <exit>] <scanner args...>`.

replay <fixture> <exit>: prints a recorded real report (tests/fixtures/scanners) and exits with <exit>.
list: prints a gitleaks-format report naming every file under the scanned directory (to see what was exported).
logged <log> <fixture> <exit>: appends "download" or "offline" (whether --download-offline-databases was passed)
and the scanned tree's file names to <log>, then replays.
nodb <log> <fixture> <exit>: the same, but without the download flag it fails as osv-scanner does when no offline
database is cached (exit 127).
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
    if mode in ("logged", "nodb"):
        download = "--download-offline-databases" in args
        root = Path(args[args.index("-r") + 1])
        names = sorted(f for _, _, files in os.walk(root) for f in files)
        with open(args[1], "a", encoding="utf-8") as log:
            log.write(("download" if download else "offline") + " " + ",".join(names) + "\n")
        if mode == "nodb" and not download:
            sys.stderr.write(
                "could not load db for npm ecosystem: no offline version of the OSV database is available\n"
            )
            return 127
        sys.stdout.write((HERE / args[2]).read_text(encoding="utf-8"))
        return int(args[3])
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
