"""Output capture: 2 MiB per stream in the tool result, the rest kept for the artifact up to a cap (doc 11 §7)."""

from __future__ import annotations

from aether_executor.artifacts import Capture

MIB = 1024 * 1024


def test_small_output_is_whole() -> None:
    c = Capture()
    c.feed(b"hello ")
    c.feed(b"world\n")
    assert c.text() == "hello world\n"
    assert not c.truncated
    assert c.artifact_bytes() == b"hello world\n"


def test_capture_truncates_result_not_artifact() -> None:
    c = Capture()
    for _ in range(3):
        c.feed(b"a" * MIB)
    assert c.truncated
    assert len(c.text()) == 2 * MIB
    assert len(c.artifact_bytes()) == 3 * MIB


def test_capture_bounds_memory_on_flood() -> None:
    c = Capture(result_cap=1024, artifact_cap=4 * MIB)
    for _ in range(100):
        c.feed(b"b" * MIB)
    data = c.artifact_bytes()
    assert data.startswith(b"b" * 4 * MIB)
    assert data.endswith(b"\n[aether: 100663296 bytes dropped]\n")
    assert len(data) < 4 * MIB + 64
    assert c.dropped == 96 * MIB
    assert len(c.text()) == 1024


def test_capture_splits_utf8_safely() -> None:
    euro = "€".encode()  # three bytes
    c = Capture(result_cap=4)
    c.feed(b"ab" + euro)
    assert c.text() == "ab"
    assert c.truncated
    c2 = Capture()
    c2.feed(euro[:1])
    c2.feed(euro[1:])
    assert c2.text() == "€"
