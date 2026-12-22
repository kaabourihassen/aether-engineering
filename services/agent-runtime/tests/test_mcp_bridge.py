"""Claude Code tool sessions through the MCP bridge (IN-70), against a fake CLI that speaks MCP."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import pytest
from aether_runtime.llm import LlmFatal, ToolSpec
from aether_runtime.llm.claude_code import ClaudeCodeModelClient
from aether_runtime.llm.tool_session import BridgeServer, ToolResult

FAKE = Path(__file__).parent / "fakes" / "fake_claude_session.py"
SPEC = {"type": "object", "properties": {"path": {"type": "string"}}}


class Handler:
    def __init__(
        self, names: tuple[str, ...] = ("ws_read_file", "ws_list_files"), stop_after: int | None = None
    ) -> None:
        self.names = names
        self.calls: list[tuple[str, dict[str, Any], str]] = []
        self.token = "tok-1"
        self.stop_after = stop_after

    def specs(self) -> list[ToolSpec]:
        return [ToolSpec(name=n, description=f"{n} tool", input_schema=SPEC) for n in self.names]

    async def call(self, name: str, arguments: dict[str, Any]) -> ToolResult:
        self.calls.append((name, arguments, self.token))
        self.token = f"tok-{len(self.calls) + 1}"  # the capability token renews between calls
        return ToolResult(f"{name} ok", name == "ws_fail")

    def stop_reason(self) -> str | None:
        return "cancel" if self.stop_after is not None and len(self.calls) >= self.stop_after else None


def session(
    tmp_path: Path, config: dict[str, Any], handler: Handler, max_tool_calls: int = 20, **kw: Any
) -> tuple[Any, Path]:
    log = tmp_path / "log.json"
    cfg = tmp_path / "cfg.json"
    cfg.write_text(json.dumps({"log": str(log), **config}), encoding="utf-8")
    client = ClaudeCodeModelClient([sys.executable, str(FAKE), str(cfg)], "oauth-token-value-123")
    return client.open_session(
        model="claude-opus-5-5", system=["sys"], effort="high", handler=handler, max_tool_calls=max_tool_calls, **kw
    ), log


def logged(log: Path) -> dict[str, Any]:
    return json.loads(log.read_text(encoding="utf-8"))


async def test_tools_are_listed_and_called_through_the_runtime_with_the_current_token(tmp_path: Path) -> None:
    h = Handler()
    calls = [{"name": "ws_list_files"}, {"name": "ws_read_file", "arguments": {"path": "a.ts"}}]
    s, log = session(tmp_path, {"calls": calls}, h)
    async with s:
        r = await s.turn("work the task")
    entry = logged(log)
    assert [t["name"] for t in entry["listed"]["result"]["tools"]] == ["ws_read_file", "ws_list_files"]
    assert [c[0] for c in h.calls] == ["ws_list_files", "ws_read_file"]
    assert [c[2] for c in h.calls] == ["tok-1", "tok-2"]  # each call saw the token current at that moment
    assert entry["replies"][1]["result"] == {"content": [{"type": "text", "text": "ws_read_file ok"}], "isError": False}
    assert entry["unknown"]["error"]["code"] == -32601
    assert entry["prompt"] == "work the task"
    assert (r.stopped, r.tool_calls, r.session_id, r.text) == ("done", 2, "s-1", "done")


async def test_argv_offers_only_the_aether_server_and_the_allowed_tools(tmp_path: Path) -> None:
    s, log = session(tmp_path, {}, Handler(names=("ws_read_file",)))
    async with s:
        await s.turn("go")
    argv = logged(log)["argv"]
    pairs = {argv[i]: argv[i + 1] for i in range(len(argv) - 1) if argv[i].startswith("--")}
    assert list(json.loads(pairs["--mcp-config"])["mcpServers"]) == ["aether"]
    assert pairs["--allowedTools"] == "mcp__aether__ws_read_file"
    assert pairs["--permission-mode"] == "dontAsk"
    assert pairs["--tools"] == ""
    assert pairs["--output-format"] == "stream-json"
    assert "--strict-mcp-config" in argv
    assert "--resume" not in argv


async def test_a_session_exposing_another_tool_is_killed(tmp_path: Path) -> None:
    s, _ = session(tmp_path, {"extra_tools": ["Bash"]}, Handler())
    async with s:
        with pytest.raises(LlmFatal, match="outside the platform"):
            await s.turn("go")


async def test_structured_output_tool_is_accepted_only_with_a_schema(tmp_path: Path) -> None:
    schema = {"type": "object"}
    s, _log = session(
        tmp_path, {"extra_tools": ["StructuredOutput"], "result": {"structured_output": {"a": 1}}}, Handler()
    )
    async with s:
        r = await s.turn("report", output_schema=schema)
        assert r.structured == {"a": 1} and json.loads(r.text) == {"a": 1}
        with pytest.raises(LlmFatal):
            await s.turn("again")  # no schema: StructuredOutput is foreign


async def test_later_turns_resume_the_session(tmp_path: Path) -> None:
    s, log = session(tmp_path, {"session_id": "s-42"}, Handler())
    async with s:
        await s.turn("first")
        await s.turn("feedback")
    argv = logged(log)["argv"]
    assert argv[argv.index("--resume") + 1] == "s-42"


async def test_the_step_limit_stops_the_session(tmp_path: Path) -> None:
    h = Handler()
    s, _ = session(tmp_path, {"calls": [{"name": "ws_list_files"}] * 5}, h, max_tool_calls=3)
    async with s:
        r = await s.turn("go")
    assert r.stopped == "max_steps"
    assert len(h.calls) == 3


async def test_a_stop_reason_from_the_handler_stops_the_session(tmp_path: Path) -> None:
    h = Handler(stop_after=1)
    s, _ = session(tmp_path, {"calls": [{"name": "ws_list_files"}] * 4}, h)
    async with s:
        r = await s.turn("go")
    assert r.stopped == "stopped"
    assert len(h.calls) == 1


async def test_the_bridge_refuses_a_wrong_secret() -> None:
    bridge = BridgeServer(Handler(), max_tool_calls=5, on_stop=lambda: None)
    await bridge.start()
    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", bridge.port)
        writer.write(
            b"not-the-secret\n" + json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).encode() + b"\n"
        )
        await writer.drain()
        assert await asyncio.wait_for(reader.read(), 5) == b""
        writer.close()
    finally:
        await bridge.close()


async def test_the_session_directory_is_removed(tmp_path: Path) -> None:
    s, _ = session(tmp_path, {}, Handler())
    async with s:
        await s.turn("go")
        home = s._home
        assert home is not None and home.exists()
    assert not home.exists()


async def test_a_tool_call_line_over_64_kib_is_handled(tmp_path: Path) -> None:
    """Final review I1: file writes up to 1 MiB arrive as one JSON-RPC line."""
    h = Handler(names=("ws_write_file",))
    big = {"name": "ws_write_file", "arguments": {"path": "a.ts", "content": "y" * 300_000}}
    s, log = session(tmp_path, {"calls": [big, {"name": "ws_write_file", "arguments": {"path": "b"}}]}, h)
    async with s:
        r = await s.turn("go")
    assert len(h.calls) == 2 and len(h.calls[0][1]["content"]) == 300_000
    assert logged(log)["replies"][1]["result"]["isError"] is False
    assert r.stopped == "done"


async def test_an_oversized_output_line_is_transient_and_kills_the_process(tmp_path: Path, monkeypatch: Any) -> None:
    """Final review I2: a line past the stream limit must not hang or surface as a crash."""
    import aether_runtime.llm.tool_session as ts
    from aether_runtime.llm import LlmUnavailable

    monkeypatch.setattr(ts, "STREAM_LIMIT", 64 * 1024)
    s, _ = session(tmp_path, {"flood": 200_000, "sleep": 30}, Handler())
    async with s:
        with pytest.raises(LlmUnavailable):
            await asyncio.wait_for(s.turn("go"), 15)
        assert s._proc is not None and s._proc.returncode is not None


async def test_a_cancelled_turn_kills_the_process(tmp_path: Path) -> None:
    s, _ = session(tmp_path, {"sleep": 30}, Handler())
    async with s:
        task = asyncio.create_task(s.turn("go"))
        await asyncio.sleep(1.5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 10)
        assert s._proc is not None and s._proc.returncode is not None


async def test_each_turn_gets_its_own_deadline(tmp_path: Path) -> None:
    """Final review I3: the timeout is per turn, from the caller's remaining wall clock."""
    from aether_runtime.llm import LlmUnavailable

    s, _ = session(tmp_path, {"sleep": 30}, Handler())
    async with s:
        with pytest.raises(LlmUnavailable):
            await asyncio.wait_for(s.turn("go", timeout_s=1), 10)


async def test_every_model_message_is_metered_as_it_arrives(tmp_path: Path) -> None:
    """Final review I4: usage per assistant message (deduplicated by id), so limits apply inside a turn."""
    seen: list[Any] = []

    async def on_message(resp: Any) -> None:
        seen.append(resp)

    msgs = [
        {"id": "m1", "usage": {"input_tokens": 10, "output_tokens": 2}},
        {"id": "m1", "usage": {"input_tokens": 10, "output_tokens": 5}},
        {"id": "m2", "usage": {"input_tokens": 3, "output_tokens": 7, "cache_read_input_tokens": 100}},
    ]
    s, _ = session(tmp_path, {"messages": msgs}, Handler(), on_message=on_message)
    async with s:
        await s.turn("go")
    assert [(r.input_tokens, r.output_tokens, r.cache_read_tokens) for r in seen] == [(10, 5, 0), (3, 7, 100)]


async def test_a_limit_raised_while_metering_stops_the_turn(tmp_path: Path) -> None:
    class Over(Exception):
        pass

    async def on_message(resp: Any) -> None:
        raise Over

    msgs = [{"id": "m1", "usage": {"input_tokens": 1, "output_tokens": 1}}, {"id": "m2", "usage": {}}]
    s, _ = session(tmp_path, {"messages": msgs, "sleep": 30}, Handler(), on_message=on_message)
    async with s:
        with pytest.raises(Over):
            await asyncio.wait_for(s.turn("go"), 10)
        assert s._proc is not None and s._proc.returncode is not None


def test_the_windows_npm_shim_resolves_to_the_native_executable(tmp_path: Path, monkeypatch: Any) -> None:
    """Final review I5: killing cmd.exe would leave claude running; run claude.exe directly."""
    import aether_runtime.llm.claude_code as cc

    shim = tmp_path / "claude.cmd"
    shim.write_text("@echo off", encoding="utf-8")
    native = tmp_path / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
    native.parent.mkdir(parents=True)
    native.write_bytes(b"MZ")
    monkeypatch.setattr(cc.shutil, "which", lambda _: str(shim))
    monkeypatch.setattr(cc.sys, "platform", "win32")
    assert cc.ClaudeCodeModelClient.from_settings("claude", None)._command == [str(native)]
