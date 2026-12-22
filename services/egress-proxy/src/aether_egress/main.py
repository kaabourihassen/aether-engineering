"""Entry point: the proxy on :3128 and the admin API on :3129 (doc 11 §1, §6)."""

from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path

from .admin import serve_admin
from .proxy import Sessions, serve_proxy


def admin_token() -> str:
    path = os.environ.get("EGRESS_ADMIN_TOKEN_FILE")
    token = Path(path).read_text(encoding="utf-8").strip() if path else os.environ.get("EGRESS_ADMIN_TOKEN", "")
    if not token:
        raise RuntimeError("EGRESS_ADMIN_TOKEN_FILE is required")
    return token


async def serve() -> None:
    sessions = Sessions()
    host = os.environ.get("EGRESS_BIND", "0.0.0.0")  # noqa: S104 (joins only internal sandbox networks and core)
    proxy = await serve_proxy(sessions, host, int(os.environ.get("EGRESS_PROXY_PORT", "3128")))
    admin = await serve_admin(sessions, host, int(os.environ.get("EGRESS_ADMIN_PORT", "3129")), admin_token())
    logging.getLogger("aether_egress").info("egress proxy listening on :3128 (proxy) and :3129 (admin)")
    async with proxy, admin:
        await asyncio.gather(proxy.serve_forever(), admin.serve_forever())


def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    asyncio.run(serve())


if __name__ == "__main__":
    run()
