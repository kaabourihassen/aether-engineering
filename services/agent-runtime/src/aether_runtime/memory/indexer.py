"""Consumes `memory-index` jobs: fetch the document, chunk, embed, post the chunks (IN-26, IN-29)."""

from __future__ import annotations

import logging
from typing import Any, Literal

from aether_contracts import MemoryChunksUpsert, MemoryIndexJob

from aether_runtime.clients.control_plane import ControlPlaneClient, ControlPlaneError
from aether_runtime.memory.chunker import chunk_markdown
from aether_runtime.memory.embedder import Embedder

log = logging.getLogger(__name__)

IndexOutcome = Literal["indexed", "stale", "missing"]


class MemoryIndexer:
    def __init__(self, client: ControlPlaneClient, embedder: Embedder) -> None:
        self._client = client
        self._embedder = embedder

    async def process(self, job_data: dict[str, Any]) -> IndexOutcome:
        """Embedding-server failures raise (MemoryUnavailable) so BullMQ retries the job; it is never marked done."""
        job = MemoryIndexJob.model_validate(job_data)
        document_id = str(job.document_id)
        try:
            doc = await self._client.get_memory_document(document_id)
        except ControlPlaneError as exc:
            if exc.status == 404:
                log.info("memory document %s no longer exists; dropping index job", document_id)
                return "missing"
            raise
        chunks = chunk_markdown(doc.body_md)
        if not chunks:
            log.info("memory document %s has no text to index", document_id)
            return "indexed"
        vectors = await self._embedder.embed([c.content for c in chunks], query=False)
        upsert = MemoryChunksUpsert.model_validate(
            {
                "documentId": document_id,
                "contentSha256": doc.content_sha256,
                "embeddingModel": self._embedder.model,
                "chunks": [
                    {"ordinal": c.ordinal, "content": c.content, "tokenCount": c.token_count, "embedding": v}
                    for c, v in zip(chunks, vectors, strict=True)
                ],
            }
        )
        try:
            await self._client.post_memory_chunks(upsert)
        except ControlPlaneError as exc:
            if exc.status == 409 and exc.reason == "EMBEDDING_MODEL_MISMATCH":
                # Configuration error (runtime and control plane disagree on EMBEDDING_MODEL), not a race: fail the
                # job visibly. The control plane's boot reconcile re-queues the document once the models agree.
                log.error("memory document %s: %s", document_id, exc)
                raise
            if exc.status == 409:  # content changed or document retired since this job was queued
                log.info("memory document %s changed while indexing (%s); dropping stale chunks", document_id, exc.code)
                return "stale"
            if exc.status == 404:
                return "missing"
            raise
        log.info("memory document %s indexed: %d chunks", document_id, len(chunks))
        return "indexed"
