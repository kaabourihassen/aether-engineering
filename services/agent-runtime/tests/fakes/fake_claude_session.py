"""A stand-in for `claude -p --output-format stream-json` with an MCP server, for tool-session tests.

`python fake_claude_session.py <config.json> <claude args...>`: starts the MCP server named in --mcp-config, sends
initialize / tools/list, then one tools/call per scripted call, and prints a stream-json transcript. The config:
``{"log": path, "calls": [{"name", "arguments"}], "extra_tools": [...], "result": {...}, "session_id": "s-1"}``.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any


def main() -> None:
    config = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    args = sys.argv[2:]
    prompt = sys.stdin.read()
    mcp = json.loads(args[args.index("--mcp-config") + 1])
    server = mcp["mcpServers"]["aether"]
    proc = subprocess.Popen([server["command"], *server["args"]], stdin=subprocess.PIPE, stdout=subprocess.PIPE)  # noqa: S603
    assert proc.stdin and proc.stdout
    seq = 0

    def rpc(method: str, params: dict[str, Any]) -> Any:
        nonlocal seq
        seq += 1
        proc.stdin.write(
            (json.dumps({"jsonrpc": "2.0", "id": seq, "method": method, "params": params}) + "\n").encode()
        )
        proc.stdin.flush()
        line = proc.stdout.readline()
        return json.loads(line) if line else None

    rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "fake"}})
    proc.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    proc.stdin.flush()
    listed = rpc("tools/list", {})
    names = [t["name"] for t in listed["result"]["tools"]]
    sid = config.get("session_id", "s-1")
    tools = [f"mcp__aether__{n}" for n in names] + config.get("extra_tools", [])
    print(json.dumps({"type": "system", "subtype": "init", "session_id": sid, "tools": tools}), flush=True)
    for m in config.get("messages", []):
        msg = {
            "id": m["id"],
            "model": "claude-opus-5-5",
            "usage": m["usage"],
            "content": [{"type": "text", "text": "x"}],
        }
        print(json.dumps({"type": "assistant", "message": msg}), flush=True)
    if config.get("flood"):
        print("x" * int(config["flood"]), flush=True)
    if config.get("sleep"):
        import time

        time.sleep(float(config["sleep"]))
    replies = []
    for call in config.get("calls", []):
        print(
            json.dumps({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": call["name"]}]}}),
            flush=True,
        )
        replies.append(rpc("tools/call", {"name": call["name"], "arguments": call.get("arguments", {})}))
    unknown = rpc("resources/list", {})
    if config.get("log"):
        Path(config["log"]).write_text(
            json.dumps({"argv": args, "prompt": prompt, "listed": listed, "replies": replies, "unknown": unknown}),
            encoding="utf-8",
        )
    proc.stdin.close()
    proc.wait(timeout=10)
    result = {
        "type": "result",
        "subtype": "success",
        "is_error": False,
        "stop_reason": "end_turn",
        "session_id": sid,
        "result": "done",
        "usage": {"input_tokens": 3, "output_tokens": 4},
        **config.get("result", {}),
    }
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
