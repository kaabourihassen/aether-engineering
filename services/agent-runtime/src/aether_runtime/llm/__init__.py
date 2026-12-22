"""LLM access for agents: ModelClient protocol, Anthropic adapter, structured output, cost estimate."""

from aether_runtime.llm.anthropic_adapter import AnthropicModelClient
from aether_runtime.llm.client import (
    LlmFatal,
    LlmUnavailable,
    ModelClient,
    ModelRefused,
    ModelResponse,
    ToolCall,
    ToolSpec,
)
from aether_runtime.llm.pricing import estimate_cost
from aether_runtime.llm.scripted import ScriptedModelClient
from aether_runtime.llm.structured import structured_complete

__all__ = [
    "AnthropicModelClient",
    "LlmFatal",
    "LlmUnavailable",
    "ModelClient",
    "ModelRefused",
    "ModelResponse",
    "ScriptedModelClient",
    "ToolCall",
    "ToolSpec",
    "estimate_cost",
    "structured_complete",
]
