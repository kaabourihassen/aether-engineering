"""Content-addressed artifact store with redaction (doc 11 §2, §7; doc 13 TH7)."""

from __future__ import annotations

import hashlib
import time
from datetime import UTC, datetime

import pytest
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


ADVERSARIAL = [
    b"-----BEGIN A PRIVATE KEY-----",  # BEGIN markers with no END
    b"eyJ",  # a JWT prefix repeated: one long token-character run
    b"-----BEGIN " + b"A " * 20,  # a BEGIN line that never reaches "PRIVATE KEY"
    b"eyJaaaaaaaaaaaa.",  # JWT heads with no third segment
]


@pytest.mark.parametrize("unit", ADVERSARIAL)
def test_redact_is_linear_on_adversarial_output(unit: bytes) -> None:
    """Sandbox output is hostile: 2 MiB of it must redact in well under a second (C1: the regex held the GIL for
    minutes and froze the executor's event loop)."""
    data = unit * (2 * 1024 * 1024 // len(unit))
    started = time.perf_counter()
    redact(data)
    assert time.perf_counter() - started < 2.0


def test_unterminated_private_key_is_redacted_to_the_end() -> None:
    out = redact(b"before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEsecretmaterial\n")
    assert out == b"before\n[REDACTED]"


# M7b (IN-121, U-16): retention deletes an expired artifact's bytes; a sha stored again recently is kept.
DAY = 86_400


def _age(path, seconds: float) -> None:  # type: ignore[no-untyped-def]
    old = time.time() - seconds
    import os

    os.utime(path, (old, old))


def test_delete_removes_an_old_file_and_is_idempotent(storage: Storage) -> None:
    store = ArtifactStore(storage)
    sha = store.put(b"old bytes")
    _age(store.path(sha), 2 * DAY)
    assert store.delete(sha, min_age_s=DAY) == "deleted"
    assert store.path(sha) is None
    assert store.delete(sha, min_age_s=DAY) == "absent"
    assert store.delete("not-a-sha", min_age_s=DAY) == "absent"


def test_delete_refuses_a_recently_touched_file(storage: Storage) -> None:
    store = ArtifactStore(storage)
    sha = store.put(b"young bytes")
    assert store.delete(sha, min_age_s=DAY) == "recent"
    assert store.path(sha) is not None


def test_put_of_existing_bytes_refreshes_the_mtime(storage: Storage) -> None:
    store = ArtifactStore(storage)
    sha = store.put(b"shared bytes")
    path = store.path(sha)
    assert path is not None
    _age(path, 2 * DAY)
    assert store.put(b"shared bytes") == sha
    assert time.time() - path.stat().st_mtime < 60
    assert store.delete(sha, min_age_s=DAY) == "recent"


def test_put_writes_the_bytes_when_a_delete_wins_the_race(storage: Storage, monkeypatch: pytest.MonkeyPatch) -> None:
    """M7b final review: a delete between finding the file and refreshing its mtime must not leave an empty file."""
    store = ArtifactStore(storage)
    sha = store.put(b"raced bytes")
    found = store.path(sha)
    assert found is not None
    real_path = store.path
    calls = {"n": 0}

    def path_then_delete(s: str):  # type: ignore[no-untyped-def]
        p = real_path(s)
        if calls["n"] == 0 and p is not None:
            p.unlink()  # the retention delete lands right after the lookup
        calls["n"] += 1
        return p

    monkeypatch.setattr(store, "path", path_then_delete)
    assert store.put(b"raced bytes") == sha
    monkeypatch.undo()
    stored = store.path(sha)
    assert stored is not None
    assert stored.read_bytes() == b"raced bytes"
