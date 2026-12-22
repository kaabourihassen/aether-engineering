"""The CONNECT proxy (doc 11 §6, doc 13 TH2).

Sandboxes reach it only from their workspace's internal network. The executor registers a session per install:
the network's subnet and the hosts it may reach. A request is let through only when all of these hold:
- it is a CONNECT to port 443;
- it names a host (not an IP literal) in its source subnet's allowlist;
- every address that host resolves to is public.
Every request, allowed or not, is logged in its session; the executor collects the log as an artifact.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import socket
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from ipaddress import IPv4Network, IPv6Network, ip_address
from typing import Any

log = logging.getLogger("aether_egress")

Network = IPv4Network | IPv6Network
Resolve = Callable[[str], Awaitable[list[str]]]
Connect = Callable[[str, int], Awaitable[tuple[asyncio.StreamReader, asyncio.StreamWriter]]]

HEAD_LIMIT = 8192
HEAD_TIMEOUT_S = 10.0
CONNECT_TIMEOUT_S = 10.0
MAX_ENTRIES = 10_000
CHUNK = 65536


@dataclass
class Session:
    sid: str
    subnet: Network
    allow: frozenset[str]
    max_entries: int = MAX_ENTRIES
    entries: list[dict[str, Any]] = field(default_factory=list)
    dropped: int = 0
    tunnels: set[asyncio.Task[None]] = field(default_factory=set)

    def record(self, host: str, port: int, allowed: bool, reason: str) -> dict[str, Any]:
        entry: dict[str, Any] = {
            "host": host,
            "port": port,
            "allowed": allowed,
            "reason": reason,
            "bytesOut": 0,
            "bytesIn": 0,
            "at": datetime.now(UTC).isoformat(),
        }
        if len(self.entries) < self.max_entries:
            self.entries.append(entry)
        else:
            self.dropped += 1
        log.info("egress session=%s host=%s port=%s allowed=%s reason=%s", self.sid, host, port, allowed, reason)
        return entry

    def snapshot(self) -> dict[str, Any]:
        return {"connections": [dict(e) for e in self.entries], "dropped": self.dropped}


class Sessions:
    def __init__(self) -> None:
        self._sessions: dict[str, Session] = {}

    def put(self, sid: str, subnet: Network, allow: set[str], *, max_entries: int = MAX_ENTRIES) -> None:
        """Registers (or replaces) a session. Docker never gives two live networks overlapping subnets, so another
        session whose subnet overlaps belongs to a network that is gone (its install crashed before closing it): it is
        closed, its tunnels with it."""
        for other in list(self._sessions.values()):
            if other.sid != sid and other.subnet.version == subnet.version and other.subnet.overlaps(subnet):
                log.warning("session %s replaces stale session %s on an overlapping subnet", sid, other.sid)
                self.close(other.sid)
        self._sessions[sid] = Session(sid, subnet, frozenset(allow), max_entries)

    def match(self, ip: str) -> Session | None:
        try:
            addr = ip_address(ip)
        except ValueError:
            return None
        return next((s for s in self._sessions.values() if addr in s.subnet), None)

    def log(self, sid: str) -> dict[str, Any] | None:
        session = self._sessions.get(sid)
        return session.snapshot() if session else None

    def close(self, sid: str) -> dict[str, Any] | None:
        """Removes the session, tears its open tunnels down and returns its log."""
        session = self._sessions.pop(sid, None)
        if session is None:
            return None
        for task in list(session.tunnels):
            task.cancel()
        return session.snapshot()

    async def close_all(self) -> None:
        tasks = [t for s in self._sessions.values() for t in s.tunnels]
        for sid in list(self._sessions):
            self.close(sid)
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def default_resolve(host: str) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    return sorted({str(info[4][0]) for info in infos})


async def default_connect(addr: str, port: int) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    return await asyncio.open_connection(addr, port)


def _normal_host(host: str) -> str:
    return host.strip().lower().rstrip(".")


def _is_ip(host: str) -> bool:
    try:
        ip_address(host)
    except ValueError:
        return False
    return True


async def _reply(writer: asyncio.StreamWriter, status: str) -> None:
    writer.write(f"HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
    with contextlib.suppress(ConnectionError):
        await writer.drain()


async def _pipe(src: asyncio.StreamReader, dst: asyncio.StreamWriter, entry: dict[str, Any], key: str) -> None:
    try:
        while data := await src.read(CHUNK):
            entry[key] += len(data)
            dst.write(data)
            await dst.drain()
        if dst.can_write_eof():
            dst.write_eof()
    except (ConnectionError, OSError):
        pass


async def _tunnel(
    client: tuple[asyncio.StreamReader, asyncio.StreamWriter],
    upstream: tuple[asyncio.StreamReader, asyncio.StreamWriter],
    entry: dict[str, Any],
) -> None:
    try:
        await asyncio.gather(
            _pipe(client[0], upstream[1], entry, "bytesOut"), _pipe(upstream[0], client[1], entry, "bytesIn")
        )
    finally:
        for w in (upstream[1], client[1]):
            w.close()


def _parse_target(target: str) -> tuple[str, int] | None:
    host, sep, port = target.rpartition(":")
    if not sep or not port.isdigit():
        return None
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    return host, int(port)


async def handle(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    sessions: Sessions,
    resolve: Resolve,
    connect: Connect,
    ports: frozenset[int],
) -> None:
    peer = writer.get_extra_info("peername")
    try:
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), HEAD_TIMEOUT_S)
        except (asyncio.LimitOverrunError, asyncio.IncompleteReadError, TimeoutError, ValueError):
            await _reply(writer, "400 Bad Request")
            return
        session = sessions.match(peer[0] if peer else "")
        if session is None:
            await _reply(writer, "403 Forbidden")
            return
        parts = head.split(b"\r\n", 1)[0].decode("latin-1").split(" ")
        if len(parts) != 3:
            await _reply(writer, "400 Bad Request")
            return
        method, target = parts[0], parts[1]
        if method != "CONNECT":
            session.record(target, 0, False, "method")
            await _reply(writer, "405 Method Not Allowed")
            return
        parsed = _parse_target(target)
        if parsed is None:
            session.record(_normal_host(target), 0, False, "malformed")
            await _reply(writer, "400 Bad Request")
            return
        host, port = _normal_host(parsed[0]), parsed[1]
        reason = ""
        if port not in ports:
            reason = "port"
        elif _is_ip(host):
            reason = "ip-literal"
        elif host not in session.allow:
            reason = "not-allowlisted"
        addresses: list[str] = []
        if not reason:
            try:
                addresses = await resolve(host)
            except OSError:
                addresses = []
            if not addresses:
                reason = "upstream"
            elif any(not ip_address(a).is_global for a in addresses):
                reason = "private-address"
        if reason:
            session.record(host, port, False, reason)
            await _reply(writer, "502 Bad Gateway" if reason == "upstream" else "403 Forbidden")
            return
        try:
            upstream = await asyncio.wait_for(connect(addresses[0], port), CONNECT_TIMEOUT_S)
        except (OSError, TimeoutError):
            session.record(host, port, False, "upstream")
            await _reply(writer, "502 Bad Gateway")
            return
        entry = session.record(host, port, True, "allowed")
        writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        await writer.drain()
        task = asyncio.current_task()
        tunnel = asyncio.create_task(_tunnel((reader, writer), upstream, entry))
        session.tunnels.add(tunnel)
        tunnel.add_done_callback(session.tunnels.discard)
        try:
            await tunnel
        except asyncio.CancelledError:
            if task is not None and task.cancelling():
                raise
        return
    finally:
        writer.close()


async def serve_proxy(
    sessions: Sessions,
    host: str,
    port: int,
    *,
    resolve: Resolve = default_resolve,
    connect: Connect = default_connect,
    ports: frozenset[int] = frozenset({443}),
) -> asyncio.Server:
    async def on_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await handle(reader, writer, sessions, resolve, connect, ports)

    return await asyncio.start_server(on_client, host, port, limit=HEAD_LIMIT)
