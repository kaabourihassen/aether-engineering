"""Asynchronous provisioning (I-4a): POST answers 200 when the job is done, 202 while it runs (doc 11 §3)."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from aether_executor.errors import InvalidInput, Upstream
from aether_executor.workspaces import ProvisionJobs
from executor_fixtures import new_id
from test_workspaces import request


class SlowWorkspaces:
    def __init__(self) -> None:
        self.calls = 0
        self.gate = asyncio.Event()
        self.fail: list[BaseException] = []

    async def provision(self, req: Any) -> str:
        self.calls += 1
        await self.gate.wait()
        if self.fail:
            raise self.fail.pop(0)
        return f"result-{req.workspace_id}"


async def test_answers_none_while_running_then_the_result() -> None:
    ws = SlowWorkspaces()
    jobs = ProvisionJobs(ws, wait_s=0.01)  # type: ignore[arg-type]
    req = request("file:///x", new_id())
    assert await jobs.submit(req) is None
    ws.gate.set()
    await asyncio.sleep(0)
    assert await jobs.submit(req) == f"result-{req.workspace_id}"
    assert ws.calls == 1
    assert await jobs.submit(req) == f"result-{req.workspace_id}"  # done jobs are forgotten: provision is idempotent
    assert ws.calls == 2


async def test_fast_provision_answers_at_once() -> None:
    ws = SlowWorkspaces()
    ws.gate.set()
    req = request("file:///x", new_id())
    assert await ProvisionJobs(ws, wait_s=1.0).submit(req) == f"result-{req.workspace_id}"  # type: ignore[arg-type]


async def test_concurrent_submits_share_one_job() -> None:
    ws = SlowWorkspaces()
    jobs = ProvisionJobs(ws, wait_s=0.01)  # type: ignore[arg-type]
    req = request("file:///x", new_id())
    assert await asyncio.gather(jobs.submit(req), jobs.submit(req)) == [None, None]
    assert ws.calls == 1
    ws.gate.set()
    await asyncio.sleep(0)
    assert await jobs.submit(req) is not None
    assert ws.calls == 1


async def test_error_is_reported_once_then_retried() -> None:
    ws = SlowWorkspaces()
    ws.fail.append(InvalidInput("base ref 'nope' not found"))
    jobs = ProvisionJobs(ws, wait_s=0.01)  # type: ignore[arg-type]
    req = request("file:///x", new_id())
    assert await jobs.submit(req) is None
    ws.gate.set()
    await asyncio.sleep(0)
    with pytest.raises(InvalidInput):
        await jobs.submit(req)
    assert await jobs.submit(req) is not None  # a later POST runs again
    assert ws.calls == 2


async def test_unexpected_error_is_upstream() -> None:
    ws = SlowWorkspaces()
    ws.fail.append(RuntimeError("disk exploded"))
    ws.gate.set()
    with pytest.raises(Upstream):
        await ProvisionJobs(ws, wait_s=1.0).submit(request("file:///x", new_id()))  # type: ignore[arg-type]
