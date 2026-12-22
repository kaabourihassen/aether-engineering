"""Claude Code tool sessions (IN-70, IN-71).

With the Claude Code provider the inner tool loop runs inside the ``claude`` process: the runtime offers the
workspace tools as the MCP server ``aether`` and answers every call itself. ``BridgeServer`` is the runtime side of
``mcp_bridge``: a 127.0.0.1 listener on a random port that accepts one connection carrying the session's secret and
answers JSON-RPC (``initialize``, ``tools/list``, ``tools/call``, ``ping``). ``ClaudeCodeSession`` runs the turns:
the first one starts the session, later ones (verify feedback, the final report) ``--resume`` it.

Claude Code is offered nothing else: no built-in tools, and ``--allowedTools`` lists only the ``mcp__aether__*``
tools the run's capabilities allow, with ``--permission-mode dontAsk`` (anything else is denied, never prompted).
The init event's tool list is checked: a session exposing any other tool is killed.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import secrets
import shutil
import sys
import tempfile
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol, runtime_checkable

from aether_runtime.llm.claude_code import (
    check_result,
    child_env,
    isolation_args,
    parse_result,
    usage_response,
)
from aether_runtime.llm.client import LlmFatal, LlmUnavailable, ModelResponse, ToolSpec
from aether_runtime.redaction import scrub

SERVER = "aether"
PREFIX = f"mcp__{SERVER}__"
BRIDGE_SCRIPT = Path(__file__).resolve().parent.parent / "mcp_bridge.py"
DEFAULT_PROTOCOL = "2025-06-18"
STRUCTURED_TOOL = "StructuredOutput"
# One JSON-RPC or stream-json line can carry a whole file (writes up to 1 MiB, JSON-escaped): final review I1.
STREAM_LIMIT = 16 * 1024 * 1024
KILL_WAIT_S = 10.0


@dataclass
class ToolResult:
    content: str
    is_error: bool


class ToolHandler(Protocol):
    def specs(self) -> list[ToolSpec]: ...

    async def call(self, name: str, arguments: dict[str, Any]) -> ToolResult: ...

    def stop_reason(self) -> str | None:
        """Set when the run must end now (a cancel or pause directive, too many policy denials)."""
        ...


Stopped = Literal["done", "max_steps", "stopped"]


class _Session(Protocol):
    async def __aenter__(self) -> Any: ...

    async def __aexit__(self, *exc: object) -> None: ...

    async def turn(
        self, prompt: str, *, output_schema: dict[str, Any] | None = None, timeout_s: float | None = None
    ) -> SessionResult: ...


@runtime_checkable
class ToolSessionClient(Protocol):
    """A model client that runs the tool loop itself (Claude Code, IN-71)."""

    def open_session(
        self,
        *,
        model: str,
        system: list[str],
        effort: str,
        handler: ToolHandler,
        max_tool_calls: int,
        timeout_s: float | None = None,
        on_message: Callable[[ModelResponse], Awaitable[None]] | None = None,
    ) -> _Session: ...


@dataclass
class SessionResult:
    session_id: str | None
    text: str
    structured: Any
    response: ModelResponse
    stopped: Stopped
    tool_calls: int


class BridgeServer:
    """The runtime end of the MCP bridge for one session."""

    def __init__(self, handler: ToolHandler, *, max_tool_calls: int, on_stop: Callable[[], None]) -> None:
        self.handler = handler
        self.max_tool_calls = max_tool_calls
        self.secret = secrets.token_hex(32)
        self.tool_calls = 0
        self.stopped: Stopped = "done"
        self._on_stop = on_stop
        self._server: asyncio.Server | None = None
        self.port = 0

    async def start(self) -> None:
        self._server = await asyncio.start_server(self._serve, "127.0.0.1", 0, limit=STREAM_LIMIT)
        self.port = self._server.sockets[0].getsockname()[1]

    async def close(self) -> None:
        if self._server:
            self._server.close()
            with contextlib.suppress(Exception):
                await self._server.wait_closed()

    def set_on_stop(self, fn: Callable[[], None]) -> None:
        self._on_stop = fn

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            first = await asyncio.wait_for(reader.readline(), 30)
            if first.decode("ascii", "replace").strip() != self.secret:
                return
            while line := await reader.readline():
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                reply = await self.handle(msg)
                if reply is not None:
                    writer.write(json.dumps(reply).encode("utf-8") + b"\n")
                    await writer.drain()
        except (ConnectionError, TimeoutError, asyncio.IncompleteReadError, ValueError):
            pass  # ValueError: a line past STREAM_LIMIT; the session then fails its tool calls and verify reports it
        finally:
            writer.close()
            with contextlib.suppress(Exception):
                await writer.wait_closed()

    async def handle(self, msg: dict[str, Any]) -> dict[str, Any] | None:
        method = msg.get("method")
        if "id" not in msg:
            return None  # a notification (notifications/initialized, cancelled …)
        mid = msg["id"]
        params = msg.get("params") or {}
        if method == "initialize":
            return _ok(
                mid,
                {
                    "protocolVersion": params.get("protocolVersion") or DEFAULT_PROTOCOL,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": SERVER, "version": "1.0.0"},
                },
            )
        if method == "ping":
            return _ok(mid, {})
        if method == "tools/list":
            tools = [
                {"name": s.name, "description": s.description, "inputSchema": s.input_schema}
                for s in self.handler.specs()
            ]
            return _ok(mid, {"tools": tools})
        if method == "tools/call":
            return _ok(mid, await self._call(str(params.get("name", "")), params.get("arguments") or {}))
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"method not found: {method}"}}

    async def _call(self, name: str, arguments: Any) -> dict[str, Any]:
        if self.stopped != "done":
            return _tool_text("The session is ending; no more tool calls.", error=True)
        if self.tool_calls >= self.max_tool_calls:
            self.stopped = "max_steps"
            self._on_stop()
            return _tool_text("Step limit reached.", error=True)
        self.tool_calls += 1
        result = await self.handler.call(name, arguments if isinstance(arguments, dict) else {})
        if self.handler.stop_reason():
            self.stopped = "stopped"
            self._on_stop()
        return _tool_text(result.content, error=result.is_error)


def _ok(mid: Any, result: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def _tool_text(text: str, *, error: bool) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": text}], "isError": error}


@dataclass
class ClaudeCodeSession:
    """One Claude Code conversation for one run; ``async with`` owns its config dir and bridge."""

    command: Sequence[str]
    oauth_token: str | None
    model: str
    system: list[str]
    effort: str
    handler: ToolHandler
    max_tool_calls: int
    timeout_s: float
    # Final review I4: called with each model message's usage as it arrives (deduplicated by message id), so the
    # run's cost and output-token limits apply inside a turn; whatever it raises stops the turn.
    on_message: Callable[[ModelResponse], Awaitable[None]] | None = None
    session_id: str | None = None
    usage_calls: list[ModelResponse] = field(default_factory=list)
    _home: Path | None = None
    _tmp: tempfile.TemporaryDirectory[str] | None = None
    _bridge: BridgeServer | None = None
    _proc: asyncio.subprocess.Process | None = None

    async def __aenter__(self) -> ClaudeCodeSession:
        self._tmp = tempfile.TemporaryDirectory(prefix="aether-ccs-")
        self._home = Path(self._tmp.name)
        self._bridge = BridgeServer(self.handler, max_tool_calls=self.max_tool_calls, on_stop=self._kill)
        await self._bridge.start()
        (self._home / "bridge.secret").write_text(self._bridge.secret, encoding="utf-8")
        return self

    async def __aexit__(self, *exc: object) -> None:
        self._kill()
        if self._proc:
            with contextlib.suppress(Exception):
                await self._proc.wait()
        if self._bridge:
            await self._bridge.close()
        if self._tmp:
            # On Windows a just-killed child can hold the directory briefly.
            for _ in range(10):
                try:
                    shutil.rmtree(self._tmp.name)
                    break
                except FileNotFoundError:
                    break
                except OSError:
                    await asyncio.sleep(0.2)

    @property
    def tool_calls(self) -> int:
        return self._bridge.tool_calls if self._bridge else 0

    def _kill(self) -> None:
        if self._proc and self._proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                self._proc.kill()

    def args(self, *, output_schema: dict[str, Any] | None) -> list[str]:
        assert self._home and self._bridge
        mcp = {
            "mcpServers": {
                SERVER: {
                    "type": "stdio",
                    "command": sys.executable,
                    "args": ["-I", str(BRIDGE_SCRIPT), str(self._bridge.port), str(self._home / "bridge.secret")],
                }
            }
        }
        allowed = ",".join(PREFIX + s.name for s in self.handler.specs())
        args = [
            *isolation_args(model=self.model, effort=self.effort, system=self.system),
            "--output-format",
            "stream-json",
            "--verbose",
            "--mcp-config",
            json.dumps(mcp),
            "--permission-mode",
            "dontAsk",
        ]
        if allowed:
            args += ["--allowedTools", allowed]
        if self.session_id:
            args += ["--resume", self.session_id]
        if output_schema is not None:
            args += ["--json-schema", json.dumps(output_schema)]
        return args

    async def turn(
        self, prompt: str, *, output_schema: dict[str, Any] | None = None, timeout_s: float | None = None
    ) -> SessionResult:
        """One turn. ``timeout_s`` is this turn's deadline (the caller's remaining wall clock, final review I3)."""
        assert self._home and self._bridge
        limit_s = timeout_s if timeout_s is not None else self.timeout_s
        started = time.monotonic()
        try:
            self._proc = await asyncio.create_subprocess_exec(
                *self.command,
                *self.args(output_schema=output_schema),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=str(self._home),
                env=child_env(self._home, self.oauth_token),
                limit=STREAM_LIMIT,
            )
        except (FileNotFoundError, PermissionError, NotADirectoryError) as exc:
            raise LlmFatal(f"CLAUDE_CODE_NOT_INSTALLED: cannot run {self.command[0]}: {exc}") from exc
        proc = self._proc
        assert proc.stdin and proc.stdout and proc.stderr
        stderr_task = asyncio.create_task(proc.stderr.read())
        try:
            proc.stdin.write(prompt.encode("utf-8"))
            await proc.stdin.drain()
            proc.stdin.close()
            result = await asyncio.wait_for(
                self._read_events(proc.stdout, structured=output_schema is not None), limit_s
            )
        except TimeoutError as exc:
            raise LlmUnavailable(f"Claude Code session turn exceeded {limit_s:.0f} s and was killed") from exc
        except ValueError as exc:  # a stream-json line past STREAM_LIMIT (LimitOverrunError surfaces as ValueError)
            raise LlmUnavailable("Claude Code wrote an output line past the stream limit; the turn was killed") from exc
        except ConnectionError as exc:
            raise LlmUnavailable(f"Claude Code exited before reading its prompt: {exc}") from exc
        finally:
            # Final review I2: whatever ended the read (an error, a limit raised while metering, a cancellation),
            # the process is killed and the waits are bounded.
            await self._reap(proc, stderr_task)
        err = stderr_task.result() if stderr_task.done() and not stderr_task.cancelled() else b""
        stopped = self._bridge.stopped
        if result is None:
            if stopped != "done":
                empty = usage_response({}, model=self.model, text="", latency_ms=_ms(started))
                return SessionResult(self.session_id, "", None, empty, stopped, self.tool_calls)
            result = parse_result(proc.returncode or 0, b"", err)
        check_result(result)
        self.session_id = str(result.get("session_id") or self.session_id or "") or None
        structured = result.get("structured_output")
        text = (
            json.dumps(structured)
            if output_schema is not None and structured is not None
            else str(result.get("result") or "")
        )
        # With on_message the usage was metered message by message; the turn's response then carries none.
        source: dict[str, Any] = {} if self.on_message else result
        response = usage_response(source, model=self.model, text=text, latency_ms=_ms(started))
        self.usage_calls.append(response)
        return SessionResult(self.session_id, text, structured, response, stopped, self.tool_calls)

    async def _reap(self, proc: asyncio.subprocess.Process, stderr_task: asyncio.Task[bytes]) -> None:
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
        with contextlib.suppress(TimeoutError, ProcessLookupError):
            await asyncio.shield(asyncio.wait_for(proc.wait(), KILL_WAIT_S))
        if not stderr_task.done():
            with contextlib.suppress(TimeoutError, asyncio.CancelledError):
                await asyncio.wait_for(asyncio.shield(stderr_task), 1.0)
        if not stderr_task.done():
            stderr_task.cancel()

    async def _read_events(self, stdout: asyncio.StreamReader, *, structured: bool) -> dict[str, Any] | None:
        # --json-schema adds Claude Code's own StructuredOutput tool (how the validated reply is returned).
        builtin = {STRUCTURED_TOOL} if structured else set()
        result: dict[str, Any] | None = None
        pending: dict[str, Any] | None = None  # the latest event of the current model message

        async def flush() -> None:
            nonlocal pending
            msg, pending = pending, None
            if msg is not None and self.on_message is not None:
                served = str(msg.get("model") or self.model)
                await self.on_message(
                    usage_response({"usage": msg.get("usage") or {}}, model=served, text="", latency_ms=0)
                )

        while line := await stdout.readline():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            kind = event.get("type")
            if kind == "system" and event.get("subtype") == "init":
                self.session_id = event.get("session_id") or self.session_id
                foreign = [t for t in event.get("tools") or [] if not str(t).startswith(PREFIX) and t not in builtin]
                if foreign:
                    raise LlmFatal(
                        f"Claude Code session exposed tools outside the platform's: {scrub(str(foreign))[:300]}"
                    )
            elif kind == "assistant":
                msg = event.get("message") or {}
                if pending is not None and msg.get("id") != pending.get("id"):
                    await flush()
                if msg.get("usage"):
                    pending = msg
            elif kind == "result":
                await flush()
                result = event
        await flush()
        return result


def _ms(started: float) -> int:
    return int((time.monotonic() - started) * 1000)
