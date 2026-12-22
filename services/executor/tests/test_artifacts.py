"""Content-addressed artifact store with redaction (doc 11 §2, §7; doc 13 TH7)."""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime

from aether_executor.artifacts import ArtifactStore
from aether_executor.redact import redact
from aether_executor.storage import Storage

AWS = b"AKIA" + b"ABCDEFGHIJKLMNOP"
GH = b"ghp_" + b"a" * 36
PAT = b"github_pat_" + b"B" * 30
ANT = b"sk-ant-" + b"x" * 30
SLACK = b"xoxb-" + b"1234567890-abc"
JWT = b"eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJydW4tMTIzNDUifQ.c2lnbmF0dXJlLXZhbHVl"
PEM = b"-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2E\nmore\n-----END OPENSSH PRIVATE KEY-----"


def test_redacts_known_token_shapes() -> None:
    data = b"\n".join([b"key=" + AWS, b"token " + GH, PAT, ANT, SLACK, b"Bearer " + JWT, PEM, b"plain line"])
    out = redact(data)
    for secret in (AWS, GH, PAT, ANT, SLACK, JWT, b"AAAAB3NzaC1yc2E"):
        assert secret not in out
    assert out.count(b"[REDACTED]") == 7
    assert b"plain line" in out
    assert out.startswith(b"key=[REDACTED]\n")


def test_redact_leaves_ordinary_output_alone() -> None:
    text = b"ok 1 - greets\n# pass 1\nnpm warn deprecated glob@7.2.3\n"
    assert redact(text) == text


def test_put_is_content_addressed_and_idempotent(storage: Storage) -> None:
    store = ArtifactStore(storage)
    now = datetime(2026, 12, 22, tzinfo=UTC)
    sha = store.put(b"hello\n", now=now)
    assert sha == hashlib.sha256(b"hello\n").hexdigest()
    path = storage.root / "artifacts" / "2026" / "12" / sha
    assert path.read_bytes() == b"hello\n"
    assert store.put(b"hello\n", now=now) == sha
    assert store.path(sha) == path
    assert store.path("0" * 64) is None
    assert store.path("../../etc/passwd") is None
    assert not list(path.parent.glob("*.tmp*"))


def test_put_stores_redacted_bytes(storage: Storage) -> None:
    store = ArtifactStore(storage)
    sha = store.put(b"export TOKEN=" + GH + b"\n")
    stored = store.path(sha)
    assert stored is not None
    assert GH not in stored.read_bytes()
    assert sha == hashlib.sha256(stored.read_bytes()).hexdigest()
