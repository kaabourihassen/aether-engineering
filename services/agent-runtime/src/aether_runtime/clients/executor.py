"""The runtime's side of the executor workspace API (doc 07 §6), authenticated by the run's capability token (IN-65).

Errors are classified for the agent loop:
- a 4xx answer is an ``ExecutorProblem`` (the tool call failed; the model sees it and may correct itself);
- 409 ``RUN_NOT_ACTIVE`` is ``LeaseLost`` (the control plane moved on: stop without reporting);
- 429 ``SANDBOX_BUSY`` waits ``Retry-After`` and tries again, up to a cumulative ``BUSY_BUDGET_S``;
- 5xx, connection and timeout errors, and a sandbox still busy after the budget, are ``ExecutorUnavailable``
  (TRANSIENT_INFRA: the control plane re-queues the run);
- 401 re-reads the token once (a renewed capability) before giving up.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

import httpx

from aether_runtime.agents.base import LeaseLost

BUSY_BUDGET_S = 300.0
DEFAULT_RETRY_AFTER_S = 10.0
# A suite or an install may run for minutes inside the sandbox; the executor enforces its own timeouts.
TIMEOUT = httpx.Timeout(1800.0, connect=5.0)


class ExecutorUnavailable(Exception):
    """The executor cannot serve the call now: TRANSIENT_INFRA / EXECUTOR_UNAVAILABLE."""


class ExecutorProblem(Exception):
    def __init__(self, status: int, code: str, detail: str, body: dict[str, Any]) -> None:
        super().__init__(f"{status} {code}: {detail}")
        self.status = status
        self.code = code
        self.detail = detail
        self.body = body


class ExecutorClient:
    def __init__(
        self,
        http: httpx.AsyncClient,
        token: Callable[[], str],
        *,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._http = http
        self._token = token
        self._sleep = sleep

    @classmethod
    def create(cls, base_url: str, token: Callable[[], str]) -> ExecutorClient:
        return cls(httpx.AsyncClient(base_url=base_url, timeout=TIMEOUT), token)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def call(self, workspace_id: str, route: str, body: dict[str, Any]) -> dict[str, Any]:
        waited = 0.0
        reauthed = False
        while True:
            try:
                res = await self._http.post(
                    f"/v1/workspaces/{workspace_id}/{route}",
                    json=body,
                    headers={"authorization": f"Bearer {self._token()}"},
                )
            except httpx.HTTPError as e:
                raise ExecutorUnavailable(f"executor unreachable: {type(e).__name__}: {e}") from e
            if res.is_success:
                data = res.json() if res.content else {}
                return data if isinstance(data, dict) else {"result": data}
            problem = _problem(res)
            code = str(problem.get("code", ""))
            detail = str(problem.get("detail", res.reason_phrase))
            if res.status_code >= 500:
                raise ExecutorUnavailable(f"executor answered {res.status_code} {code}: {detail}")
            if res.status_code == 409 and code == "RUN_NOT_ACTIVE":
                raise LeaseLost(detail)
            if res.status_code == 429:
                delay = _retry_after(res)
                if waited + delay > BUSY_BUDGET_S:
                    raise ExecutorUnavailable(f"{code or 'SANDBOX_BUSY'}: still busy after {waited:.0f} s of waiting")
                waited += delay
                await self._sleep(delay)
                continue
            if res.status_code == 401 and not reauthed:
                reauthed = True
                continue
            raise ExecutorProblem(res.status_code, code or "UNKNOWN", detail, problem)


def _problem(res: httpx.Response) -> dict[str, Any]:
    try:
        body = res.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def _retry_after(res: httpx.Response) -> float:
    try:
        return max(1.0, float(res.headers.get("retry-after", DEFAULT_RETRY_AFTER_S)))
    except ValueError:
        return DEFAULT_RETRY_AFTER_S
