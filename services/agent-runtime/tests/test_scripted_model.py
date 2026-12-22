"""ScriptedModelClient: a deterministic model for e2e tests and evals without a key (IN-65)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from aether_runtime.llm.client import LlmFatal, ToolCall
from aether_runtime.llm.scripted import ScriptedModelClient

STEPS = [
    {"tool_calls": [{"name": "ws_read_file", "input": {"path": "src/a.ts"}}, {"name": "ws_git_status", "input": {}}]},
    {"final": {"summary": "done"}},
]


async def ask(client: ScriptedModelClient, schema: dict | None = None):
    return await client.complete(
        model="claude-sonnet-5-5",
        system=["S"],
        messages=[{"role": "user", "content": "x"}],
        output_schema=schema,
        max_tokens=100,
        effort="low",
        tools=[],
    )


async def test_scripted_client_replays_steps_and_errors_when_exhausted() -> None:
    client = ScriptedModelClient(STEPS)
    first = await ask(client)
    assert first.stop_reason == "tool_use"
    assert [(c.name, c.input) for c in first.tool_calls] == [
        ("ws_read_file", {"path": "src/a.ts"}),
        ("ws_git_status", {}),
    ]
    assert all(isinstance(c, ToolCall) and c.id for c in first.tool_calls)
    assert len({c.id for c in first.tool_calls}) == 2
    assert [b["type"] for b in first.content] == ["tool_use", "tool_use"]
    assert first.content[0]["id"] == first.tool_calls[0].id
    assert first.model == "claude-sonnet-5-5"
    assert (first.input_tokens, first.latency_ms) == (0, 0)

    final = await ask(client, {"type": "object"})
    assert final.stop_reason == "end_turn"
    assert final.tool_calls == []
    assert json.loads(final.text) == {"summary": "done"}
    assert final.content == [{"type": "text", "text": final.text}]

    with pytest.raises(LlmFatal, match="scripted LLM ran out of steps"):
        await ask(client)


def test_scripted_client_loads_a_json_file(tmp_path: Path) -> None:
    path = tmp_path / "script.json"
    path.write_text(json.dumps({"steps": STEPS}), encoding="utf-8")
    assert ScriptedModelClient.load(str(path)).remaining == 2
    path.write_text(json.dumps(STEPS), encoding="utf-8")
    assert ScriptedModelClient.load(str(path)).remaining == 2
