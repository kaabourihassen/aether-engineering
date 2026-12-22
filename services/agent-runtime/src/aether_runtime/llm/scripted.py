"""A scripted ModelClient for e2e tests and evals without an LLM key (IN-65). Test use only.

Each step is ``{"tool_calls": [{"name": ..., "input": {...}}]}`` or ``{"final": {...}}``; calls consume steps in
order. A ``final`` answers with its JSON as text, whatever the call asked for. Usage and latency are zero, so the
control plane's cost accounting records nothing for these calls.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from aether_runtime.llm.client import LlmFatal, ModelResponse, ToolCall, ToolSpec


class ScriptedModelClient:
    def __init__(self, steps: list[dict[str, Any]]) -> None:
        self._steps = list(steps)
        self._calls = 0

    @classmethod
    def load(cls, path: str) -> ScriptedModelClient:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        steps = data["steps"] if isinstance(data, dict) else data
        if not isinstance(steps, list):
            raise ValueError(f"{path}: expected a list of steps or {{'steps': [...]}}")
        return cls(steps)

    @property
    def remaining(self) -> int:
        return len(self._steps)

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
        if not self._steps:
            raise LlmFatal("scripted LLM ran out of steps")
        step = self._steps.pop(0)
        self._calls += 1
        if "tool_calls" in step:
            calls = [
                ToolCall(id=f"toolu_scripted_{self._calls}_{i}", name=c["name"], input=c.get("input") or {})
                for i, c in enumerate(step["tool_calls"])
            ]
            content = [{"type": "tool_use", "id": c.id, "name": c.name, "input": c.input} for c in calls]
            return self._response(model, "", "tool_use", content, calls)
        text = json.dumps(step.get("final", {}))
        return self._response(model, text, "end_turn", [{"type": "text", "text": text}], [])

    @staticmethod
    def _response(
        model: str, text: str, stop: str, content: list[dict[str, Any]], calls: list[ToolCall]
    ) -> ModelResponse:
        return ModelResponse(
            text=text,
            model=model,
            stop_reason=stop,
            input_tokens=0,
            output_tokens=0,
            cache_read_tokens=0,
            cache_write_tokens=0,
            latency_ms=0,
            content=content,
            tool_calls=calls,
        )
