"""One real call to the Anthropic API. Skipped (never faked) when ANTHROPIC_API_KEY is not set."""

from __future__ import annotations

import json
import os

import pytest
from aether_runtime.llm import AnthropicModelClient

pytestmark = pytest.mark.skipif(not os.environ.get("ANTHROPIC_API_KEY"), reason="ANTHROPIC_API_KEY not set")


async def test_live_structured_call_returns_schema_valid_json_and_usage() -> None:
    client = AnthropicModelClient(os.environ["ANTHROPIC_API_KEY"])
    schema = {
        "type": "object",
        "additionalProperties": False,
        "required": ["word"],
        "properties": {"word": {"type": "string"}},
    }
    resp = await client.complete(
        model="claude-haiku-5-5",
        system=["You are a test fixture.", "Answer with one English word."],
        messages=[{"role": "user", "content": "Name a colour."}],
        output_schema=schema,
        max_tokens=200,
        effort="low",
    )
    assert isinstance(json.loads(resp.text)["word"], str)
    assert resp.input_tokens > 0 and resp.output_tokens > 0
