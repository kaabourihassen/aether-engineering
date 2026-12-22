"""Anthropic implementation of ModelClient (IN-20).

Non-streaming ``beta.messages.create`` with ``max_tokens <= 16000``; the constitution and the agent prompt are separate
system blocks with a cache breakpoint on the last (a stable, cacheable prefix); output is forced to the agent's JSON
schema through ``output_config.format``; refusals fall back server-side (``fallbacks="default"``). Adaptive thinking is
the default on the configured models, so it is not sent. Retries on 429/5xx/connection errors are the SDK's own.

M3e (IN-65): ``tools`` are sent as client tools, never with ``tool_choice`` (a forced choice is a 400 on the current
models); in a tool loop the last block of the last message carries a second cache breakpoint, so each turn reads
its own prefix from the cache; the response's blocks are returned unchanged (``content``) for the caller to append.
"""

from __future__ import annotations

import time
from typing import Any, cast

import anthropic
from anthropic.types.beta import BetaTextBlock

from aether_runtime.llm.client import LlmFatal, LlmUnavailable, ModelRefused, ModelResponse, ToolCall, ToolSpec

FALLBACK_BETA = "server-side-fallback-2026-07-01"
MAX_TOKENS_NON_STREAMING = 16000


class AnthropicModelClient:
    def __init__(self, api_key: str, *, client: anthropic.AsyncAnthropic | None = None, max_retries: int = 2) -> None:
        self._client = client or anthropic.AsyncAnthropic(api_key=api_key, max_retries=max_retries)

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
        blocks: list[dict[str, Any]] = [{"type": "text", "text": text} for text in system if text]
        if blocks:
            blocks[-1]["cache_control"] = {"type": "ephemeral"}
        output_config: dict[str, Any] = {"effort": effort}
        if output_schema is not None:
            output_config["format"] = {"type": "json_schema", "schema": output_schema}
        extra: dict[str, Any] = {}
        if tools:
            extra["tools"] = [
                {"name": t.name, "description": t.description, "input_schema": t.input_schema} for t in tools
            ]
        started = time.monotonic()
        try:
            resp = await self._client.beta.messages.create(
                model=model,
                max_tokens=min(max_tokens, MAX_TOKENS_NON_STREAMING),
                system=cast(Any, blocks),
                messages=cast(Any, with_last_breakpoint(messages) if tools else messages),
                output_config=cast(Any, output_config),
                betas=[FALLBACK_BETA],
                fallbacks="default",
                **extra,
            )
        except (
            anthropic.BadRequestError,
            anthropic.AuthenticationError,
            anthropic.PermissionDeniedError,
            anthropic.NotFoundError,
        ) as e:
            raise LlmFatal(f"{type(e).__name__}: {e.message}") from e
        except anthropic.RateLimitError as e:
            raise LlmUnavailable(f"rate limited: {e.message}") from e
        except anthropic.APIStatusError as e:
            if e.status_code >= 500:
                raise LlmUnavailable(f"server error {e.status_code}: {e.message}") from e
            raise LlmFatal(f"API error {e.status_code}: {e.message}") from e
        except (anthropic.APIConnectionError, anthropic.APITimeoutError) as e:
            raise LlmUnavailable(f"connection error: {e}") from e
        latency_ms = int((time.monotonic() - started) * 1000)

        if resp.stop_reason == "refusal":
            details = getattr(resp, "stop_details", None)
            raise ModelRefused(getattr(details, "category", None), getattr(details, "explanation", None))
        text = "".join(b.text for b in resp.content if isinstance(b, BetaTextBlock))
        usage = resp.usage
        content = [b.model_dump(exclude_none=True) for b in resp.content]
        calls = [
            ToolCall(id=b["id"], name=b["name"], input=b.get("input") or {})
            for b in content
            if b.get("type") == "tool_use"
        ]
        return ModelResponse(
            text=text,
            model=resp.model,
            stop_reason=str(resp.stop_reason),
            input_tokens=usage.input_tokens,
            output_tokens=usage.output_tokens,
            cache_read_tokens=usage.cache_read_input_tokens or 0,
            cache_write_tokens=usage.cache_creation_input_tokens or 0,
            latency_ms=latency_ms,
            content=content,
            tool_calls=calls,
        )


def with_last_breakpoint(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A copy of ``messages`` whose last message's last block carries ``cache_control`` (the caller's list is kept)."""
    if not messages:
        return messages
    last = dict(messages[-1])
    content = last.get("content")
    blocks: list[dict[str, Any]] = (
        [{"type": "text", "text": content}] if isinstance(content, str) else [dict(b) for b in content or []]
    )
    if not blocks:
        return messages
    blocks[-1]["cache_control"] = {"type": "ephemeral"}
    last["content"] = blocks
    return [*messages[:-1], last]
