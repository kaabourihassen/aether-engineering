"""Redaction before persistence (doc 13 TH7): token shapes that must never reach an artifact or a log.

The input is sandbox output, so it is hostile: every pattern runs in linear time. A token pattern may only start
where a token does (the lookbehind), so a long run of token characters is scanned once, not from each of its
positions; key blocks are found by marker search, not a lazy span that rescans to the end for every BEGIN.
"""

from __future__ import annotations

import re

_T = rb"(?<![A-Za-z0-9_-])"  # a token starts after a non-token byte
PATTERNS = [
    _T + rb"AKIA[0-9A-Z]{16}",
    _T + rb"gh[pousr]_[A-Za-z0-9]{36,}",
    _T + rb"github_pat_[A-Za-z0-9_]{22,}",
    _T + rb"sk-ant-[A-Za-z0-9_-]{20,}",
    _T + rb"xox[abpr]-[A-Za-z0-9-]{10,}",
    _T + rb"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
]
_COMBINED = re.compile(b"|".join(b"(?:" + p + b")" for p in PATTERNS))
_KEY_BEGIN = re.compile(rb"-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----")
_KEY_END = re.compile(rb"-----END [A-Z ]{0,40}PRIVATE KEY-----")
MARK = b"[REDACTED]"


def _redact_keys(data: bytes) -> bytes:
    """Private key blocks, BEGIN to END; one with no END (truncated output) is redacted to the end of the data."""
    parts: list[bytes] = []
    pos = 0
    while (begin := _KEY_BEGIN.search(data, pos)) is not None:
        parts.append(data[pos : begin.start()])
        parts.append(MARK)
        end = _KEY_END.search(data, begin.end())
        if end is None:
            return b"".join(parts)
        pos = end.end()
    parts.append(data[pos:])
    return b"".join(parts)


def redact(data: bytes) -> bytes:
    return _COMBINED.sub(MARK, _redact_keys(data))
