"""Buffered, batched run-event delivery (at-least-once; the control plane dedupes by eventId)."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Callable
from typing import Any

from aether_contracts import RunEventBatch

from aether_runtime.clients.control_plane import ControlPlaneClient, ControlPlaneError, ControlPlaneUnavailable

log = logging.getLogger(__name__)
MAX_BATCH = 500


class EventSink:
    def __init__(
        self, client: ControlPlaneClient, run_id: str, token: Callable[[], str], flush_interval_s: float
    ) -> None:
        self._client = client
        self._run_id = run_id
        self._token = token
        self._interval = flush_interval_s
        self._buffer: list[dict[str, Any]] = []
        self._lock = asyncio.Lock()
        self._task: asyncio.Task[None] | None = None
        self.sent = 0

    async def emit(self, event: dict[str, Any]) -> None:
        self._buffer.append(event)
        if len(self._buffer) >= MAX_BATCH:
            await self.flush()

    async def flush(self) -> None:
        async with self._lock:
            while self._buffer:
                chunk = self._buffer[:MAX_BATCH]
                batch = RunEventBatch.model_validate({"events": chunk})  # contract check before sending
                try:
                    await self._client.post_events(self._run_id, self._token(), batch)
                except (ControlPlaneError, ControlPlaneUnavailable) as exc:
                    log.warning(
                        "event delivery failed for run %s: %s", self._run_id, exc, extra={"run_id": self._run_id}
                    )
                    return  # keep buffered; retried on next flush
                del self._buffer[: len(chunk)]
                self.sent += len(chunk)

    async def _loop(self) -> None:
        while True:
            await asyncio.sleep(self._interval)
            await self.flush()

    def start(self) -> None:
        self._task = asyncio.create_task(self._loop(), name=f"events-{self._run_id}")

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
        await self.flush()
