"""Client of the egress proxy's admin API (services/egress-proxy): one session per install."""

from __future__ import annotations

from typing import Any

import httpx

from .errors import Upstream


class EgressClient:
    def __init__(self, http: httpx.AsyncClient, token: str) -> None:
        self.http = http
        self.headers = {"Authorization": f"Bearer {token}"}

    async def open(self, sid: str, subnet: str, allow: list[str]) -> None:
        try:
            resp = await self.http.put(
                f"/v1/sessions/{sid}", json={"subnet": subnet, "allow": allow}, headers=self.headers
            )
        except httpx.HTTPError as exc:
            raise Upstream(f"egress proxy unreachable: {exc}") from exc
        if resp.status_code != 204:
            raise Upstream(f"egress proxy refused the session ({resp.status_code})")

    async def close(self, sid: str) -> dict[str, Any]:
        """The session's log; empty when the proxy no longer has the session."""
        try:
            resp = await self.http.delete(f"/v1/sessions/{sid}", headers=self.headers)
        except httpx.HTTPError as exc:
            raise Upstream(f"egress proxy unreachable: {exc}") from exc
        if resp.status_code == 404:
            return {"connections": [], "dropped": 0}
        if resp.status_code != 200:
            raise Upstream(f"egress proxy refused to close the session ({resp.status_code})")
        body: dict[str, Any] = resp.json()
        return body
