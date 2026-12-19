"""Provider-neutral model client protocol (blueprint 04 §5)."""

from __future__ import annotations

from typing import Any, Protocol

from pydantic import BaseModel


class ModelResponse(BaseModel):
    text: str
    model: str  # the model that served the call (a refusal fallback may differ from the requested one)
    stop_reason: str
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_write_tokens: int
    latency_ms: int


class LlmUnavailable(Exception):
    """Rate limited, overloaded, server error or network failure after the SDK's retries: TRANSIENT_INFRA."""


class LlmFatal(Exception):
    """The request itself is wrong (bad credentials, unknown model, invalid request): FATAL."""


class ModelRefused(Exception):
    """The model declined the request (``stop_reason == "refusal"``)."""

    def __init__(self, category: str | None, explanation: str | None = None) -> None:
        super().__init__(f"model refused the request (category: {category or 'unspecified'})")
        self.category = category
        self.explanation = explanation


class ModelClient(Protocol):
    async def complete(
        self,
        *,
        model: str,
        system: list[str],
        messages: list[dict[str, Any]],
        output_schema: dict[str, Any] | None,
        max_tokens: int,
        effort: str,
    ) -> ModelResponse: ...
