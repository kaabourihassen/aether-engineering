"""Memory (M2c): chunker, TEI embedder, indexer and the run's scoped search client, against respx mocks."""

from __future__ import annotations

import itertools
import json
import math
from typing import Any

import httpx
import pytest
import respx
from aether_runtime.agents.registry import AgentRegistry
from aether_runtime.clients.control_plane import ControlPlaneClient, ControlPlaneError
from aether_runtime.memory import (
    EMBEDDING_DIMENSIONS,
    MemoryClient,
    MemoryIndexer,
    MemoryUnavailable,
    TeiEmbedder,
    chunk_markdown,
)
from aether_runtime.worker.run_executor import RunExecutor
from runtime_fakes import AGENTS_DIR, spec_dict

CP = "http://cp"
TEI = "http://tei"
MODEL = "BAAI/bge-large-en-v1.5"
PREFIX = "Represent this sentence for searching relevant passages: "
DOC_ID = "0193f2c1-7b2a-7cc0-8f00-0000000000d1"
SHA = "a" * 64
RUN_ID = "0193f2c1-7b2a-7cc0-8f00-000000000001"
TOKEN = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJydW46MSJ9.c2lnbmF0dXJlLXZhbHVl"


def unit(hot: int = 0, dim: int = EMBEDDING_DIMENSIONS) -> list[float]:
    return [1.0 if i == hot else 0.0 for i in range(dim)]


def tei_ok(request: httpx.Request) -> httpx.Response:
    inputs = json.loads(request.content)["inputs"]
    return httpx.Response(200, json=[unit(i) for i, _ in enumerate(inputs)])


def cp_client() -> ControlPlaneClient:
    return ControlPlaneClient(CP, "svc-token-" + "x" * 32, retries=1, backoff_base=0.01)


def embedder() -> TeiEmbedder:
    return TeiEmbedder(TEI, MODEL, PREFIX)


# ---- chunker (IN-25) ----

LONG = "\n\n".join(f"Paragraph {i} " + "word " * 60 for i in range(30))


def test_headings_start_chunks_and_stay_as_context() -> None:
    chunks = chunk_markdown(
        "# Guide\n\nIntro text.\n\n## Branches\n\nUse feature/AE-n-slug.\n\n## Commits\n\nConventional."
    )
    assert [c.content.splitlines()[0] for c in chunks] == ["Guide", "Guide / Branches", "Guide / Commits"]
    assert "Use feature/AE-n-slug." in chunks[1].content


def test_no_chunk_exceeds_the_token_budget_and_ordinals_are_dense() -> None:
    chunks = chunk_markdown("# Long\n\n" + LONG + "\n\n" + "x" * 5000)
    assert len(chunks) > 3
    assert all(c.token_count == math.ceil(len(c.content) / 4) <= 350 for c in chunks)
    assert [c.ordinal for c in chunks] == list(range(len(chunks)))


def test_consecutive_chunks_overlap() -> None:
    chunks = chunk_markdown(LONG)
    for prev, nxt in itertools.pairwise(chunks):
        tail = prev.content[-60:].strip().split()[-3:]
        assert " ".join(tail) in nxt.content


def test_an_empty_body_gives_no_chunks() -> None:
    assert chunk_markdown("") == []
    assert chunk_markdown("  \n\n ") == []


# ---- embedder (IN-24) ----


@respx.mock
async def test_queries_get_the_prefix_documents_do_not_and_inputs_are_batched_by_16() -> None:
    route = respx.post(f"{TEI}/embed").mock(side_effect=tei_ok)
    vectors = await embedder().embed([f"doc {i}" for i in range(40)], query=False)
    assert len(vectors) == 40
    bodies = [json.loads(c.request.content) for c in route.calls]
    assert [len(b["inputs"]) for b in bodies] == [16, 16, 8]
    assert bodies[0]["inputs"][0] == "doc 0"
    assert bodies[0]["truncate"] is True and bodies[0]["normalize"] is True
    await embedder().embed(["branch naming"], query=True)
    assert json.loads(route.calls[-1].request.content)["inputs"] == [PREFIX + "branch naming"]


@respx.mock
async def test_a_vector_of_another_dimension_is_refused() -> None:
    respx.post(f"{TEI}/embed").mock(return_value=httpx.Response(200, json=[unit(0, 768)]))
    with pytest.raises(ValueError, match="dimension"):
        await embedder().embed(["x"], query=False)


@respx.mock
@pytest.mark.parametrize("failure", [httpx.Response(503, text="loading"), httpx.ConnectError("refused")])
async def test_an_unreachable_or_failing_embedding_server_is_memory_unavailable(failure: Any) -> None:
    route = respx.post(f"{TEI}/embed")
    if isinstance(failure, Exception):
        route.mock(side_effect=failure)
    else:
        route.mock(return_value=failure)
    with pytest.raises(MemoryUnavailable):
        await embedder().embed(["x"], query=False)


# ---- indexer (IN-26, IN-29) ----


def index_job() -> dict[str, Any]:
    return {"schemaVersion": "1", "documentId": DOC_ID, "contentSha256": SHA}


def mock_document(body_md: str = "# Rules\n\nBranches use kebab case.\n\n## More\n\nSecond part.") -> respx.Route:
    return respx.get(f"{CP}/internal/v1/memory/documents/{DOC_ID}").mock(
        return_value=httpx.Response(
            200, json={"id": DOC_ID, "kind": "convention", "title": "Rules", "bodyMd": body_md, "contentSha256": SHA}
        )
    )


@respx.mock
async def test_the_indexer_posts_chunks_built_from_the_current_content_and_model() -> None:
    mock_document()
    respx.post(f"{TEI}/embed").mock(side_effect=tei_ok)
    post = respx.post(f"{CP}/internal/v1/memory/chunks").mock(return_value=httpx.Response(200, json={"chunks": 2}))
    assert await MemoryIndexer(cp_client(), embedder()).process(index_job()) == "indexed"
    body = json.loads(post.calls[0].request.content)
    assert (body["documentId"], body["contentSha256"], body["embeddingModel"]) == (DOC_ID, SHA, MODEL)
    assert [c["ordinal"] for c in body["chunks"]] == [0, 1]
    assert all(len(c["embedding"]) == EMBEDDING_DIMENSIONS for c in body["chunks"])
    assert post.calls[0].request.headers["Authorization"].startswith("Bearer svc-token-")


@respx.mock
async def test_a_409_from_the_chunks_route_means_stale_and_the_job_ends_quietly() -> None:
    mock_document()
    respx.post(f"{TEI}/embed").mock(side_effect=tei_ok)
    respx.post(f"{CP}/internal/v1/memory/chunks").mock(
        return_value=httpx.Response(409, json={"code": "VERSION_CONFLICT", "reason": "MEMORY_INDEX_STALE"})
    )
    assert await MemoryIndexer(cp_client(), embedder()).process(index_job()) == "stale"


@respx.mock
async def test_a_model_mismatch_is_a_configuration_error_and_fails_the_job_loudly() -> None:
    """Final review #2/#4: never dropped as 'stale' — the boot reconcile re-queues it once the models agree."""
    mock_document()
    respx.post(f"{TEI}/embed").mock(side_effect=tei_ok)
    respx.post(f"{CP}/internal/v1/memory/chunks").mock(
        return_value=httpx.Response(409, json={"code": "VERSION_CONFLICT", "reason": "EMBEDDING_MODEL_MISMATCH"})
    )
    with pytest.raises(ControlPlaneError) as err:
        await MemoryIndexer(cp_client(), embedder()).process(index_job())
    assert err.value.reason == "EMBEDDING_MODEL_MISMATCH"


@respx.mock
async def test_a_deleted_document_is_missing() -> None:
    respx.get(f"{CP}/internal/v1/memory/documents/{DOC_ID}").mock(
        return_value=httpx.Response(404, json={"code": "NOT_FOUND"})
    )
    assert await MemoryIndexer(cp_client(), embedder()).process(index_job()) == "missing"


@respx.mock
async def test_embedding_server_down_raises_so_the_queue_retries_the_job() -> None:
    """Review Focus 5: never marked done while the embedding server is down."""
    mock_document()
    respx.post(f"{TEI}/embed").mock(return_value=httpx.Response(503))
    post = respx.post(f"{CP}/internal/v1/memory/chunks")
    with pytest.raises(MemoryUnavailable):
        await MemoryIndexer(cp_client(), embedder()).process(index_job())
    assert post.call_count == 0


# ---- run search client (IN-27) ----

SEARCH_RESPONSE = {
    "hits": [
        {
            "chunkId": "0193f2c1-7b2a-7cc0-8f00-0000000000c1",
            "documentId": DOC_ID,
            "scope": "project",
            "kind": "convention",
            "title": "Rules",
            "content": "Branches use kebab case.",
            "score": 0.03,
        }
    ],
    "pinned": [],
}


@respx.mock
async def test_search_embeds_the_query_with_the_prefix_and_posts_with_the_run_token() -> None:
    tei = respx.post(f"{TEI}/embed").mock(side_effect=tei_ok)
    search = respx.post(f"{CP}/internal/v1/memory/search").mock(return_value=httpx.Response(200, json=SEARCH_RESPONSE))
    res = await MemoryClient(cp_client(), lambda: TOKEN, embedder()).search("branch naming", k=5)
    assert res.hits[0].title == "Rules"
    assert json.loads(tei.calls[0].request.content)["inputs"] == [PREFIX + "branch naming"]
    body = json.loads(search.calls[0].request.content)
    assert set(body) == {"query", "queryEmbedding", "embeddingModel", "k"}
    assert (body["query"], body["embeddingModel"], body["k"]) == ("branch naming", MODEL, 5)
    assert search.calls[0].request.headers["Authorization"] == f"Bearer {TOKEN}"


@respx.mock
async def test_a_query_longer_than_the_contract_limit_is_cut_not_fatal() -> None:
    """A Tech Lead query built from a long plan summary (5 architecture runs failed with ValidationError) is cut to
    the contract's 2000 characters for the search; the embedding server truncates its own input."""
    tei = respx.post(f"{TEI}/embed").mock(side_effect=tei_ok)
    search = respx.post(f"{CP}/internal/v1/memory/search").mock(return_value=httpx.Response(200, json=SEARCH_RESPONSE))
    long_query = "Plan for LedgerWatch " + "x" * 5000
    await MemoryClient(cp_client(), lambda: TOKEN, embedder()).search(long_query)
    body = json.loads(search.calls[0].request.content)
    assert body["query"] == long_query[:2000]
    assert json.loads(tei.calls[0].request.content)["inputs"] == [PREFIX + long_query[:2000]]


# ---- executor: a search during a TEI outage (IN-29) ----


class SearchingAgent:
    async def run(self, ctx: Any) -> dict[str, Any]:
        assert ctx.memory is not None
        await ctx.memory.search("branch naming")
        return {}


@respx.mock
async def test_a_run_whose_search_hits_an_embedding_outage_is_failed_as_transient_infra() -> None:
    """Review Focus 5: an outage is never an empty result the agent would read as 'no memory'."""
    run = {**spec_dict("backend-developer"), "allowedTools": ["memory.search"]}
    respx.post(f"{CP}/internal/v1/runs/{RUN_ID}/claim").mock(
        return_value=httpx.Response(
            200,
            json={
                "run": run,
                "capabilityToken": TOKEN,
                "lease": {"expiresAt": "2099-01-01T00:00:00Z", "heartbeatIntervalSec": 1},
            },
        )
    )
    respx.post(f"{CP}/internal/v1/runs/{RUN_ID}/heartbeat").mock(
        return_value=httpx.Response(
            200,
            json={"directive": "continue", "lease": {"expiresAt": "2099-01-01T00:00:00Z", "heartbeatIntervalSec": 1}},
        )
    )
    respx.post(f"{CP}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    complete = respx.post(f"{CP}/internal/v1/runs/{RUN_ID}/complete").mock(return_value=httpx.Response(200, json={}))
    fail = respx.post(f"{CP}/internal/v1/runs/{RUN_ID}/fail").mock(return_value=httpx.Response(200, json={}))
    search = respx.post(f"{CP}/internal/v1/memory/search")
    respx.post(f"{TEI}/embed").mock(side_effect=httpx.ConnectError("refused"))

    registry = AgentRegistry.load(AGENTS_DIR, model=None)
    registry.create = lambda spec: SearchingAgent()  # type: ignore[method-assign,assignment,return-value]
    executor = RunExecutor(cp_client(), "test-worker", event_flush_seconds=0.1, registry=registry, embedder=embedder())
    job = {"schemaVersion": "1", "runId": RUN_ID, "idempotencyKey": f"{RUN_ID}:attempt:1"}

    assert await executor.process(job) == "requeued"
    assert complete.call_count == 0 and search.call_count == 0
    error = json.loads(fail.calls[0].request.content)["error"]
    assert (error["class"], error["code"]) == ("TRANSIENT_INFRA", "MEMORY_UNAVAILABLE")


@respx.mock
async def test_a_run_allowed_memory_on_a_runtime_without_embeddings_fails_as_memory_unavailable() -> None:
    """Final review #6: a missing EMBEDDINGS_URL is never a silent 'no memory'."""
    run = {**spec_dict("backend-developer"), "allowedTools": ["memory.search"]}
    respx.post(f"{CP}/internal/v1/runs/{RUN_ID}/claim").mock(
        return_value=httpx.Response(
            200,
            json={
                "run": run,
                "capabilityToken": TOKEN,
                "lease": {"expiresAt": "2099-01-01T00:00:00Z", "heartbeatIntervalSec": 1},
            },
        )
    )
    respx.post(f"{CP}/internal/v1/runs/{RUN_ID}/heartbeat").mock(
        return_value=httpx.Response(
            200,
            json={"directive": "continue", "lease": {"expiresAt": "2099-01-01T00:00:00Z", "heartbeatIntervalSec": 1}},
        )
    )
    respx.post(f"{CP}/internal/v1/runs/{RUN_ID}/events").mock(return_value=httpx.Response(202, json={}))
    fail = respx.post(f"{CP}/internal/v1/runs/{RUN_ID}/fail").mock(return_value=httpx.Response(200, json={}))
    registry = AgentRegistry.load(AGENTS_DIR, model=None)
    registry.create = lambda spec: SearchingAgent()  # type: ignore[method-assign,assignment,return-value]
    executor = RunExecutor(cp_client(), "test-worker", event_flush_seconds=0.1, registry=registry)
    job = {"schemaVersion": "1", "runId": RUN_ID, "idempotencyKey": f"{RUN_ID}:attempt:1"}

    assert await executor.process(job) == "requeued"
    error = json.loads(fail.calls[0].request.content)["error"]
    assert (error["class"], error["code"]) == ("TRANSIENT_INFRA", "MEMORY_UNAVAILABLE")


def test_a_run_without_memory_search_in_its_tools_gets_no_memory_client() -> None:
    from aether_contracts import RunSpec
    from aether_runtime.agents.base import RunContext

    spec = RunSpec.model_validate(spec_dict("echo"))

    class NoDirectives:
        def current(self) -> str:
            return "continue"

    async def emit(_: dict[str, Any]) -> None: ...

    assert RunContext(spec, emit, NoDirectives()).memory is None  # type: ignore[arg-type]
