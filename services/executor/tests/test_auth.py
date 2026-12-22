"""Capability-token auth on the executor (doc 07 §4, doc 13 capability layer, doc 14 §2 hostile rows, IN-48)."""

from __future__ import annotations

import time

import httpx
import jwt
import pytest
from aether_executor.auth import CapabilityVerifier, RevocationList, require
from aether_executor.errors import Forbidden, RunNotActive, Unauthenticated
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from executor_fixtures import JWKS, KID, SERVICE_TOKEN, capability, new_id

WS = "0193f2c1-7b2a-7cc0-8f00-0000000000c1"


class FakeControlPlane:
    def __init__(self) -> None:
        self.jwks_calls = 0
        self.revocations: list[dict[str, object]] = []
        self.auth: list[str | None] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.url.path == "/internal/v1/.well-known/jwks.json":
            self.jwks_calls += 1
            return httpx.Response(200, json=JWKS)
        if request.url.path == "/internal/v1/revocations":
            self.auth.append(request.headers.get("authorization"))
            after = request.url.params.get("after")
            items = self.revocations if after is None else [r for r in self.revocations if str(r["cursor"]) > after]
            cursor = str(items[-1]["cursor"]) if items else (after or "0")
            return httpx.Response(
                200, json={"items": [{k: v for k, v in r.items() if k != "cursor"} for r in items], "cursor": cursor}
            )
        return httpx.Response(404)

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(base_url="http://cp", transport=httpx.MockTransport(self.handler))


@pytest.fixture
def cp() -> FakeControlPlane:
    return FakeControlPlane()


async def test_valid_token_passes(cp: FakeControlPlane) -> None:
    run = new_id()
    cap = await CapabilityVerifier(cp.client()).verify(capability(run, wsp=WS))
    assert cap.run_id == run
    assert cap.wsp == WS
    assert cap.tools == frozenset({"ws.read", "ws.write"})
    # The JWKS is cached.
    await CapabilityVerifier(cp.client()).verify(capability(run, wsp=WS))
    verifier = CapabilityVerifier(cp.client())
    await verifier.verify(capability(run, wsp=WS))
    await verifier.verify(capability(run, wsp=WS))
    assert cp.jwks_calls == 3


@pytest.mark.parametrize(
    "token",
    [
        pytest.param(lambda: capability(new_id(), wsp=WS, exp_in=-60, iat=int(time.time()) - 1000), id="expired"),
        pytest.param(lambda: capability(new_id(), wsp=WS, aud="aether-control-plane"), id="wrong-audience"),
        pytest.param(
            lambda: jwt.encode({"sub": "run:x", "aud": "aether-executor"}, "k" * 32, algorithm="HS256"), id="hs256"
        ),
        pytest.param(lambda: capability(new_id(), wsp=WS, key=Ed25519PrivateKey.generate()), id="foreign-key"),
        pytest.param(lambda: "not-a-jwt", id="garbage"),
    ],
)
async def test_bad_tokens_are_unauthenticated(cp: FakeControlPlane, token: object) -> None:
    with pytest.raises(Unauthenticated):
        await CapabilityVerifier(cp.client()).verify(token())  # type: ignore[operator]


async def test_unknown_kid_refetches_the_jwks_once(cp: FakeControlPlane) -> None:
    verifier = CapabilityVerifier(cp.client())
    await verifier.verify(capability(new_id(), wsp=WS))
    with pytest.raises(Unauthenticated):
        await verifier.verify(capability(new_id(), wsp=WS, kid="rotated"))
    assert cp.jwks_calls == 2
    assert KID  # the known key still works afterwards
    await verifier.verify(capability(new_id(), wsp=WS))
    assert cp.jwks_calls == 2


async def test_tool_and_workspace_must_match(cp: FakeControlPlane) -> None:
    revocations = RevocationList(cp.client(), SERVICE_TOKEN)
    verifier = CapabilityVerifier(cp.client())
    reader = await verifier.verify(capability(new_id(), wsp=WS, tools=["ws.read"]))
    require(reader, "ws.read", WS, revocations)
    with pytest.raises(Forbidden):
        require(reader, "ws.write", WS, revocations)
    with pytest.raises(Forbidden):  # hostile row: a token for another workspace
        require(reader, "ws.read", new_id(), revocations)
    unbound = await verifier.verify(capability(new_id(), wsp=None))
    with pytest.raises(Forbidden):
        require(unbound, "ws.read", WS, revocations)


async def test_revoked_run_is_not_active(cp: FakeControlPlane) -> None:
    run = new_id()
    verifier = CapabilityVerifier(cp.client())
    revocations = RevocationList(cp.client(), SERVICE_TOKEN)
    cap = await verifier.verify(capability(run, wsp=WS, iat=int(time.time()) - 5))
    require(cap, "ws.read", WS, revocations)
    cp.revocations.append({"runId": run, "status": "CANCELLED", "at": _iso(time.time()), "cursor": "1"})
    await revocations.poll_once()
    assert cp.auth == [f"Bearer {SERVICE_TOKEN}"]
    with pytest.raises(RunNotActive):
        require(cap, "ws.read", WS, revocations)
    # A resumed run gets a fresh token, issued after the revocation: that one is honoured.
    fresh = await verifier.verify(capability(run, wsp=WS, iat=int(time.time()) + 2))
    require(fresh, "ws.read", WS, revocations)
    # The next poll continues from the cursor (nothing new).
    await revocations.poll_once()
    assert revocations.cursor == "1"


def _iso(ts: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ts)) + f".{int(ts % 1 * 1e6):06d}Z"


async def test_claims_agent_and_task(cp: FakeControlPlane) -> None:
    run, task = new_id(), new_id()
    cap = await CapabilityVerifier(cp.client()).verify(capability(run, wsp=WS, tsk=task))
    assert cap.agt == "backend-developer@1.0.0"
    assert cap.tsk == task
    bare = await CapabilityVerifier(cp.client()).verify(capability(run, wsp=WS))
    assert bare.tsk is None
