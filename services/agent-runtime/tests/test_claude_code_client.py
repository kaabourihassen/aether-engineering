"""ClaudeCodeModelClient single-shot calls against a fake `claude` CLI (IN-68, IN-69)."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

import pytest
from aether_runtime.llm import LlmFatal, LlmUnavailable, ModelRefused, ToolSpec
from aether_runtime.llm.claude_code import ClaudeCodeModelClient

FAKE = Path(__file__).parent / "fakes" / "fake_claude.py"
TOKEN = "sk-ant-oat01-" + "x" * 40
SCHEMA = {"type": "object", "properties": {"ok": {"type": "boolean"}}, "required": ["ok"]}


def ok_result(**over: Any) -> dict[str, Any]:
    return {
        "type": "result",
        "subtype": "success",
        "is_error": False,
        "stop_reason": "end_turn",
        "result": '{"ok": true}',
        "structured_output": {"ok": True},
        "session_id": "s-1",
        "usage": {
            "input_tokens": 12,
            "output_tokens": 34,
            "cache_read_input_tokens": 5,
            "cache_creation_input_tokens": 7,
        },
        "modelUsage": {"claude-opus-5-5": {"inputTokens": 12}},
        "api_error_status": None,
        **over,
    }


def client(tmp_path: Path, config: dict[str, Any], **kw: Any) -> tuple[ClaudeCodeModelClient, Path]:
    log = tmp_path / "log.json"
    cfg = tmp_path / "cfg.json"
    cfg.write_text(json.dumps({"log": str(log), **config}), encoding="utf-8")
    return ClaudeCodeModelClient([sys.executable, str(FAKE), str(cfg)], TOKEN, **kw), log


async def call(c: ClaudeCodeModelClient, **over: Any) -> Any:
    args: dict[str, Any] = {
        "model": "claude-opus-5-5",
        "system": ["constitution", "agent prompt"],
        "messages": [{"role": "user", "content": "Plan this."}],
        "output_schema": SCHEMA,
        "max_tokens": 8000,
        "effort": "high",
        **over,
    }
    return await c.complete(**args)


def logged(log: Path) -> dict[str, Any]:
    return json.loads(log.read_text(encoding="utf-8"))


async def test_argv_carries_the_isolation_flags_model_effort_and_schema(tmp_path: Path) -> None:
    c, log = client(tmp_path, {"result": ok_result()})
    await call(c)
    argv = logged(log)["argv"]
    assert argv[0] == "-p"
    for flag in ("--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"):
        assert flag in argv
    pairs = {argv[i]: argv[i + 1] for i in range(len(argv) - 1) if argv[i].startswith("--")}
    assert pairs["--tools"] == ""
    assert pairs["--setting-sources"] == ""
    assert pairs["--output-format"] == "json"
    assert pairs["--model"] == "claude-opus-5-5"
    assert pairs["--effort"] == "high"
    assert pairs["--system-prompt"] == "constitution\n\nagent prompt"
    assert json.loads(pairs["--json-schema"]) == SCHEMA


async def test_the_environment_holds_only_the_allowed_variables(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-should-not-pass")
    monkeypatch.setenv("RUNTIME_SERVICE_TOKEN", "service-token-should-not-pass")
    c, log = client(tmp_path, {"result": ok_result()})
    await call(c)
    entry = logged(log)
    env = entry["env"]
    assert env["CLAUDE_CODE_OAUTH_TOKEN"] == TOKEN
    assert env["DISABLE_AUTOUPDATER"] == "1"
    assert env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] == "1"
    assert "ANTHROPIC_API_KEY" not in env and "RUNTIME_SERVICE_TOKEN" not in env
    assert env["CLAUDE_CONFIG_DIR"].startswith(entry["cwd"])
    assert not os.path.exists(entry["cwd"])  # noqa: ASYNC240 — the per-call directory is removed afterwards


async def test_structured_output_becomes_the_text_and_usage_maps(tmp_path: Path) -> None:
    c, _ = client(tmp_path, {"result": ok_result(result="ignored prose")})
    resp = await call(c)
    assert json.loads(resp.text) == {"ok": True}
    assert (resp.input_tokens, resp.output_tokens, resp.cache_read_tokens, resp.cache_write_tokens) == (12, 34, 5, 7)
    assert resp.model == "claude-opus-5-5"
    assert resp.stop_reason == "end_turn"


async def test_without_a_schema_the_result_text_is_returned(tmp_path: Path) -> None:
    c, log = client(tmp_path, {"result": ok_result(result="plain", structured_output=None)})
    resp = await call(c, output_schema=None)
    assert resp.text == "plain"
    assert "--json-schema" not in logged(log)["argv"]


async def test_a_repair_turn_renders_the_previous_reply(tmp_path: Path) -> None:
    c, log = client(tmp_path, {"result": ok_result()})
    messages = [
        {"role": "user", "content": "Plan this."},
        {"role": "assistant", "content": [{"type": "thinking", "thinking": "x"}, {"type": "text", "text": "{bad"}]},
        {"role": "user", "content": "Your previous output was rejected."},
    ]
    await call(c, messages=messages)
    stdin = logged(log)["stdin"]
    assert (
        stdin.index("Plan this.") < stdin.index("<previous_reply>\n{bad\n</previous_reply>") < stdin.index("rejected")
    )


@pytest.mark.parametrize("status", [429, 500, 529])
async def test_overload_and_server_errors_are_transient(tmp_path: Path, status: int) -> None:
    c, _ = client(
        tmp_path, {"result": ok_result(is_error=True, subtype="error", api_error_status=status, result="busy")}
    )
    with pytest.raises(LlmUnavailable):
        await call(c)


async def test_an_authentication_failure_is_fatal_and_never_shows_the_token(tmp_path: Path) -> None:
    res = ok_result(is_error=True, api_error_status=401, result=f"Invalid token {TOKEN}")
    c, _ = client(tmp_path, {"result": res})
    with pytest.raises(LlmFatal) as exc:
        await call(c)
    assert TOKEN not in str(exc.value)


async def test_a_refusal_raises_model_refused(tmp_path: Path) -> None:
    c, _ = client(tmp_path, {"result": ok_result(stop_reason="refusal", result="")})
    with pytest.raises(ModelRefused):
        await call(c)


async def test_a_hung_process_is_killed_and_transient(tmp_path: Path) -> None:
    c, _ = client(tmp_path, {"sleep": 30, "result": ok_result()}, timeout_s=1)
    with pytest.raises(LlmUnavailable):
        await call(c)


async def test_garbage_output_is_transient(tmp_path: Path) -> None:
    c, _ = client(tmp_path, {"result": "not json", "exit": 1, "stderr": "crash"})
    with pytest.raises(LlmUnavailable):
        await call(c)


async def test_a_missing_binary_is_fatal(tmp_path: Path) -> None:
    c = ClaudeCodeModelClient([str(tmp_path / "no-such-claude")], TOKEN)
    with pytest.raises(LlmFatal, match="CLAUDE_CODE_NOT_INSTALLED"):
        await call(c)


async def test_tool_calls_need_a_tool_session(tmp_path: Path) -> None:
    c, _ = client(tmp_path, {"result": ok_result()})
    with pytest.raises(LlmFatal, match="tool session"):
        await call(c, tools=[ToolSpec(name="ws_read_file", description="d", input_schema={"type": "object"})])


def test_build_model_selects_the_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    from aether_runtime.llm import AnthropicModelClient
    from aether_runtime.main import build_model
    from aether_runtime.settings import Settings

    monkeypatch.setenv("LLM_PROVIDER", "claude-code")
    s = Settings()
    s.claude_code_oauth_token = TOKEN
    assert isinstance(build_model(s), ClaudeCodeModelClient)
    monkeypatch.setenv("LLM_PROVIDER", "anthropic")
    s = Settings()
    assert build_model(s) is None
    s.anthropic_api_key = "sk-ant-api03-" + "k" * 30
    assert isinstance(build_model(s), AnthropicModelClient)
