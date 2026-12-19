"""Markdown chunking for memory (IN-25): headings, then paragraphs, ≤ max_tokens estimated tokens, with overlap."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass

HEADING = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
FENCE = re.compile(r"^\s*(```|~~~)")
MAX_HEADER_CHARS = 200


@dataclass(frozen=True)
class Chunk:
    ordinal: int
    content: str
    token_count: int


def estimate_tokens(text: str) -> int:
    return math.ceil(len(text) / 4)


def chunk_markdown(text: str, *, max_tokens: int = 350, overlap: int = 40) -> list[Chunk]:
    """Each chunk starts with its heading path ("Guide / Branches"); consecutive chunks of one section overlap."""
    max_chars = max_tokens * 4
    overlap_chars = overlap * 4
    contents: list[str] = []
    for path, body in _sections(text):
        header = (path[:MAX_HEADER_CHARS] + "\n") if path else ""
        budget = max(max_chars - len(header) - overlap_chars - 2, 100)
        pieces = [p for para in _paragraphs(body) for p in _split(para, budget)]
        current: list[str] = []
        has_new = False
        for piece in pieces:
            if has_new and len(header) + len("\n\n".join([*current, piece])) > max_chars:
                contents.append(header + "\n\n".join(current))
                tail = _tail("\n\n".join(current), overlap_chars)
                current, has_new = ([tail] if tail else []), False
            current.append(piece)
            has_new = True
        if has_new:
            contents.append(header + "\n\n".join(current))
    return [Chunk(i, c, max(estimate_tokens(c), 1)) for i, c in enumerate(contents)]


def _sections(text: str) -> list[tuple[str, str]]:
    stack: list[tuple[int, str]] = []
    sections: list[tuple[str, str]] = []
    lines: list[str] = []
    in_fence = False

    def flush() -> None:
        body = "\n".join(lines).strip()
        if body:
            sections.append((" / ".join(t for _, t in stack), body))
        lines.clear()

    for line in text.replace("\r\n", "\n").split("\n"):
        if FENCE.match(line):
            in_fence = not in_fence
        m = None if in_fence else HEADING.match(line)
        if m:
            flush()
            level = len(m.group(1))
            while stack and stack[-1][0] >= level:
                stack.pop()
            stack.append((level, m.group(2)))
        else:
            lines.append(line)
    flush()
    return sections


def _paragraphs(body: str) -> list[str]:
    return [p.strip() for p in re.split(r"\n\s*\n", body) if p.strip()]


def _split(paragraph: str, budget: int) -> list[str]:
    """A paragraph longer than the budget is split on lines, then on whitespace, then hard."""
    if len(paragraph) <= budget:
        return [paragraph]
    out: list[str] = []
    current = ""
    for word in re.split(r"(?<=\n)|(?<= )", paragraph):
        while len(word) > budget:
            if current:
                out.append(current.strip())
                current = ""
            out.append(word[:budget])
            word = word[budget:]
        if len(current) + len(word) > budget:
            out.append(current.strip())
            current = ""
        current += word
    if current.strip():
        out.append(current.strip())
    return [p for p in out if p]


def _tail(text: str, chars: int) -> str:
    if chars <= 0:
        return ""
    if len(text) <= chars:
        return text
    tail = text[-chars:]
    cut = tail.find(" ")
    return tail[cut + 1 :] if 0 <= cut < len(tail) - 1 else tail
