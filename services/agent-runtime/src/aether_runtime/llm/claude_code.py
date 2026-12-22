"""Claude Code implementation of ModelClient (D-15, IN-68, IN-69).

The Product Owner's Claude Code subscription serves the model calls: the ``claude`` CLI runs headless (``claude -p``)
as a subprocess. Every call is isolated from the machine's own Claude Code setup: no built-in tools, no user,
project or local settings (so no CLAUDE.md, hooks, plugins or MCP servers), no slash commands, a fresh working
directory and ``CLAUDE_CONFIG_DIR`` removed afterwards, and an environment holding only what the CLI needs. The
OAuth token (``claude setup-token``) exists only in that subprocess's environment.

Single-shot calls render the conversation to one prompt on stdin (IN-69); an output schema goes to ``--json-schema``
and the validated ``structured_output`` becomes the response text. Usage comes from the CLI's ``usage``; its
``total_cost_usd`` is a list-price estimate and is ignored (the runtime prices calls itself).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import sys
import tempfile
import time
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any

from aether_runtime.llm.client import LlmFatal, LlmUnavailable, ModelRefused, ModelResponse, ToolSpec
from aether_runtime.redaction import scrub

if TYPE_CHECKING:
    from aether_runtime.llm.tool_session import ClaudeCodeSession, ToolHandler

TRANSIENT_STATUSES = {408, 409, 429, 500, 502, 503, 504, 529}
FATAL_STATUSES = {400, 401, 403, 404, 413}
DEFAULT_TIMEOUT_S = 600.0
# Variables the CLI may need from the parent beyond the ones the client sets itself.
PASSTHROUGH_ENV = (
    "PATH",
    "SYSTEMROOT",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
)


def isolation_args(*, model: str, effort: str, system: list[str]) -> list[str]:
    """The flags every invocation carries (Global Constraints of the plan)."""
    return [
        "-p",
        "--tools",
        "",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--disable-slash-commands",
        "--model",
        model,
        "--effort",
        effort,
        "--system-prompt",
        "\n\n".join(s for s in system if s),
    ]


def child_env(home: Path, oauth_token: str | None) -> dict[str, str]:
    env = {k: v for k in PASSTHROUGH_ENV if (v := os.environ.get(k))}
    env.update(
        {
            "HOME": str(home),
            "USERPROFILE": str(home),
            "TMPDIR": str(home),
            "TEMP": str(home),
            "TMP": str(home),
            "CLAUDE_CONFIG_DIR": str(home / ".claude"),
            "DISABLE_AUTOUPDATER": "1",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        }
    )
    if oauth_token:
        env["CLAUDE_CODE_OAUTH_TOKEN"] = oauth_token
    return env


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
    return ""


def render_prompt(messages: list[dict[str, Any]]) -> str:
    """IN-69: user turns as text; an assistant turn (a repair) as <previous_reply>; thinking blocks dropped."""
    parts: list[str] = []
    for m in messages:
        text = _text_of(m.get("content"))
        if m.get("role") == "assistant":
            parts.append(f"<previous_reply>\n{text}\n</previous_reply>")
        elif text:
            parts.append(text)
    return "\n\n".join(parts)


def usage_response(result: dict[str, Any], *, model: str, text: str, latency_ms: int) -> ModelResponse:
    usage = result.get("usage") or {}
    served = next(iter(result.get("modelUsage") or {}), None) or model
    return ModelResponse(
        text=text,
        model=served,
        stop_reason=str(result.get("stop_reason") or "end_turn"),
        input_tokens=int(usage.get("input_tokens") or 0),
        output_tokens=int(usage.get("output_tokens") or 0),
        cache_read_tokens=int(usage.get("cache_read_input_tokens") or 0),
        cache_write_tokens=int(usage.get("cache_creation_input_tokens") or 0),
        latency_ms=latency_ms,
    )


def check_result(result: dict[str, Any]) -> None:
    """Maps a CLI result to the runtime's error classes (IN-68)."""
    if result.get("stop_reason") == "refusal":
        raise ModelRefused(None, scrub(str(result.get("result") or ""))[:500] or None)
    if not result.get("is_error"):
        return
    status = result.get("api_error_status")
    detail = scrub(str(result.get("result") or result.get("subtype") or "error"))[:500]
    lowered = detail.lower()
    if status in FATAL_STATUSES or (status is None and ("login" in lowered or "authenticat" in lowered)):
        raise LlmFatal(f"Claude Code rejected the request ({status or 'auth'}): {detail}")
    if status is None or status in TRANSIENT_STATUSES or int(status) >= 500:
        raise LlmUnavailable(f"Claude Code call failed ({status or result.get('subtype')}): {detail}")
    raise LlmFatal(f"Claude Code rejected the request ({status}): {detail}")


async def run_cli(
    command: Sequence[str], args: list[str], *, stdin: str, cwd: Path, env: dict[str, str], timeout_s: float
) -> tuple[int, bytes, bytes]:
    """Runs the CLI once; kills it (and fails transient) past the timeout."""
    try:
        proc = await asyncio.create_subprocess_exec(
            *command,
            *args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(cwd),
            env=env,
        )
    except (FileNotFoundError, PermissionError, NotADirectoryError) as exc:
        raise LlmFatal(f"CLAUDE_CODE_NOT_INSTALLED: cannot run {command[0]}: {exc}") from exc
    try:
        out, err = await asyncio.wait_for(proc.communicate(stdin.encode("utf-8")), timeout_s)
    except TimeoutError as exc:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        raise LlmUnavailable(f"Claude Code call exceeded {timeout_s:.0f} s and was killed") from exc
    except asyncio.CancelledError:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        raise
    return proc.returncode or 0, out, err


def parse_result(code: int, out: bytes, err: bytes) -> dict[str, Any]:
    try:
        result = json.loads(out.decode("utf-8", "replace"))
    except ValueError:
        result = None
    if not isinstance(result, dict) or result.get("type", "result") != "result":
        tail = scrub(err.decode("utf-8", "replace"))[-500:]
        raise LlmUnavailable(f"Claude Code produced no result (exit {code}): {tail}")
    return result


class ClaudeCodeModelClient:
    def __init__(
        self, command: Sequence[str], oauth_token: str | None, *, timeout_s: float = DEFAULT_TIMEOUT_S
    ) -> None:
        self._command = list(command)
        self._token = oauth_token
        self._timeout_s = timeout_s

    @classmethod
    def from_settings(cls, bin_path: str, oauth_token: str | None) -> ClaudeCodeModelClient:
        resolved = shutil.which(bin_path) or bin_path
        command = [resolved]
        if sys.platform == "win32" and resolved.lower().endswith(".cmd"):
            # The npm shim is a .cmd file: run the package's native executable instead, so a kill reaches claude
            # itself rather than only cmd.exe (final review I5); fall back to cmd.exe /c if it is not there.
            native = Path(resolved).parent / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
            command = [str(native)] if native.exists() else ["cmd.exe", "/c", resolved]
        return cls(command, oauth_token)

    async def complete(
        self,
        *,
        model: str,
        system: list[str],
        messages: list[dict[str, Any]],
        output_schema: dict[str, Any] | None,
        max_tokens: int,
        effort: str,
        tools: list[ToolSpec] | None = None,
    ) -> ModelResponse:
        if tools:
            raise LlmFatal("tool calls need a tool session (ClaudeCodeModelClient.session), not complete()")
        args = [*isolation_args(model=model, effort=effort, system=system), "--output-format", "json"]
        args.append("--no-session-persistence")
        if output_schema is not None:
            args += ["--json-schema", json.dumps(output_schema)]
        started = time.monotonic()
        with tempfile.TemporaryDirectory(prefix="aether-cc-") as tmp:
            home = Path(tmp)
            code, out, err = await run_cli(
                self._command,
                args,
                stdin=render_prompt(messages),
                cwd=home,
                env=child_env(home, self._token),
                timeout_s=self._timeout_s,
            )
        result = parse_result(code, out, err)
        check_result(result)
        structured = result.get("structured_output")
        text = (
            json.dumps(structured)
            if output_schema is not None and structured is not None
            else str(result.get("result") or "")
        )
        return usage_response(result, model=model, text=text, latency_ms=int((time.monotonic() - started) * 1000))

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
    ) -> ClaudeCodeSession:
        """A tool session (IN-70): Claude Code runs the tool loop, the runtime answers every tool call."""
        from aether_runtime.llm.tool_session import ClaudeCodeSession

        return ClaudeCodeSession(
            command=self._command,
            oauth_token=self._token,
            model=model,
            system=system,
            effort=effort,
            handler=handler,
            max_tool_calls=max_tool_calls,
            timeout_s=timeout_s or self._timeout_s,
            on_message=on_message,
        )
