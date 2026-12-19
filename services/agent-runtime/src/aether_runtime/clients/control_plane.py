"""Typed client for the control plane internal API (/internal/v1). Every payload is a generated contract model."""

from __future__ import annotations

import asyncio
import logging
import random
from typing import Any

import httpx
from aether_contracts import (
    AgentRunResult,
    ClaimRequest,
    ClaimResponse,
    HeartbeatRequest,
    HeartbeatResponse,
    MemoryChunksUpsert,
    MemoryDocumentBody,
    MemorySearchRequest,
    MemorySearchResponse,
    RunEventBatch,
    RunFailureReport,
    WorkerHeartbeat,
    to_wire,
)

log = logging.getLogger(__name__)

RETRY_STATUSES = {502, 503, 504}


class ControlPlaneError(Exception):
    """Non-retryable error answered by the control plane (problem+json)."""

    def __init__(self, status: int, code: str, detail: str = "", reason: str | None = None) -> None:
        super().__init__(f"{status} {code}{f' ({reason})' if reason else ''}: {detail}")
        self.status = status
        self.code = code
        self.detail = detail
        self.reason = reason


class ControlPlaneUnavailable(Exception):
    """The control plane could not be reached after retries (transient infrastructure failure)."""


class ControlPlaneClient:
    def __init__(
        self,
        base_url: str,
        service_token: str,
        *,
        client: httpx.AsyncClient | None = None,
        retries: int = 4,
        backoff_base: float = 0.5,
    ) -> None:
        self._service_token = service_token
        self._http = client or httpx.AsyncClient(base_url=base_url, timeout=httpx.Timeout(10.0, connect=5.0))
        self._retries = retries
        self._backoff_base = backoff_base

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _post(self, path: str, body: dict[str, Any], token: str) -> dict[str, Any] | None:
        return await self._request("POST", path, body, token)

    async def _request(self, method: str, path: str, body: dict[str, Any] | None, token: str) -> dict[str, Any] | None:
        """Request with retries on network errors / 5xx. Every internal endpoint is idempotent by design."""
        last: Exception | None = None
        for attempt in range(self._retries + 1):
            try:
                resp = await self._http.request(method, path, json=body, headers={"Authorization": f"Bearer {token}"})
            except httpx.TransportError as exc:
                last = exc
            else:
                if resp.status_code < 300:
                    return resp.json() if resp.content else None
                if resp.status_code not in RETRY_STATUSES:
                    problem: dict[str, Any] = {}
                    try:
                        problem = resp.json()
                    except ValueError:
                        pass
                    reason = problem.get("reason")
                    raise ControlPlaneError(
                        resp.status_code,
                        str(problem.get("code", "UNKNOWN")),
                        str(problem.get("detail", "")),
                        str(reason) if reason is not None else None,
                    )
                last = ControlPlaneError(resp.status_code, "UPSTREAM", resp.text[:200])
            if attempt < self._retries:
                delay = self._backoff_base * 2**attempt * (0.5 + random.random())  # noqa: S311 (jitter, not crypto)
                await asyncio.sleep(delay)
        raise ControlPlaneUnavailable(f"control plane unavailable for {path}: {last}")

    async def claim(self, run_id: str, worker_id: str, runtime_version: str) -> ClaimResponse:
        body = to_wire(ClaimRequest(worker_id=worker_id, runtime_version=runtime_version))
        data = await self._post(f"/internal/v1/runs/{run_id}/claim", body, self._service_token)
        return ClaimResponse.model_validate(data)

    async def heartbeat(self, run_id: str, token: str, req: HeartbeatRequest) -> HeartbeatResponse:
        data = await self._post(f"/internal/v1/runs/{run_id}/heartbeat", to_wire(req), token)
        return HeartbeatResponse.model_validate(data)

    async def post_events(self, run_id: str, token: str, batch: RunEventBatch) -> None:
        await self._post(f"/internal/v1/runs/{run_id}/events", to_wire(batch), token)

    async def complete(self, run_id: str, token: str, result: AgentRunResult) -> None:
        await self._post(f"/internal/v1/runs/{run_id}/complete", to_wire(result), token)

    async def fail(self, run_id: str, token: str, report: RunFailureReport) -> None:
        await self._post(f"/internal/v1/runs/{run_id}/fail", to_wire(report), token)

    async def worker_heartbeat(self, hb: WorkerHeartbeat) -> None:
        await self._post("/internal/v1/workers/heartbeat", to_wire(hb), self._service_token)

    async def get_memory_document(self, document_id: str) -> MemoryDocumentBody:
        data = await self._request("GET", f"/internal/v1/memory/documents/{document_id}", None, self._service_token)
        return MemoryDocumentBody.model_validate(data)

    async def post_memory_chunks(self, upsert: MemoryChunksUpsert) -> None:
        await self._post("/internal/v1/memory/chunks", to_wire(upsert), self._service_token)

    async def memory_search(self, token: str, req: MemorySearchRequest) -> MemorySearchResponse:
        data = await self._post("/internal/v1/memory/search", to_wire(req), token)
        return MemorySearchResponse.model_validate(data)
