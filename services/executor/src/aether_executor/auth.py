"""Who may call the executor (doc 07 §4, doc 13 capability layer, IN-48).

The runtime presents a run capability token: Ed25519-signed by the control plane, audience aether-executor, verified
against the control plane's JWKS. Its `tools` and `wsp` claims decide what it may do; the workspace in the URL must be
the one in the token. The control plane presents the executor service token on /v1/admin.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import httpx
import jwt

from .errors import Forbidden, RunNotActive, Unauthenticated

log = logging.getLogger("aether_executor.auth")

ISSUER = "aether-control-plane"
AUDIENCE = "aether-executor"
JWKS_PATH = "/internal/v1/.well-known/jwks.json"
REVOCATIONS_PATH = "/internal/v1/revocations"
LEEWAY_SECONDS = 5


@dataclass(frozen=True)
class Capability:
    run_id: str
    tools: frozenset[str]
    wsp: str | None
    prj: str | None
    repo: str | None
    iat: int
    exp: int
    agt: str | None = None  # agent key@version, for the Aether-Agent commit trailer
    tsk: str | None = None  # the run's task id


class CapabilityVerifier:
    """Verifies capability tokens. `http` has the control plane as base URL; the JWKS is cached and refetched once
    when a token names a key id the cache does not know (key rotation)."""

    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http
        self._keys: dict[str, Any] = {}
        self._lock = asyncio.Lock()

    async def verify(self, token: str) -> Capability:
        try:
            header = jwt.get_unverified_header(token)
        except jwt.PyJWTError as exc:
            raise Unauthenticated("Malformed capability token") from exc
        if header.get("alg") != "EdDSA":
            raise Unauthenticated("Capability tokens are EdDSA-signed")
        key = await self._key(str(header.get("kid", "")))
        try:
            claims = jwt.decode(
                token,
                key,
                algorithms=["EdDSA"],
                audience=AUDIENCE,
                issuer=ISSUER,
                leeway=LEEWAY_SECONDS,
                options={"require": ["exp", "iat", "sub", "aud", "iss"]},
            )
        except jwt.PyJWTError as exc:
            raise Unauthenticated(f"Invalid capability token: {exc}") from exc
        sub = str(claims["sub"])
        if not sub.startswith("run:"):
            raise Unauthenticated("Capability token subject is not a run")
        tools = claims.get("tools")
        return Capability(
            run_id=sub.removeprefix("run:"),
            tools=frozenset(str(t) for t in tools) if isinstance(tools, list) else frozenset(),
            wsp=_str_or_none(claims.get("wsp")),
            prj=_str_or_none(claims.get("prj")),
            repo=_str_or_none(claims.get("repo")),
            iat=int(claims["iat"]),
            exp=int(claims["exp"]),
            agt=_str_or_none(claims.get("agt")),
            tsk=_str_or_none(claims.get("tsk")),
        )

    async def _key(self, kid: str) -> Any:
        if kid not in self._keys:
            async with self._lock:
                if kid not in self._keys:
                    await self._refresh()
        if kid not in self._keys:
            raise Unauthenticated("Unknown signing key")
        return self._keys[kid]

    async def _refresh(self) -> None:
        try:
            resp = await self.http.get(JWKS_PATH)
            resp.raise_for_status()
            keyset = jwt.PyJWKSet.from_dict(resp.json())
        except (httpx.HTTPError, jwt.PyJWTError, ValueError) as exc:
            raise Unauthenticated(f"Cannot load the control plane's signing keys: {exc}") from exc
        self._keys = {k.key_id: k.key for k in keyset.keys if k.key_id}


def _str_or_none(value: object) -> str | None:
    return str(value) if isinstance(value, str) and value else None


class RevocationList:
    """Runs whose tokens are no longer honoured, from GET /internal/v1/revocations (polled). A token is revoked when
    it was issued at or before its run's revocation time; a resumed run's fresh token is honoured."""

    def __init__(
        self,
        http: httpx.AsyncClient,
        service_token: str,
        *,
        on_revoked: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        self.http = http
        self.service_token = service_token
        self.cursor: str | None = None
        self._revoked_at: dict[str, float] = {}
        # Called for each new revocation of a run (M3b: its sandbox containers are removed). A run paused, resumed
        # and cancelled is revoked twice; a repeated feed item is not a new revocation.
        self.on_revoked = on_revoked
        self._cleanups: set[asyncio.Task[None]] = set()

    def is_revoked(self, run_id: str, issued_at: int) -> bool:
        at = self._revoked_at.get(run_id)
        return at is not None and issued_at <= at

    async def poll_once(self) -> None:
        while True:
            params = {"after": self.cursor} if self.cursor else {}
            resp = await self.http.get(
                REVOCATIONS_PATH, params=params, headers={"Authorization": f"Bearer {self.service_token}"}
            )
            resp.raise_for_status()
            page = resp.json()
            newly: list[str] = []
            for item in page["items"]:
                at = datetime.fromisoformat(str(item["at"]).replace("Z", "+00:00")).timestamp()
                run_id = str(item["runId"])
                if at > self._revoked_at.get(run_id, float("-inf")):
                    newly.append(run_id)
                self._revoked_at[run_id] = max(at, self._revoked_at.get(run_id, 0.0))
            # The whole page is enforced before any cleanup: sandbox cleanup waits on Docker, revocation must not.
            for run_id in newly:
                self._cleanup(run_id)
            self.cursor = str(page["cursor"])
            if len(page["items"]) < 500:
                return

    def _cleanup(self, run_id: str) -> None:
        if self.on_revoked is None:
            return
        task = asyncio.ensure_future(self._run_cleanup(self.on_revoked, run_id))
        self._cleanups.add(task)
        task.add_done_callback(self._cleanups.discard)

    @staticmethod
    async def _run_cleanup(hook: Callable[[str], Awaitable[None]], run_id: str) -> None:
        try:
            await hook(run_id)
        except Exception as exc:  # a Docker hiccup must not stop the revocation feed
            log.warning("cleanup of revoked run %s failed: %s", run_id, exc)

    async def settle(self) -> None:
        """Waits for the cleanups started so far (tests, shutdown)."""
        while self._cleanups:
            await asyncio.gather(*list(self._cleanups), return_exceptions=True)

    async def run_forever(self, interval_seconds: float) -> None:
        while True:
            try:
                await self.poll_once()
            except (httpx.HTTPError, KeyError, ValueError) as exc:
                log.warning("revocation poll failed: %s", exc)
            await asyncio.sleep(interval_seconds)


def require(cap: Capability, tool: str, workspace_id: str, revocations: RevocationList) -> None:
    """The capability layer (doc 13): the tool is granted and the workspace is the token's own."""
    if revocations.is_revoked(cap.run_id, cap.iat):
        raise RunNotActive("The run of this token is no longer active")
    if tool not in cap.tools:
        raise Forbidden(f"The token does not grant {tool}")
    if cap.wsp is None or cap.wsp.lower() != workspace_id.lower():
        raise Forbidden("The token is not bound to this workspace")


def service_token_matches(presented: str | None, expected: str) -> bool:
    return presented is not None and bool(expected) and hmac.compare_digest(presented.encode(), expected.encode())


async def cancel_task(task: asyncio.Task[None] | None) -> None:
    if task:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
