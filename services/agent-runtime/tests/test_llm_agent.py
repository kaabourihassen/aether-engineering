"""LlmAgent: prompt assembly (constitution + agent prompt, strict templating), model/effort from the spec, outcomes."""

from __future__ import annotations

import json
from typing import Any

import pytest
from aether_contracts import output_schema
from aether_runtime.agents.base import AgentError, RunContext
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.llm import LlmFatal, ModelRefused
from runtime_fakes import AGENTS_DIR, PM_CONTEXT, FakeModel, events_of, make_spec


class Continue:
    def current(self) -> str:
        return "continue"


def context_for(spec: Any) -> tuple[RunContext, list[dict[str, Any]]]:
    emitted: list[dict[str, Any]] = []

    async def emit(e: dict[str, Any]) -> None:
        emitted.append(e)

    return RunContext(spec, emit, Continue()), emitted  # type: ignore[arg-type]


async def test_sends_constitution_and_prompt_as_two_system_parts_with_the_input_as_json(pm_plan: str) -> None:
    model = FakeModel(pm_plan)
    spec = make_spec("project-manager", input_={**PM_CONTEXT, "goal": "launch the shop"})
    ctx, emitted = context_for(spec)
    agent = AgentRegistry.load(AGENTS_DIR, model=model).create(spec)

    out = await agent.run(ctx)

    assert out == json.loads(pm_plan)
    [call] = model.calls
    constitution, prompt = call["system"]
    assert "You are Project Manager" in constitution
    assert 'project "Demo Shop"' in constitution and "(DEMO)." in constitution  # no task section without a task
    assert "outputs/ProjectPlan@1" in constitution
    assert "{{" not in constitution and "{{" not in prompt
    assert json.loads(call["messages"][0]["content"]) == {"goal": "launch the shop"}
    assert (call["model"], call["effort"]) == ("claude-opus-5-5", "high")
    assert call["output_schema"] == output_schema("outputs/ProjectPlan@1")
    [llm] = events_of(emitted, "llm_call")
    assert llm["model"] == "claude-opus-5-5"
    assert llm["usage"]["inputTokens"] == 100 and llm["usage"]["llmCalls"] == 1
    assert ctx.usage.llm_calls == 1 and ctx.usage.cost_usd > 0


async def test_task_section_renders_when_the_run_has_a_task(pm_plan: str) -> None:
    model = FakeModel(pm_plan)
    task = {"task": {"key": "DEMO-7", "title": "Checkout"}}
    spec = make_spec("project-manager", input_={"context": {**PM_CONTEXT["context"], **task}})
    ctx, _ = context_for(spec)
    await AgentRegistry.load(AGENTS_DIR, model=model).create(spec).run(ctx)
    assert '(DEMO), task DEMO-7: "Checkout".' in model.calls[0]["system"][0]


async def test_a_missing_template_variable_is_a_render_error_before_any_model_call() -> None:
    model = FakeModel("{}")
    spec = make_spec("project-manager", input_={"goal": "x"})
    ctx, _ = context_for(spec)
    with pytest.raises(AgentError) as exc:
        await AgentRegistry.load(AGENTS_DIR, model=model).create(spec).run(ctx)
    assert (exc.value.status, exc.value.error_class, exc.value.code) == ("failed", "FATAL", "PROMPT_RENDER_ERROR")
    assert "project.name" in str(exc.value)
    assert model.calls == []


async def test_model_refusal_needs_a_human() -> None:
    model = FakeModel(raises=ModelRefused("cyber"))
    spec = make_spec("project-manager", input_=PM_CONTEXT)
    ctx, _ = context_for(spec)
    with pytest.raises(AgentError) as exc:
        await AgentRegistry.load(AGENTS_DIR, model=model).create(spec).run(ctx)
    assert (exc.value.status, exc.value.error_class, exc.value.code) == (
        "needs_human",
        "AGENT_BLOCKED",
        "MODEL_REFUSAL",
    )


async def test_rejected_request_is_fatal() -> None:
    model = FakeModel(raises=LlmFatal("AuthenticationError: invalid x-api-key"))
    spec = make_spec("project-manager", input_=PM_CONTEXT)
    ctx, _ = context_for(spec)
    with pytest.raises(AgentError) as exc:
        await AgentRegistry.load(AGENTS_DIR, model=model).create(spec).run(ctx)
    assert (exc.value.status, exc.value.error_class, exc.value.code) == ("failed", "FATAL", "LLM_REQUEST_REJECTED")


def test_registry_hashes_match_the_control_plane_rule() -> None:
    import hashlib

    reg = AgentRegistry.load(AGENTS_DIR, model=None)
    constitution = (AGENTS_DIR / "_constitution.md").read_bytes().decode("utf-8")
    prompt = (AGENTS_DIR / "prompts" / "echo.md").read_bytes().decode("utf-8")
    expected = hashlib.sha256(f"{constitution}\n\n---\n\n{prompt}".encode()).hexdigest()
    assert reg.get("echo").prompt_sha256 == expected
    assert len(reg.keys()) == 11


def test_values_containing_braces_are_inserted_verbatim() -> None:
    """Final review: a task title such as a Handlebars snippet is content, not a template tag."""
    from aether_runtime.agents.template import render

    values = {"task": {"title": "Render {{user.name}} in the header"}}
    assert render("T: {{task.title}}", values) == "T: Render {{user.name}} in the header"


def test_an_unbalanced_template_tag_is_still_an_error() -> None:
    from aether_runtime.agents.template import TemplateError, render

    with pytest.raises(TemplateError):
        render("{{#task}}open but never closed", {"task": {"key": "A-1"}})
