"""Schema-forced output with bounded repair (blueprint 04 §5): at most 2 repair calls, then OUTPUT_SCHEMA_VIOLATION."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any

import jsonschema

from aether_runtime.agents.base import AgentError
from aether_runtime.llm.client import ModelClient, ModelResponse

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
) -> dict[str, Any]:
    validator = jsonschema.Draft202012Validator(schema)
    messages: list[dict[str, Any]] = [{"role": "user", "content": user}]
    problem = ""
    for _attempt in range(1 + MAX_REPAIRS):
        resp = await client.complete(
            model=model, system=system, messages=messages, output_schema=schema, max_tokens=max_tokens, effort=effort
        )
        await on_call(resp)
        value, problem = _problem(resp, validator)
        if value is not None:
            return value
        messages = [
            *messages,
            {"role": "assistant", "content": resp.text or "(empty)"},
            {
                "role": "user",
                "content": f"Your previous output was rejected: {problem}. "
                "Reply again with only the corrected JSON object.",
            },
        ]
    message = f"Output rejected after {MAX_REPAIRS} repairs: {problem}"[:4000]
    raise AgentError("failed", "OUTPUT_SCHEMA_VIOLATION", "OUTPUT_SCHEMA_VIOLATION", message)
