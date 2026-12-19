"""Shared test fakes: a scripted ModelClient and RunSpec builders over the real agents/ files.

Imported by module name (pytest puts this directory on sys.path).
"""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from aether_contracts import RunSpec
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.llm import ModelResponse

AGENTS_DIR = Path(__file__).resolve().parents[3] / "agents"
FIXTURES = Path(__file__).resolve().parents[3] / "packages" / "contracts" / "fixtures" / "outputs"
RUN_ID = "0193f2c1-7b2a-7cc0-8f00-000000000001"


def fixture_output(name: str) -> str:
    return (FIXTURES / f"{name}.json").read_text(encoding="utf-8")


class FakeModel:
    """A ModelClient that replies with ``reply`` (text, or a callable of the call index) and records every call."""

    def __init__(
        self,
        reply: str | Callable[[int], str] = "{}",
        *,
        input_tokens: int = 100,
        output_tokens: int = 10,
        on_call: Callable[[], None] | None = None,
        raises: Exception | None = None,
    ) -> None:
        self.reply = reply
        self.input_tokens = input_tokens
        self.output_tokens = output_tokens
        self.on_call = on_call
        self.raises = raises
        self.calls: list[dict[str, Any]] = []

    async def complete(self, **kwargs: Any) -> ModelResponse:
        self.calls.append(kwargs)
        if self.on_call:
            self.on_call()
        if self.raises:
            raise self.raises
        text = self.reply(len(self.calls)) if callable(self.reply) else self.reply
        return ModelResponse(
            text=text,
            model=kwargs["model"],
            stop_reason="end_turn",
            input_tokens=self.input_tokens,
            output_tokens=self.output_tokens,
            cache_read_tokens=0,
            cache_write_tokens=0,
            latency_ms=5,
        )


def spec_dict(
    key: str,
    *,
    input_: dict[str, Any] | None = None,
    limits: dict[str, Any] | None = None,
    prompt_sha256: str | None = None,
    pricing: dict[str, Any] | None = None,
) -> dict[str, Any]:
    reg = AgentRegistry.load(AGENTS_DIR, model=None)
    agent = reg.get(key)
    d = agent.definition
    models = {
        "none": None,
        "reasoning-high": "claude-opus-5-5",
        "coding": "claude-sonnet-5-5",
        "fast": "claude-haiku-5-5",
    }
    primary = d.model_policy.primary
    policy: dict[str, Any] = {"primary": primary}
    if models[primary]:
        policy["models"] = {"primary": models[primary]}
        policy["effort"] = {"reasoning-high": "high", "coding": "medium", "fast": "low"}[primary]
    default_pricing = {
        "claude-opus-5-5": {"inputPerMtok": 4, "outputPerMtok": 20, "cachedInputPerMtok": 0.2},
        "claude-sonnet-5-5": {"inputPerMtok": 2, "outputPerMtok": 10, "cachedInputPerMtok": 0.1},
    }
    return {
        "runId": RUN_ID,
        "attempt": 1,
        "resumeFromCheckpoint": False,
        "agent": {
            "key": key,
            "version": d.version,
            "promptSha256": prompt_sha256 or agent.prompt_sha256,
            "outputSchema": d.output_schema,
            "modelPolicy": policy,
        },
        "purpose": "test",
        "input": input_ if input_ is not None else {},
        "limits": limits
        or {
            "maxSteps": d.limits.max_steps,
            "maxCostUsd": d.limits.max_cost_usd,
            "wallClockSec": d.limits.wall_clock_s,
            "maxOutputTokens": d.limits.max_output_tokens,
        },
        "allowedTools": [],
        **({"pricing": pricing if pricing is not None else default_pricing} if models[primary] else {}),
    }


def make_spec(key: str, **kw: Any) -> RunSpec:
    return RunSpec.model_validate(spec_dict(key, **kw))


PM_CONTEXT = {"context": {"project": {"name": "Demo Shop", "key": "DEMO"}}}


def events_of(emitted: list[dict[str, Any]], kind: str) -> list[dict[str, Any]]:
    return [e for e in emitted if e["type"] == kind]


def dumps(value: Any) -> str:
    return json.dumps(value)
