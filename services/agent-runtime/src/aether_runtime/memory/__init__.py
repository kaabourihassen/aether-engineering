"""Memory (M2c): local embeddings, the index-job consumer and the run's scoped search client."""

from aether_runtime.memory.chunker import Chunk, chunk_markdown, estimate_tokens
from aether_runtime.memory.client import MemoryClient
from aether_runtime.memory.embedder import (
    EMBEDDING_DIMENSIONS,
    Embedder,
    MemoryUnavailable,
    TeiEmbedder,
    UnconfiguredEmbedder,
)
from aether_runtime.memory.indexer import IndexOutcome, MemoryIndexer

__all__ = [
    "EMBEDDING_DIMENSIONS",
    "Chunk",
    "Embedder",
    "IndexOutcome",
    "MemoryClient",
    "MemoryIndexer",
    "MemoryUnavailable",
    "TeiEmbedder",
    "UnconfiguredEmbedder",
    "chunk_markdown",
    "estimate_tokens",
]
