"""Schema-forced output with bounded repair (blueprint 04 §5): at most 2 repair calls, then OUTPUT_SCHEMA_VIOLATION."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any

import jsonschema

from aether_runtime.agents.base import AgentError
from aether_runtime.llm.client import ModelClient, ModelResponse, ToolSpec

MAX_REPAIRS = 2


def _problem(resp: ModelResponse, validator: jsonschema.protocols.Validator) -> tuple[dict[str, Any] | None, str]:
    if resp.stop_reason == "max_tokens":
        return None, "the output was cut off at max_tokens; produce a complete but shorter JSON object"
    try:
        value = json.loads(resp.text)
    except json.JSONDecodeError as e:
        return None, f"the output is not valid JSON ({e.msg} at position {e.pos})"
    errors = sorted(validator.iter_errors(value), key=lambda err: list(err.path))
    if errors:
        listed = "; ".join(f"{'/'.join(str(p) for p in err.path) or '(root)'}: {err.message}" for err in errors[:10])
        return None, f"the output does not match the schema: {listed}"
    return value, ""


async def structured_complete(
    client: ModelClient,
    *,
    model: str,
    system: list[str],
    user: str,
    schema: dict[str, Any],
    max_tokens: int,
    effort: str,
    on_call: Callable[[ModelResponse], Awaitable[None]],
    history: list[dict[str, Any]] | None = None,
    tools: list[ToolSpec] | None = None,
) -> dict[str, Any]:
    """``history`` (IN-66) is an earlier conversation the request continues; ``tools`` must then be the tools that
    conversation used (the API requires them while the history holds tool_use blocks)."""
    validator = jsonschema.Draft202012Validator(schema)
    messages: list[dict[str, Any]] = [*(history or []), {"role": "user", "content": user}]
    problem = ""
    extra: dict[str, Any] = {"tools": tools} if tools else {}
    for _attempt in range(1 + MAX_REPAIRS):
        resp = await client.complete(
            model=model,
            system=system,
            messages=messages,
            output_schema=schema,
            max_tokens=max_tokens,
            effort=effort,
            **extra,
        )
        await on_call(resp)
        value, problem = _problem(resp, validator)
        if value is not None:
            return value
        repair = f"Your previous output was rejected: {problem}. Reply again with only the corrected JSON object."
        if history and resp.content:
            # In a tool conversation the blocks go back unchanged (thinking included). A tool_use the model emitted
            # instead of the JSON must be answered in the next user turn, or the API rejects the request (400).
            refused = [
                {
                    "type": "tool_result",
                    "tool_use_id": b["id"],
                    "content": "Not run: reply with the JSON only.",
                    "is_error": True,
                }
                for b in resp.content
                if b.get("type") == "tool_use"
            ]
            messages = [
                *messages,
                {"role": "assistant", "content": resp.content},
                {"role": "user", "content": [*refused, {"type": "text", "text": repair}]},
            ]
        else:
            messages = [
                *messages,
                {"role": "assistant", "content": resp.text or "(empty)"},
                {"role": "user", "content": repair},
            ]
    message = f"Output rejected after {MAX_REPAIRS} repairs: {problem}"[:4000]
    raise AgentError("failed", "OUTPUT_SCHEMA_VIOLATION", "OUTPUT_SCHEMA_VIOLATION", message)
