"""The real Project Manager on the sample requirements (M2 AC 4 on a real LLM). Skipped (never faked) without a key."""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

import pytest
from aether_contracts import RunSpec
from aether_runtime.agents.base import RunContext
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.llm import AnthropicModelClient
from runtime_fakes import AGENTS_DIR, PM_CONTEXT, spec_dict

pytestmark = pytest.mark.skipif(not os.environ.get("ANTHROPIC_API_KEY"), reason="ANTHROPIC_API_KEY not set")

SAMPLE = Path(__file__).resolve().parents[3] / "packages" / "contracts" / "fixtures" / "requirements" / "sample-shop.md"


class Continue:
    def current(self) -> str:
        return "continue"


def cycle(stories: dict[str, list[str]]) -> bool:
    state: dict[str, str] = {}

    def visit(s: str) -> bool:
        if state.get(s) == "done":
            return False
        if state.get(s) == "visiting":
            return True
        state[s] = "visiting"
        if any(visit(d) for d in stories.get(s, []) if d in stories):
            return True
        state[s] = "done"
        return False

    return any(visit(s) for s in stories)


async def test_live_pm_plans_the_sample_with_every_requirement_traced_and_no_cycle() -> None:
    body = SAMPLE.read_text(encoding="utf-8")
    refs = list(dict.fromkeys(re.findall(r"(?<![\w-])REQ-\d+\b", body)))
    raw = spec_dict(
        "project-manager",
        input_={**PM_CONTEXT, "requirements": {"revision": 1, "title": "Sample shop", "bodyMd": body, "refs": refs}},
    )
    raw["purpose"] = "plan"
    spec = RunSpec.model_validate(raw)

    async def emit(_: dict[str, Any]) -> None:
        return None

    agent = AgentRegistry.load(AGENTS_DIR, model=AnthropicModelClient(os.environ["ANTHROPIC_API_KEY"])).create(spec)
    plan = await agent.run(RunContext(spec, emit, Continue()))  # type: ignore[arg-type]

    stories = {s["ref"]: s["dependsOn"] for e in plan["epics"] for s in e["stories"]}
    traced = {t["requirementRef"] for t in plan["traceability"] if any(r in stories for r in t["storyRefs"])}
    assert set(refs) <= traced, f"untraced: {set(refs) - traced}"
    assert not cycle(stories)
    assert all(s["acceptanceCriteria"] for e in plan["epics"] for s in e["stories"])
