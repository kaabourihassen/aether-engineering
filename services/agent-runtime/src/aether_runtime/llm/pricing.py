"""The runtime's own cost estimate, for limit checks only (IN-19). The control plane recomputes authoritative cost."""

from __future__ import annotations

from typing import Any

from aether_runtime.llm.client import ModelResponse

CACHE_WRITE_MULTIPLIER = 1.25


def estimate_cost(resp: ModelResponse, price: dict[str, Any]) -> float:
    inp = float(price["inputPerMtok"])
    return (
        resp.input_tokens * inp
        + resp.output_tokens * float(price["outputPerMtok"])
        + resp.cache_read_tokens * float(price["cachedInputPerMtok"])
        + resp.cache_write_tokens * inp * CACHE_WRITE_MULTIPLIER
    ) / 1_000_000
