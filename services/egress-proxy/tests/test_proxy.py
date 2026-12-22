"""Egress proxy (doc 11 §6; doc 13 TH2; doc 14 §2 row "install phase request to a non-allowlisted domain")."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from dataclasses import dataclass
from ipaddress import ip_network

import pytest
from aether_egress.admin import serve_admin
from aether_egress.proxy import Sessions, serve_proxy

TOKEN = "t0ken-for-tests"
PUBLIC = "93.184.216.34"


@dataclass
class Env:
    sessions: Sessions
    proxy_port: int
    admin_port: int
    upstream_port: int


async def _echo(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()
    writer.close()


@pytest.fixture
async def env() -> AsyncIterator[Env]:
    sessions = Sessions()
    upstream = await asyncio.start_server(_echo, "127.0.0.1", 0)
    up_port = upstream.sockets[0].getsockname()[1]
    resolved = {
        "registry.npmjs.org": [PUBLIC],
        "internal.example.com": ["10.0.0.5"],
        "mixed.example.com": [PUBLIC, "127.0.0.1"],
    }

    async def resolve(host: str) -> list[str]:
        return resolved.get(host, [PUBLIC])

    async def connect(_addr: str, _port: int) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        return await asyncio.open_connection("127.0.0.1", up_port)

    proxy = await serve_proxy(sessions, "127.0.0.1", 0, resolve=resolve, connect=connect)
    admin = await serve_admin(sessions, "127.0.0.1", 0, TOKEN)
    yield Env(sessions, proxy.sockets[0].getsockname()[1], admin.sockets[0].getsockname()[1], up_port)
    for server in (proxy, admin, upstream):
        server.close()
    await sessions.close_all()


async def request(port: int, raw: bytes) -> tuple[asyncio.StreamReader, asyncio.StreamWriter, bytes]:
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(raw)
    await writer.drain()
    head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
    return reader, writer, head


async def admin(env: Env, method: str, path: str, body: object = None, token: str = TOKEN) -> tuple[int, object]:
    data = b"" if body is None else json.dumps(body).encode()
    raw = (
        f"{method} {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\nContent-Length: {len(data)}\r\n\r\n"
    ).encode() + data
    reader, writer = await asyncio.open_connection("127.0.0.1", env.admin_port)
    writer.write(raw)
    await writer.drain()
    response = await asyncio.wait_for(reader.read(), 5)
    writer.close()
    head, _, payload = response.partition(b"\r\n\r\n")
    status = int(head.split(b" ")[1])
    return status, (json.loads(payload) if payload else None)


def local_session(env: Env, allow: set[str]) -> None:
    env.sessions.put("s1", ip_network("127.0.0.0/8"), allow)


async def test_allowlisted_connect_tunnels_and_counts_bytes(env: Env) -> None:
    local_session(env, {"registry.npmjs.org"})
    reader, writer, head = await request(env.proxy_port, b"CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: x\r\n\r\n")
    assert head.startswith(b"HTTP/1.1 200")
    writer.write(b"ping")
    await writer.drain()
    assert await asyncio.wait_for(reader.readexactly(4), 5) == b"ping"
    writer.close()
    await asyncio.sleep(0.1)
    log = env.sessions.log("s1")
    assert log is not None
    [entry] = log["connections"]
    assert entry["host"] == "registry.npmjs.org"
    assert entry["allowed"] is True
    assert entry["bytesOut"] == 4
    assert entry["bytesIn"] == 4


@pytest.mark.parametrize(
    ("line", "status", "reason", "host"),
    [
        (b"CONNECT evil.example:443", b"403", "not-allowlisted", "evil.example"),
        (b"CONNECT REGISTRY.npmjs.org.:443", b"200", "allowed", "registry.npmjs.org"),
        (b"CONNECT registry.npmjs.org:80", b"403", "port", "registry.npmjs.org"),
        (b"CONNECT 104.16.0.35:443", b"403", "ip-literal", "104.16.0.35"),
        (b"CONNECT [2606:4700::6810:84e5]:443", b"403", "ip-literal", "2606:4700::6810:84e5"),
        (b"CONNECT internal.example.com:443", b"403", "private-address", "internal.example.com"),
        (b"CONNECT mixed.example.com:443", b"403", "private-address", "mixed.example.com"),
        (b"GET http://registry.npmjs.org/", b"405", "method", "http://registry.npmjs.org/"),
        (b"CONNECT registry.npmjs.org", b"400", "malformed", "registry.npmjs.org"),
    ],
)
async def test_decisions_are_logged(env: Env, line: bytes, status: bytes, reason: str, host: str) -> None:
    local_session(env, {"registry.npmjs.org", "internal.example.com", "mixed.example.com"})
    if line.startswith(b"CONNECT evil"):
        env.sessions.put("s1", ip_network("127.0.0.0/8"), {"registry.npmjs.org"})
    _, writer, head = await request(env.proxy_port, line + b" HTTP/1.1\r\nHost: x\r\n\r\n")
    writer.close()
    assert head.split(b" ")[1] == status
    log = env.sessions.log("s1")
    assert log is not None
    [entry] = log["connections"]
    assert (entry["reason"], entry["host"], entry["allowed"]) == (reason, host, status == b"200")


async def test_unknown_source_denied(env: Env) -> None:
    env.sessions.put("s1", ip_network("10.9.0.0/16"), {"registry.npmjs.org"})
    _, writer, head = await request(env.proxy_port, b"CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n")
    writer.close()
    assert head.startswith(b"HTTP/1.1 403")
    log = env.sessions.log("s1")
    assert log is not None and log["connections"] == []


async def test_oversized_head_rejected(env: Env) -> None:
    local_session(env, {"registry.npmjs.org"})
    _, writer, head = await request(
        env.proxy_port, b"CONNECT registry.npmjs.org:443 HTTP/1.1\r\nX: " + b"a" * 9000 + b"\r\n\r\n"
    )
    writer.close()
    assert head.startswith(b"HTTP/1.1 400")


async def test_upstream_failure_is_502(env: Env) -> None:
    async def refuse(_addr: str, _port: int) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        raise ConnectionRefusedError

    sessions = Sessions()
    sessions.put("s", ip_network("127.0.0.0/8"), {"registry.npmjs.org"})

    async def resolve(_host: str) -> list[str]:
        return [PUBLIC]

    proxy = await serve_proxy(sessions, "127.0.0.1", 0, resolve=resolve, connect=refuse)
    try:
        _, writer, head = await request(
            proxy.sockets[0].getsockname()[1], b"CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n"
        )
        writer.close()
        assert head.startswith(b"HTTP/1.1 502")
        log = sessions.log("s")
        assert log is not None and log["connections"][0]["reason"] == "upstream"
    finally:
        proxy.close()


async def test_admin_requires_token(env: Env) -> None:
    body = {"subnet": "172.30.0.0/16", "allow": ["registry.npmjs.org"]}
    assert (await admin(env, "PUT", "/v1/sessions/a", body, token="wrong"))[0] == 401
    assert (await admin(env, "GET", "/v1/sessions/a", token=""))[0] == 401
    assert env.sessions.log("a") is None


async def test_admin_session_lifecycle(env: Env) -> None:
    body = {"subnet": "172.30.0.0/16", "allow": ["registry.npmjs.org"]}
    assert (await admin(env, "PUT", "/v1/sessions/a", body))[0] == 204
    assert (await admin(env, "GET", "/v1/sessions/a")) == (200, {"connections": [], "dropped": 0})
    assert (await admin(env, "DELETE", "/v1/sessions/a")) == (200, {"connections": [], "dropped": 0})
    assert (await admin(env, "GET", "/v1/sessions/a"))[0] == 404
    assert (await admin(env, "DELETE", "/v1/sessions/a"))[0] == 404


@pytest.mark.parametrize(
    "body",
    [
        {"subnet": "not-a-net", "allow": []},
        {"subnet": "172.30.0.0/16", "allow": ["Bad Host!"]},
        {"subnet": "172.30.0.0/16", "allow": "registry.npmjs.org"},
        {"subnet": "172.30.0.0/16"},
        ["x"],
    ],
)
async def test_admin_rejects_bad_bodies(env: Env, body: object) -> None:
    assert (await admin(env, "PUT", "/v1/sessions/a", body))[0] == 400


async def test_overlapping_subnet_replaces_the_stale_session(env: Env) -> None:
    """Docker never gives two live networks overlapping subnets, so an overlap means the older session's network is
    gone (an executor crash before it closed the session): the new session replaces it, instead of every install
    that lands on that subnet failing with 409 until the proxy restarts (I4)."""
    assert (await admin(env, "PUT", "/v1/sessions/a", {"subnet": "172.30.0.0/16", "allow": []}))[0] == 204
    assert (await admin(env, "PUT", "/v1/sessions/c", {"subnet": "172.31.0.0/16", "allow": []}))[0] == 204
    assert (await admin(env, "PUT", "/v1/sessions/b", {"subnet": "172.30.5.0/24", "allow": []}))[0] == 204
    assert (await admin(env, "GET", "/v1/sessions/a"))[0] == 404
    assert (await admin(env, "GET", "/v1/sessions/b"))[0] == 200
    assert (await admin(env, "GET", "/v1/sessions/c"))[0] == 200


async def test_delete_returns_log_and_closes_tunnels(env: Env) -> None:
    local_session(env, {"registry.npmjs.org"})
    reader, writer, head = await request(env.proxy_port, b"CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n")
    assert head.startswith(b"HTTP/1.1 200")
    closed = env.sessions.close("s1")
    assert closed is not None and closed["connections"][0]["allowed"] is True
    assert await asyncio.wait_for(reader.read(), 5) == b""  # the tunnel was torn down
    writer.close()


async def test_log_is_bounded(env: Env) -> None:
    env.sessions.put("s1", ip_network("127.0.0.0/8"), set(), max_entries=3)
    for _ in range(5):
        _, writer, _ = await request(env.proxy_port, b"CONNECT evil.example:443 HTTP/1.1\r\n\r\n")
        writer.close()
    log = env.sessions.log("s1")
    assert log is not None
    assert (len(log["connections"]), log["dropped"]) == (3, 2)
