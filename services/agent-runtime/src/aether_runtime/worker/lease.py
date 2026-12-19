"""Run lease: periodic heartbeats, token renewal and control-plane directives (blueprint 04 §7)."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Callable
from typing import Any, Literal

from aether_contracts import HeartbeatRequest, Usage

from aether_runtime.clients.control_plane import ControlPlaneClient, ControlPlaneError, ControlPlaneUnavailable

log = logging.getLogger(__name__)

Directive = Literal["continue", "pause", "cancel", "lost"]


class LeaseKeeper:
    def __init__(
        self,
        client: ControlPlaneClient,
        run_id: str,
        token: str,
        interval_s: float,
        progress: Callable[[], tuple[int, dict[str, Any]]],
    ) -> None:
        self._client = client
        self._run_id = run_id
        self.token = token
        self._interval = interval_s
        self._progress = progress
        self._directive: Directive = "continue"
        self._task: asyncio.Task[None] | None = None
        self.heartbeats = 0

    def current(self) -> Directive:
        return self._directive

    async def beat(self) -> None:
        step, usage = self._progress()
        try:
            resp = await self._client.heartbeat(
                self._run_id,
                self.token,
                HeartbeatRequest(step=step, usage_so_far=Usage.model_validate(usage), status="running"),
            )
        except ControlPlaneError as exc:
            if exc.code in {"LEASE_LOST", "RUN_NOT_ACTIVE"} or exc.status in {401, 403}:
                log.warning("lease lost for run %s: %s", self._run_id, exc, extra={"run_id": self._run_id})
                self._directive = "lost"
                return
            raise
        except ControlPlaneUnavailable as exc:
            # Keep working; if the outage outlasts the lease, the next successful beat reports LEASE_LOST.
            log.warning("heartbeat failed for run %s: %s", self._run_id, exc, extra={"run_id": self._run_id})
            return
        self.heartbeats += 1
        if resp.capability_token:
            self.token = resp.capability_token
        if self._directive != "lost":
            self._directive = resp.directive

    async def _loop(self) -> None:
        while True:
            await self.beat()
            if self._directive == "lost":
                return
            await asyncio.sleep(self._interval)

    def start(self) -> None:
        self._task = asyncio.create_task(self._loop(), name=f"lease-{self._run_id}")

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._task
