"""RunExecutor against a mocked control plane (respx). Exercises the M1 run protocol end to end."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
import respx
from aether_runtime import __version__
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.clients.control_plane import ControlPlaneClient, ControlPlaneUnavailable
from aether_runtime.llm import LlmUnavailable
from aether_runtime.redaction import register_secret, scrub
from aether_runtime.worker.run_executor import RunExecutor
from runtime_fakes import AGENTS_DIR, PM_CONTEXT, FakeModel, spec_dict

BASE = "http://cp"
RUN_ID = "0193f2c1-7b2a-7cc0-8f00-000000000001"
TOKEN = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJydW46MSJ9.c2lnbmF0dXJlLXZhbHVl"


def claim_body(input_: dict[str, Any] | None = None, *, run: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "run": run
        or spec_dict(
            "echo",
            input_=input_ if input_ is not None else {"durationSeconds": 1, "message": "hi"},
            limits={"maxSteps": 100, "maxCostUsd": 0, "wallClockSec": 60, "maxOutputTokens": 1},
        ),
        "capabilityToken": TOKEN,
        "lease": {"expiresAt": "2099-01-01T00:00:00Z", "heartbeatIntervalSec": 1},
    }


def heartbeat_ok(directive: str = "continue") -> httpx.Response:
    return httpx.Response(
        200, json={"directive": directive, "lease": {"expiresAt": "2099-01-01T00:00:00Z", "heartbeatIntervalSec": 1}}
    )


def job() -> dict[str, Any]:
    return {"schemaVersion": "1", "runId": RUN_ID, "idempotencyKey": f"{RUN_ID}:attempt:1"}


def make_executor(model: FakeModel | None = None) -> RunExecutor:
    client = ControlPlaneClient(BASE, "svc-token-" + "x" * 32, retries=1, backoff_base=0.01)
    registry = AgentRegistry.load(AGENTS_DIR, model=model)
    return RunExecutor(client, "test-worker", event_flush_seconds=0.1, registry=registry)


@pytest.fixture
def executor() -> RunExecutor:
    return make_executor()


def mock_run_protocol(run: dict[str, Any]) -> tuple[respx.Route, respx.Route]:
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(
        return_value=httpx.Response(200, json=claim_body(run=run))
    )
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/heartbeat").mock(return_value=heartbeat_ok())
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    complete = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/complete").mock(return_value=httpx.Response(200, json={}))
    fail = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/fail").mock(return_value=httpx.Response(200, json={}))
    return complete, fail


@respx.mock
async def test_prompt_drift_is_refused_before_any_model_call() -> None:
    """Review Focus 4: the claimed promptSha256 differs from this runtime's agents/ files."""
    model = FakeModel("{}")
    complete, _ = mock_run_protocol(spec_dict("project-manager", input_=PM_CONTEXT, prompt_sha256="0" * 64))

    assert await make_executor(model).process(job()) == "completed"

    result = json.loads(complete.calls[0].request.content)
    assert (result["status"], result["error"]["class"], result["error"]["code"]) == (
        "failed",
        "FATAL",
        "PROMPT_MISMATCH",
    )
    assert model.calls == []


@respx.mock
async def test_llm_agent_without_an_api_key_needs_a_human() -> None:
    complete, _ = mock_run_protocol(spec_dict("project-manager", input_=PM_CONTEXT))

    assert await make_executor(model=None).process(job()) == "completed"

    result = json.loads(complete.calls[0].request.content)
    assert (result["status"], result["error"]["code"]) == ("needs_human", "LLM_NOT_CONFIGURED")


@respx.mock
async def test_llm_agent_succeeds_and_reports_metered_usage(pm_plan: str) -> None:
    model = FakeModel(pm_plan, input_tokens=1000, output_tokens=200)
    complete, _ = mock_run_protocol(spec_dict("project-manager", input_=PM_CONTEXT))

    assert await make_executor(model).process(job()) == "completed"

    result = json.loads(complete.calls[0].request.content)
    assert result["status"] == "succeeded"
    assert result["outputSchema"] == "outputs/ProjectPlan@1"
    assert result["usage"]["llmCalls"] == 1
    assert result["usage"]["inputTokens"] == 1000
    assert result["usage"]["costUsd"] == pytest.approx((1000 * 4 + 200 * 20) / 1e6)


@respx.mock
async def test_unavailable_model_is_reported_as_transient_so_the_run_is_retried() -> None:
    model = FakeModel(raises=LlmUnavailable("rate limited"))
    complete, fail = mock_run_protocol(spec_dict("project-manager", input_=PM_CONTEXT))

    assert await make_executor(model).process(job()) == "requeued"

    assert complete.call_count == 0
    error = json.loads(fail.calls[0].request.content)["error"]
    assert (error["class"], error["code"]) == ("TRANSIENT_INFRA", "LLM_UNAVAILABLE")


@respx.mock
async def test_unavailable_executor_is_reported_as_transient_so_the_run_is_retried() -> None:
    from aether_runtime.clients.executor import ExecutorUnavailable

    model = FakeModel(raises=ExecutorUnavailable("executor answered 502"))
    complete, fail = mock_run_protocol(spec_dict("project-manager", input_=PM_CONTEXT))

    assert await make_executor(model).process(job()) == "requeued"

    assert complete.call_count == 0
    error = json.loads(fail.calls[0].request.content)["error"]
    assert (error["class"], error["code"]) == ("TRANSIENT_INFRA", "EXECUTOR_UNAVAILABLE")


@respx.mock
async def test_happy_path_claims_heartbeats_streams_events_and_completes(executor: RunExecutor) -> None:
    claim = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(
        return_value=httpx.Response(200, json=claim_body())
    )
    hb = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/heartbeat").mock(return_value=heartbeat_ok())
    events = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    complete = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/complete").mock(return_value=httpx.Response(200, json={}))

    assert await executor.process(job()) == "completed"

    assert claim.call_count == 1
    assert json.loads(claim.calls[0].request.content) == {"workerId": "test-worker", "runtimeVersion": __version__}
    assert hb.call_count >= 1
    assert hb.calls[0].request.headers["authorization"] == f"Bearer {TOKEN}"
    sent = [e for call in events.calls for e in json.loads(call.request.content)["events"]]
    assert len(sent) >= 5
    assert {e["type"] for e in sent} == {"node", "message"}
    result = json.loads(complete.calls[0].request.content)
    assert result["status"] == "succeeded"
    assert result["output"] == {"echo": "hi", "steps": 3}
    assert result["usage"]["llmCalls"] == 0  # no fabricated LLM usage


@respx.mock
async def test_unclaimable_run_is_skipped_without_side_effects(executor: RunExecutor) -> None:
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(
        return_value=httpx.Response(409, json={"code": "RUN_NOT_CLAIMABLE", "detail": "Run is CANCELLED"})
    )
    complete = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/complete")
    assert await executor.process(job()) == "skipped"
    assert complete.call_count == 0


@respx.mock
async def test_cancel_directive_stops_agent_and_reports_cancelled(executor: RunExecutor) -> None:
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(
        return_value=httpx.Response(200, json=claim_body({"durationSeconds": 30}))
    )
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/heartbeat").mock(side_effect=[heartbeat_ok(), heartbeat_ok("cancel")])
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    complete = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/complete").mock(return_value=httpx.Response(200, json={}))

    assert await executor.process(job()) == "completed"
    assert json.loads(complete.calls[0].request.content)["status"] == "cancelled"


@respx.mock
async def test_pause_directive_stops_agent_and_reports_paused(executor: RunExecutor) -> None:
    """M6 AC 3: the heartbeat that delivers `pause` (a run or project pause) stops the agent at its next safe point."""
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(
        return_value=httpx.Response(200, json=claim_body({"durationSeconds": 30}))
    )
    heartbeat = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/heartbeat").mock(
        side_effect=[heartbeat_ok(), heartbeat_ok("pause"), heartbeat_ok("pause")]
    )
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    complete = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/complete").mock(return_value=httpx.Response(200, json={}))

    assert await executor.process(job()) == "completed"
    assert json.loads(complete.calls[0].request.content)["status"] == "paused"
    # stopped right after the heartbeat that carried the directive, not at the 30 s end
    assert heartbeat.call_count <= 3


@respx.mock
async def test_lost_lease_abandons_attempt_without_reporting(executor: RunExecutor) -> None:
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(
        return_value=httpx.Response(200, json=claim_body({"durationSeconds": 30}))
    )
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/heartbeat").mock(
        side_effect=[heartbeat_ok(), httpx.Response(409, json={"code": "LEASE_LOST"})]
    )
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    complete = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/complete")

    assert await executor.process(job()) == "abandoned"
    assert complete.call_count == 0


def refused_by_the_executor(executor: RunExecutor, monkeypatch: pytest.MonkeyPatch) -> None:
    """The agent's next executor call is refused RUN_NOT_ACTIVE, as when a cancel revoked the run's token there."""
    from aether_runtime.agents.base import LeaseLost

    class Refused:
        async def run(self, ctx: Any) -> dict[str, Any]:
            raise LeaseLost("RUN_NOT_ACTIVE: the run's capability was revoked")

    monkeypatch.setattr(executor._registry, "create", lambda spec: Refused())


@respx.mock
async def test_an_executor_refusal_after_a_cancel_reports_cancelled(
    executor: RunExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    """IN-162: a cancel revokes the token at the executor before the next heartbeat carries the directive; the run
    asks the control plane once and reports `cancelled` instead of vanishing (which made the reaper retry it)."""
    refused_by_the_executor(executor, monkeypatch)
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(return_value=httpx.Response(200, json=claim_body()))
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/heartbeat").mock(side_effect=[heartbeat_ok(), heartbeat_ok("cancel")])
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    complete = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/complete").mock(return_value=httpx.Response(200, json={}))

    assert await executor.process(job()) == "completed"
    assert json.loads(complete.calls[0].request.content)["status"] == "cancelled"


@respx.mock
async def test_an_executor_refusal_with_the_lease_really_lost_still_abandons(
    executor: RunExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    refused_by_the_executor(executor, monkeypatch)
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(return_value=httpx.Response(200, json=claim_body()))
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/heartbeat").mock(
        side_effect=[heartbeat_ok(), httpx.Response(409, json={"code": "LEASE_LOST"})]
    )
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    complete = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/complete")

    assert await executor.process(job()) == "abandoned"
    assert complete.call_count == 0


@respx.mock
async def test_control_plane_down_at_claim_propagates_so_the_queue_retries(executor: RunExecutor) -> None:
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(return_value=httpx.Response(503))
    with pytest.raises(ControlPlaneUnavailable):
        await executor.process(job())


@respx.mock
async def test_invalid_agent_input_fails_run_with_classified_error(executor: RunExecutor) -> None:
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/claim").mock(
        return_value=httpx.Response(200, json=claim_body({"durationSeconds": 10_000}))
    )
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/heartbeat").mock(return_value=heartbeat_ok())
    respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    complete = respx.post(f"{BASE}/internal/v1/runs/{RUN_ID}/complete").mock(return_value=httpx.Response(200, json={}))

    assert await executor.process(job()) == "completed"
    result = json.loads(complete.calls[0].request.content)
    assert result["status"] == "failed"
    assert result["error"]["code"] == "INVALID_INPUT"


def test_log_redaction_scrubs_registered_secrets_and_tokens() -> None:
    register_secret("runtime-service-token-abcdef0123456789")
    line = f'{{"msg": "auth with runtime-service-token-abcdef0123456789 and {TOKEN}"}}'
    out = scrub(line)
    assert "runtime-service-token-abcdef0123456789" not in out
    assert TOKEN not in out
