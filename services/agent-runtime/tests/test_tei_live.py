"""Live TEI check (IN-24). Skipped unless EMBEDDINGS_URL points at a running text-embeddings-inference server."""

from __future__ import annotations

import os

import pytest
from aether_runtime.memory import EMBEDDING_DIMENSIONS, TeiEmbedder

URL = os.environ.get("EMBEDDINGS_URL")
pytestmark = pytest.mark.skipif(not URL, reason="EMBEDDINGS_URL not set: no live embedding server")


def cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b, strict=True))  # TEI returns normalised vectors


async def test_live_tei_returns_normalised_1024_dim_vectors_that_rank_related_text_higher() -> None:
    model = os.environ.get("EMBEDDING_MODEL", "BAAI/bge-large-en-v1.5")
    prefix = os.environ.get("EMBEDDING_QUERY_PREFIX", "Represent this sentence for searching relevant passages: ")
    emb = TeiEmbedder(str(URL), model, prefix)
    [query] = await emb.embed(["how should git branches be named?"], query=True)
    related, unrelated = await emb.embed(
        ["Branches are named feature/AE-<n>-<slug>.", "The invoice export produces a CSV file."], query=False
    )
    assert len(query) == EMBEDDING_DIMENSIONS
    assert cosine(query, related) > cosine(query, unrelated)
