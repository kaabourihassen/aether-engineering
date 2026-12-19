from __future__ import annotations

from aether_runtime.agents.base import BaseAgent
from aether_runtime.agents.echo import EchoAgent

_AGENTS: dict[str, type[BaseAgent]] = {EchoAgent.key: EchoAgent}


def create_agent(key: str, version: str) -> BaseAgent:
    cls = _AGENTS.get(key)
    if cls is None or cls.version != version:
        raise LookupError(f"agent {key}@{version} is not available in this runtime")
    return cls()
