"""The proxy's admin API, for the executor only (bearer token from a Docker secret).

PUT    /v1/sessions/{sid}   {"subnet": "172.30.0.0/16", "allow": ["registry.npmjs.org"]} → 204 (409: subnet overlap)
GET    /v1/sessions/{sid}   → {"connections": [...], "dropped": n}
DELETE /v1/sessions/{sid}   → the same log; the session's tunnels are closed

The listener is reachable from sandbox networks too (the proxy joins them), so every call needs the token.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import re
from ipaddress import ip_network
from typing import Any

from .proxy import HEAD_LIMIT, HEAD_TIMEOUT_S, Sessions

MAX_BODY = 64 * 1024
MAX_ALLOW = 100
SESSION_PATH = re.compile(r"^/v1/sessions/([A-Za-z0-9-]{1,64})$")
HOSTNAME = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")
REASONS = {200: "OK", 204: "No Content", 400: "Bad Request", 401: "Unauthorized", 404: "Not Found", 409: "Conflict"}


class BadRequest(Exception):
    pass


def _session_body(raw: bytes) -> tuple[Any, set[str]]:
    try:
        body = json.loads(raw)
        subnet = ip_network(body["subnet"])
        allow = body["allow"]
    except (ValueError, KeyError, TypeError) as exc:
        raise BadRequest(str(exc)) from exc
    if not isinstance(allow, list) or len(allow) > MAX_ALLOW:
        raise BadRequest("allow must be a list of hostnames")
    if not all(isinstance(h, str) and len(h) <= 253 and HOSTNAME.match(h) for h in allow):
        raise BadRequest("allow must be a list of lowercase hostnames")
    return subnet, set(allow)


def _route(sessions: Sessions, method: str, path: str, body: bytes) -> tuple[int, Any]:
    m = SESSION_PATH.match(path)
    if not m:
        return 404, None
    sid = m.group(1)
    if method == "PUT":
        try:
            subnet, allow = _session_body(body)
        except BadRequest:
            return 400, None
        try:
            sessions.put(sid, subnet, allow)
        except ValueError:
            return 409, None
        return 204, None
    if method in ("GET", "DELETE"):
        result = sessions.log(sid) if method == "GET" else sessions.close(sid)
        return (404, None) if result is None else (200, result)
    return 404, None


async def _respond(writer: asyncio.StreamWriter, status: int, payload: Any = None) -> None:
    body = b"" if payload is None else json.dumps(payload).encode()
    head = f"HTTP/1.1 {status} {REASONS.get(status, 'Error')}\r\nConnection: close\r\nContent-Length: {len(body)}\r\n"
    if body:
        head += "Content-Type: application/json\r\n"
    writer.write(head.encode() + b"\r\n" + body)
    with contextlib.suppress(ConnectionError):
        await writer.drain()


async def handle_admin(
    reader: asyncio.StreamReader, writer: asyncio.StreamWriter, sessions: Sessions, token: str
) -> None:
    try:
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), HEAD_TIMEOUT_S)
            lines = head.decode("latin-1").split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            headers = {k.strip().lower(): v.strip() for k, _, v in (h.partition(":") for h in lines[1:] if h)}
            length = int(headers.get("content-length", "0"))
            if length < 0 or length > MAX_BODY:
                raise BadRequest("body too large")
            body = await asyncio.wait_for(reader.readexactly(length), HEAD_TIMEOUT_S) if length else b""
        except (asyncio.LimitOverrunError, asyncio.IncompleteReadError, TimeoutError, ValueError, BadRequest):
            await _respond(writer, 400)
            return
        given = headers.get("authorization", "")
        if not token or not hmac.compare_digest(given.encode(), f"Bearer {token}".encode()):
            await _respond(writer, 401)
            return
        status, payload = _route(sessions, method, path, body)
        await _respond(writer, status, payload)
    finally:
        writer.close()


async def serve_admin(sessions: Sessions, host: str, port: int, token: str) -> asyncio.Server:
    async def on_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await handle_admin(reader, writer, sessions, token)

    return await asyncio.start_server(on_client, host, port, limit=HEAD_LIMIT)
