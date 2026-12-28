"""Budgeted memory context for PM/TL runs (doc 04 §6, IN-37)."""

from __future__ import annotations

import math
from typing import Any

import pytest
from aether_contracts import MemorySearchResponse, RunSpec
from aether_runtime.agents.base import RunContext
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.memory import MemoryUnavailable
from aether_runtime.memory.context import build_memory_block, estimate_tokens, memory_query
from runtime_fakes import AGENTS_DIR, PM_CONTEXT, FakeModel, spec_dict

UUID = "00000000-0000-4000-8000-0000000000{:02d}"


def hit(n: int, scope: str, content: str, title: str | None = None) -> dict[str, Any]:
    return {
        "chunkId": UUID.format(n),
        "documentId": UUID.format(n),
        "scope": scope,
        "kind": "standard",
        "title": title or f"Hit {n}",
        "content": content,
        "score": 1 - n / 100,
    }


def pinned(n: int, scope: str, body: str, title: str) -> dict[str, Any]:
    return {"documentId": UUID.format(n), "scope": scope, "kind": "architecture", "title": title, "bodyMd": body}


class FakeMemory:
    def __init__(self, response: dict[str, Any] | None = None, raises: Exception | None = None) -> None:
        self.response = MemorySearchResponse.model_validate(response or {"hits": [], "pinned": []})
        self.raises = raises
        self.queries: list[str] = []

    async def search(self, query: str, *, kinds: list[str] | None = None, k: int = 10) -> MemorySearchResponse:
        self.queries.append(query)
        if self.raises:
            raise self.raises
        return self.response


def section(block: str, heading: str) -> str:
    """The text of one `## heading` section of the block."""
    start = block.index(f"## {heading}")
    rest = block[start + 1 :]
    end = rest.find("\n## ")
    return block[start : start + 1 + end] if end >= 0 else block[start:]


async def test_pinned_documents_come_first_in_their_section() -> None:
    memory = FakeMemory(
        {"hits": [hit(1, "project", "a convention")], "pinned": [pinned(2, "project", "API + DB", "Architecture")]}
    )
    block = await build_memory_block(memory, "q", budget_tokens=10_000, has_task=False)  # type: ignore[arg-type]
    project = section(block, "Project")
    assert project.index("Architecture") < project.index("Hit 1")
    assert block.startswith("# Memory")


async def test_no_section_exceeds_its_share_of_the_budget() -> None:
    long = "word " * 2_000
    memory = FakeMemory(
        {
            "hits": [hit(1, "organization", long), hit(2, "project", long), hit(3, "task", long)],
            "pinned": [],
        }
    )
    block = await build_memory_block(memory, "q", budget_tokens=1_000, has_task=True)  # type: ignore[arg-type]
    for heading, share in [("Organization", 100), ("Project", 200), ("Task", 250)]:
        assert estimate_tokens(section(block, heading)) <= share, heading


async def test_an_oversized_hit_is_cut_and_the_rest_are_counted() -> None:
    memory = FakeMemory(
        {"hits": [hit(1, "project", "x" * 4_000), hit(2, "project", "small"), hit(3, "project", "small")], "pinned": []}
    )
    block = await build_memory_block(memory, "q", budget_tokens=1_000, has_task=False)  # type: ignore[arg-type]
    project = section(block, "Project")
    assert "Hit 1" in project and "[cut]" in project
    assert "(2 more results omitted)" in project
    assert "Task" not in block  # no task share without a task


async def test_nothing_found_means_no_block() -> None:
    assert await build_memory_block(FakeMemory(), "q", budget_tokens=1_000, has_task=True) == ""  # type: ignore[arg-type]


async def test_memory_unavailable_propagates() -> None:
    with pytest.raises(MemoryUnavailable):
        await build_memory_block(FakeMemory(raises=MemoryUnavailable("down")), "q", budget_tokens=1_000, has_task=False)  # type: ignore[arg-type]


def test_queries_per_purpose() -> None:
    body = "B" * 900
    assert memory_query("plan", {"requirements": {"title": "Shop", "bodyMd": body}}) == "Shop\n" + "B" * 500
    assert memory_query("architecture", {"plan": {"summary": "A shop"}}) == "A shop"
    story = {"title": "Cart", "acceptanceCriteria": [{"ref": "AC1", "text": "persists"}]}
    assert memory_query("breakdown", {"story": story}) == "Cart\npersists"
    revision = {"adr": {"title": "ADR: Fastify for apps/api"}, "feedback": "Use Express"}
    assert memory_query("adr_revision", revision) == "ADR: Fastify for apps/api\nUse Express"
    assert memory_query("test", {"goal": "x"}) is None


class Continue:
    def current(self) -> str:
        return "continue"


def ctx_with(spec: RunSpec, memory: Any) -> RunContext:
    async def emit(_: dict[str, Any]) -> None:
        return None

    return RunContext(spec, emit, Continue(), memory=memory)  # type: ignore[arg-type]


async def test_a_pm_run_with_memory_gets_the_block_after_the_prompt(pm_plan: str) -> None:
    raw = spec_dict("project-manager", input_={**PM_CONTEXT, "requirements": {"title": "Shop", "bodyMd": "REQ-1 sell"}})
    raw.update(purpose="plan", allowedTools=["memory.search"])
    memory = FakeMemory({"hits": [hit(1, "project", "Use Postgres")], "pinned": []})
    model = FakeModel(pm_plan)
    await (
        AgentRegistry.load(AGENTS_DIR, model=model)
        .create(RunSpec.model_validate(raw))
        .run(ctx_with(RunSpec.model_validate(raw), memory))
    )
    assert memory.queries == ["Shop\nREQ-1 sell"]
    _constitution, _prompt, block = model.calls[0]["system"]
    assert block.startswith("# Memory") and "Use Postgres" in block


async def test_a_run_without_memory_gets_no_block(pm_plan: str) -> None:
    raw = spec_dict("project-manager", input_={**PM_CONTEXT, "requirements": {"title": "Shop", "bodyMd": "x"}})
    raw.update(purpose="plan")
    model = FakeModel(pm_plan)
    await (
        AgentRegistry.load(AGENTS_DIR, model=model)
        .create(RunSpec.model_validate(raw))
        .run(ctx_with(RunSpec.model_validate(raw), None))
    )
    assert len(model.calls[0]["system"]) == 2


def test_estimate_is_chars_over_four() -> None:
    assert estimate_tokens("abcde") == math.ceil(5 / 4)
