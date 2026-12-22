"""Stdio MCP relay between a Claude Code session and the agent runtime (IN-70).

Claude Code starts this script as the session's only MCP server (``python -I mcp_bridge.py <port> <secret file>``).
It holds no logic and no credentials besides the per-session secret: it connects to the runtime's listener on
127.0.0.1, sends the secret as its first line, then relays newline-delimited JSON-RPC both ways. Every tool call is
answered by the runtime process, which runs it through ``WorkspaceTools`` with the run's current capability token.

Standard library only, so it can run isolated (``-I``) from any environment.
"""

from __future__ import annotations

import socket
import sys
import threading
from pathlib import Path


def _pump_stdin(sock: socket.socket) -> None:
    try:
        for line in sys.stdin.buffer:
            sock.sendall(line if line.endswith(b"\n") else line + b"\n")
    except OSError:
        pass
    finally:
        try:
            sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def main(argv: list[str]) -> int:
    port = int(argv[1])
    secret = Path(argv[2]).read_text(encoding="utf-8").strip()
    sock = socket.create_connection(("127.0.0.1", port), timeout=30)
    sock.settimeout(None)
    sock.sendall(secret.encode("ascii") + b"\n")
    threading.Thread(target=_pump_stdin, args=(sock,), daemon=True).start()
    reader = sock.makefile("rb")
    out = sys.stdout.buffer
    for line in reader:
        out.write(line)
        out.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
