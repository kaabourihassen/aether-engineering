"""ModelClient (Anthropic adapter), structured output with bounded repair, runtime cost estimate (IN-19/20)."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import anthropic
import httpx2
import pytest
from aether_runtime.agents.base import AgentError
from aether_runtime.llm import (
    AnthropicModelClient,
    LlmFatal,
    LlmUnavailable,
    ModelRefused,
    ModelResponse,
    estimate_cost,
    structured_complete,
)
from aether_runtime.llm.client import ToolCall, ToolSpec

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["answer"],
    "properties": {"answer": {"type": "string"}},
}


def message(
    text: str, *, stop_reason: str = "end_turn", model: str = "claude-sonnet-5-5", **extra: Any
) -> dict[str, Any]:
    return {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{"type": "text", "text": text}],
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {
            "input_tokens": 100,
            "output_tokens": 50,
            "cache_read_input_tokens": 2000,
            "cache_creation_input_tokens": 300,
        },
        **extra,
    }


def adapter(handler: Callable[[httpx2.Request], httpx2.Response]) -> AnthropicModelClient:
    sdk = anthropic.AsyncAnthropic(
        api_key="sk-test", max_retries=0, http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    )
    return AnthropicModelClient("sk-test", client=sdk)


async def call(client: AnthropicModelClient) -> ModelResponse:
    return await client.complete(
        model="claude-sonnet-5-5",
        system=["CONSTITUTION", "AGENT PROMPT"],
        messages=[{"role": "user", "content": "{}"}],
        output_schema=SCHEMA,
        max_tokens=8000,
        effort="medium",
    )


async def test_adapter_request_shape_and_usage_mapping() -> None:
    seen: dict[str, Any] = {}

    def handler(req: httpx2.Request) -> httpx2.Response:
        seen["body"] = json.loads(req.content)
        seen["beta"] = req.headers.get("anthropic-beta", "")
        return httpx2.Response(200, json=message('{"answer": "42"}', model="claude-sonnet-5-5"))

    resp = await call(adapter(handler))
    body = seen["body"]
    assert body["model"] == "claude-sonnet-5-5"
    assert body["max_tokens"] == 8000
    assert [b["text"] for b in body["system"]] == ["CONSTITUTION", "AGENT PROMPT"]
    assert "cache_control" not in body["system"][0]
    assert body["system"][1]["cache_control"] == {"type": "ephemeral"}
    assert body["output_config"] == {"effort": "medium", "format": {"type": "json_schema", "schema": SCHEMA}}
    assert body["fallbacks"] == "default"
    assert "server-side-fallback-2026-07-01" in seen["beta"]
    assert resp == ModelResponse(
        text='{"answer": "42"}',
        model="claude-sonnet-5-5",
        stop_reason="end_turn",
        input_tokens=100,
        output_tokens=50,
        cache_read_tokens=2000,
        cache_write_tokens=300,
        latency_ms=resp.latency_ms,
        content=[{"type": "text", "text": '{"answer": "42"}'}],
    )
    assert resp.latency_ms >= 0


async def test_rate_limit_after_retries_is_unavailable() -> None:
    err = {"type": "error", "error": {"type": "rate_limit_error", "message": "slow down"}}
    with pytest.raises(LlmUnavailable):
        await call(adapter(lambda _req: httpx2.Response(429, json=err)))


async def test_server_error_is_unavailable() -> None:
    err = {"type": "error", "error": {"type": "api_error", "message": "boom"}}
    with pytest.raises(LlmUnavailable):
        await call(adapter(lambda _req: httpx2.Response(500, json=err)))


async def test_bad_credentials_are_fatal() -> None:
    err = {"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}}
    with pytest.raises(LlmFatal):
        await call(adapter(lambda _req: httpx2.Response(401, json=err)))


async def test_refusal_raises_model_refused_with_category() -> None:
    details = {"type": "refusal", "category": "cyber", "explanation": "no"}
    body = message("", stop_reason="refusal", stop_details=details)
    with pytest.raises(ModelRefused) as exc:
        await call(adapter(lambda _req: httpx2.Response(200, json=body)))
    assert exc.value.category == "cyber"


class FakeModel:
    """Returns canned texts in order; records every call."""

    def __init__(self, texts: list[str | tuple[str, str]]) -> None:
        self.texts = list(texts)
        self.calls: list[dict[str, Any]] = []

    async def complete(self, **kwargs: Any) -> ModelResponse:
        self.calls.append(kwargs)
        item = self.texts.pop(0)
        text, stop = item if isinstance(item, tuple) else (item, "end_turn")
        return ModelResponse(
            text=text,
            model=kwargs["model"],
            stop_reason=stop,
            input_tokens=10,
            output_tokens=5,
            cache_read_tokens=0,
            cache_write_tokens=0,
            latency_ms=1,
        )


async def structured(model: FakeModel) -> tuple[dict[str, Any], list[ModelResponse]]:
    seen: list[ModelResponse] = []

    async def on_call(resp: ModelResponse) -> None:
        seen.append(resp)

    out = await structured_complete(
        model, model="m", system=["c", "p"], user="{}", schema=SCHEMA, max_tokens=100, effort="low", on_call=on_call
    )
    return out, seen


async def test_structured_complete_repairs_invalid_output_once() -> None:
    model = FakeModel(['{"answer": 1}', '{"answer": "ok"}'])
    out, seen = await structured(model)
    assert out == {"answer": "ok"}
    assert len(seen) == 2
    repair = model.calls[1]["messages"]
    assert repair[1]["role"] == "assistant"
    assert "answer" in repair[2]["content"]  # the validation error is quoted back


async def test_structured_complete_gives_up_after_two_repairs() -> None:
    model = FakeModel(["not json", '{"answer": 1}', '{"extra": true}'])
    with pytest.raises(AgentError) as exc:
        await structured(model)
    assert (exc.value.status, exc.value.error_class) == ("failed", "OUTPUT_SCHEMA_VIOLATION")
    assert len(model.calls) == 3


async def test_truncated_output_counts_as_invalid() -> None:
    model = FakeModel([('{"answer": "ok"}', "max_tokens"), '{"answer": "fine"}'])
    out, seen = await structured(model)
    assert out == {"answer": "fine"}
    assert len(seen) == 2


def test_estimate_cost_matches_control_plane_formula() -> None:
    resp = ModelResponse(
        text="",
        model="claude-sonnet-5-5",
        stop_reason="end_turn",
        input_tokens=1_000_000,
        output_tokens=500_000,
        cache_read_tokens=2_000_000,
        cache_write_tokens=1_000_000,
        latency_ms=1,
    )
    price = {"inputPerMtok": 2, "outputPerMtok": 10, "cachedInputPerMtok": 0.1}
    assert estimate_cost(resp, price) == pytest.approx(2 + 5 + 0.2 + 2.5)


# ───────────── M3e: tool calling (IN-65) ─────────────

TOOLS = [
    ToolSpec(
        name="ws_read_file",
        description="Read a file",
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
    ),
    ToolSpec(
        name="ws_exec",
        description="Run a command",
        input_schema={"type": "object", "properties": {"argv": {"type": "array"}}},
    ),
]
HISTORY: list[dict[str, Any]] = [
    {"role": "user", "content": "do it"},
    {
        "role": "assistant",
        "content": [{"type": "tool_use", "id": "toolu_1", "name": "ws_read_file", "input": {"path": "a"}}],
    },
    {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "hello"}]},
]


async def tool_call(client: AnthropicModelClient, messages: list[dict[str, Any]] | None = None) -> ModelResponse:
    return await client.complete(
        model="claude-sonnet-5-5",
        system=["CONSTITUTION", "AGENT PROMPT"],
        messages=messages if messages is not None else HISTORY,
        output_schema=None,
        max_tokens=8000,
        effort="medium",
        tools=TOOLS,
    )


def capture(seen: dict[str, Any], reply: dict[str, Any] | None = None) -> Callable[[httpx2.Request], httpx2.Response]:
    def handler(req: httpx2.Request) -> httpx2.Response:
        seen["body"] = json.loads(req.content)
        return httpx2.Response(200, json=reply or message("done"))

    return handler


async def test_tools_sent_with_names_and_schemas() -> None:
    seen: dict[str, Any] = {}
    await tool_call(adapter(capture(seen)))
    assert seen["body"]["tools"] == [
        {"name": "ws_read_file", "description": "Read a file", "input_schema": TOOLS[0].input_schema},
        {"name": "ws_exec", "description": "Run a command", "input_schema": TOOLS[1].input_schema},
    ]
    assert "format" not in seen["body"]["output_config"]


async def test_single_shot_calls_have_no_message_breakpoint() -> None:
    seen: dict[str, Any] = {}
    await call(adapter(capture(seen)))
    assert seen["body"]["messages"] == [{"role": "user", "content": "{}"}]
    assert "tools" not in seen["body"]


async def test_tool_use_blocks_become_tool_calls_and_content_is_kept() -> None:
    blocks = [
        {"type": "thinking", "thinking": "", "signature": "sig"},
        {"type": "text", "text": "Reading the file."},
        {"type": "tool_use", "id": "toolu_2", "name": "ws_exec", "input": {"argv": ["npm", "test"]}},
    ]
    reply = {**message(""), "content": blocks, "stop_reason": "tool_use"}
    resp = await tool_call(adapter(capture({}, reply)))
    assert resp.content == blocks
    assert resp.tool_calls == [ToolCall(id="toolu_2", name="ws_exec", input={"argv": ["npm", "test"]})]
    assert resp.stop_reason == "tool_use"
    assert resp.text == "Reading the file."


async def test_tool_choice_never_sent() -> None:
    seen: dict[str, Any] = {}
    await tool_call(adapter(capture(seen)))
    assert "tool_choice" not in seen["body"]


async def test_last_message_gets_cache_breakpoint() -> None:
    seen: dict[str, Any] = {}
    history = json.loads(json.dumps(HISTORY))
    await tool_call(adapter(capture(seen)), history)
    sent = seen["body"]["messages"]
    assert sent[-1]["content"][-1]["cache_control"] == {"type": "ephemeral"}
    assert all("cache_control" not in b for m in sent[:-1] if isinstance(m["content"], list) for b in m["content"])
    assert history == HISTORY  # the caller's list is not mutated
    # a plain-string last message is turned into one text block carrying the breakpoint
    await tool_call(adapter(capture(seen)), [{"role": "user", "content": "hi"}])
    assert seen["body"]["messages"][-1]["content"] == [
        {"type": "text", "text": "hi", "cache_control": {"type": "ephemeral"}}
    ]
