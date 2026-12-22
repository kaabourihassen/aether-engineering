"""Redaction before persistence (doc 13 TH7): token shapes that must never reach an artifact or a log."""

from __future__ import annotations

import re

PATTERNS = [
    rb"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
    rb"AKIA[0-9A-Z]{16}",
    rb"gh[pousr]_[A-Za-z0-9]{36,}",
    rb"github_pat_[A-Za-z0-9_]{22,}",
    rb"sk-ant-[A-Za-z0-9_-]{20,}",
    rb"xox[abpr]-[A-Za-z0-9-]{10,}",
    rb"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
]
_COMBINED = re.compile(b"|".join(b"(?:" + p + b")" for p in PATTERNS))
MARK = b"[REDACTED]"


def redact(data: bytes) -> bytes:
    return _COMBINED.sub(MARK, data)
