"""A stand-in for the `claude` CLI in tests: `python fake_claude.py <config.json> <claude args...>`.

The config names a log file (argv, stdin, environment keys and cwd are written to it) and what to do:
``{"log": path, "result": {...}}`` prints that result as the CLI's JSON output; ``{"sleep": seconds}`` hangs.
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path


def main() -> None:
    config = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    args = sys.argv[2:]
    stdin = sys.stdin.read()
    if config.get("log"):
        Path(config["log"]).write_text(
            json.dumps({"argv": args, "stdin": stdin, "env": dict(os.environ), "cwd": os.getcwd()}), encoding="utf-8"
        )
    if config.get("sleep"):
        time.sleep(float(config["sleep"]))
    if config.get("stderr"):
        sys.stderr.write(config["stderr"])
    sys.stdout.write(json.dumps(config.get("result", {})))
    sys.exit(int(config.get("exit", 0)))


if __name__ == "__main__":
    main()
