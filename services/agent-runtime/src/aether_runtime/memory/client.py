"""The run's memory search client (IN-27). The scope is the control plane's business: it comes from the token."""

from __future__ import annotations

from collections.abc import Callable

from aether_contracts import MemorySearchRequest, MemorySearchResponse

from aether_runtime.clients.control_plane import ControlPlaneClient
from aether_runtime.memory.embedder import Embedder

# MemorySearchRequest.query's maxLength (memory.schema.json). Agents build queries from plan summaries and task text,
# which can be longer: the start of the text is the search, never a fatal ValidationError (IN-127).
QUERY_MAX = 2000


class MemoryClient:
    def __init__(self, client: ControlPlaneClient, token: Callable[[], str], embedder: Embedder) -> None:
        self._client = client
        self._token = token
        self._embedder = embedder

    async def search(self, query: str, *, kinds: list[str] | None = None, k: int = 10) -> MemorySearchResponse:
        """Raises MemoryUnavailable when the embedding server is down: never an empty result."""
        query = query[:QUERY_MAX]
        [vector] = await self._embedder.embed([query], query=True)
        req = MemorySearchRequest.model_validate(
            {
                "query": query,
                "queryEmbedding": vector,
                "embeddingModel": self._embedder.model,
                "k": k,
                **({"kinds": kinds} if kinds else {}),
            }
        )
        return await self._client.memory_search(self._token(), req)
