"""RunExecutor against a mocked control plane (respx). Exercises the M1 run protocol end to end."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
import respx
from aether_runtime.clients.control_plane import ControlPlaneClient, ControlPlaneUnavailable
from aether_runtime.redaction import register_secret, scrub
from aether_runtime.worker.run_executor import RunExecutor

BASE = "http://cp"
RUN_ID = "0193f2c1-7b2a-7cc0-8f00-000000000001"
TOKEN = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJydW46MSJ9.c2lnbmF0dXJlLXZhbHVl"


def claim_body(input_: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "run": {
            "runId": RUN_ID,
            "attempt": 1,
            "resumeFromCheckpoint": False,
            "agent": {
                "key": "echo",
                "version": "0.1.0",
                "promptSha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "outputSchema": "outputs/EchoOutput@1",
                "modelPolicy": {"primary": "none"},
            },
            "purpose": "test",
            "input": input_ if input_ is not None else {"durationSeconds": 1, "message": "hi"},
            "limits": {"maxSteps": 100, "maxCostUsd": 0, "wallClockSec": 60, "maxOutputTokens": 1},
            "allowedTools": [],
        },
        "capabilityToken": TOKEN,
        "lease": {"expiresAt": "2099-01-01T00:00:00Z", "heartbeatIntervalSec": 1},
    }


def heartbeat_ok(directive: str = "continue") -> httpx.Response:
    return httpx.Response(
        200, json={"directive": directive, "lease": {"expiresAt": "2099-01-01T00:00:00Z", "heartbeatIntervalSec": 1}}
    )


def job() -> dict[str, Any]:
    return {"schemaVersion": "1", "runId": RUN_ID, "idempotencyKey": f"{RUN_ID}:attempt:1"}


@pytest.fixture
def executor() -> RunExecutor:
    client = ControlPlaneClient(BASE, "svc-token-" + "x" * 32, retries=1, backoff_base=0.01)
    return RunExecutor(client, "test-worker", event_flush_seconds=0.1)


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
    assert json.loads(claim.calls[0].request.content) == {"workerId": "test-worker", "runtimeVersion": "0.1.0"}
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
