"""Embeddings from a local Text Embeddings Inference server (IN-24, U-02)."""

from __future__ import annotations

from typing import Any, Protocol

import httpx

EMBEDDING_DIMENSIONS = 1024  # fixed per deployment (U-02): memory_chunks.embedding is vector(1024)
BATCH = 16


class MemoryUnavailable(Exception):
    """The embedding server could not be reached or failed (transient infrastructure, IN-29)."""


class Embedder(Protocol):
    model: str

    async def embed(self, texts: list[str], *, query: bool) -> list[list[float]]: ...


class UnconfiguredEmbedder:
    """Stands in when EMBEDDINGS_URL is unset: a run allowed memory.search fails as MEMORY_UNAVAILABLE, never silently
    proceeds without memory (IN-29)."""

    model = "unconfigured"

    async def embed(self, texts: list[str], *, query: bool) -> list[list[float]]:
        raise MemoryUnavailable("no embedding server configured (EMBEDDINGS_URL is unset)")


class TeiEmbedder:
    """POST {url}/embed. Queries get the model's retrieval prefix; documents are embedded as they are."""

    def __init__(self, url: str, model: str, query_prefix: str, *, client: httpx.AsyncClient | None = None) -> None:
        self.model = model
        self._prefix = query_prefix
        self._http = client or httpx.AsyncClient(base_url=url, timeout=httpx.Timeout(60.0, connect=5.0))

    async def aclose(self) -> None:
        await self._http.aclose()

    async def embed(self, texts: list[str], *, query: bool) -> list[list[float]]:
        inputs = [self._prefix + t for t in texts] if query else list(texts)
        vectors: list[list[float]] = []
        for start in range(0, len(inputs), BATCH):
            vectors.extend(await self._batch(inputs[start : start + BATCH]))
        return vectors

    async def _batch(self, inputs: list[str]) -> list[list[float]]:
        try:
            resp = await self._http.post("/embed", json={"inputs": inputs, "truncate": True, "normalize": True})
        except httpx.TransportError as exc:
            raise MemoryUnavailable(f"embedding server unreachable: {exc}") from exc
        if resp.status_code >= 300:
            raise MemoryUnavailable(f"embedding server answered {resp.status_code}: {resp.text[:200]}")
        data: Any = resp.json()
        if not isinstance(data, list) or len(data) != len(inputs):
            raise MemoryUnavailable("embedding server returned an unexpected payload")
        for vec in data:
            if len(vec) != EMBEDDING_DIMENSIONS:
                raise ValueError(
                    f"embedding dimension {len(vec)} from {self.model}; this deployment stores {EMBEDDING_DIMENSIONS}"
                )
        return [[float(x) for x in vec] for vec in data]
