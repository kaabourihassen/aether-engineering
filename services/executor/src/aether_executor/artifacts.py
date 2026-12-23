"""The content-addressed artifact store (doc 11 §2: artifacts/{yyyy}/{mm}/{sha256}) and bounded output capture.

Everything stored is redacted first (doc 13 TH7). The sha256 names the stored (redacted) bytes.
"""

from __future__ import annotations

import codecs
import hashlib
import os
import re
import tempfile
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from .redact import redact
from .storage import Storage

SHA256 = re.compile(r"^[0-9a-f]{64}$")
RESULT_CAP = 2 * 1024 * 1024
ARTIFACT_CAP = 64 * 1024 * 1024


class ArtifactStore:
    def __init__(self, storage: Storage) -> None:
        self.root = storage.artifacts

    def path(self, sha: str) -> Path | None:
        if not SHA256.match(sha):
            return None
        found = sorted(self.root.glob(f"[0-9][0-9][0-9][0-9]/[0-9][0-9]/{sha}"))
        return found[0] if found else None

    def put(self, data: bytes, *, now: datetime | None = None) -> str:
        clean = redact(data)
        sha = hashlib.sha256(clean).hexdigest()
        existing = self.path(sha)
        if existing is not None:
            # Stored again: refresh the mtime, so retention (delete's min_age_s) keeps bytes a new row now refers to.
            # utime never creates the file: if a delete won the race, the bytes are written again below.
            try:
                os.utime(existing)
                return sha
            except FileNotFoundError:
                pass
        when = now or datetime.now(UTC)
        folder = self.root / f"{when.year:04d}" / f"{when.month:02d}"
        folder.mkdir(parents=True, exist_ok=True)
        tmp = folder / f".{sha}.tmp-{uuid.uuid4().hex}"
        try:
            tmp.write_bytes(clean)
            try:
                os.replace(tmp, folder / sha)
            except OSError:
                # A concurrent put of the same bytes won the rename (Windows refuses to replace a file in use):
                # content addressing makes theirs identical to ours.
                if not (folder / sha).is_file():
                    raise
        finally:
            tmp.unlink(missing_ok=True)
        return sha

    def delete(self, sha: str, *, min_age_s: float) -> Literal["deleted", "absent", "recent"]:
        """M7b (U-16): removes expired bytes, unless they were stored (again) within min_age_s."""
        path = self.path(sha)
        if path is None:
            return "absent"
        if time.time() - path.stat().st_mtime < min_age_s:
            return "recent"
        path.unlink(missing_ok=True)
        return "deleted"


class Capture:
    """One output stream: the head (up to result_cap) for the tool result; up to artifact_cap bytes for the artifact,
    spooled to disk past 1 MiB so a flood costs disk, not memory. Bytes beyond artifact_cap are counted, not kept."""

    def __init__(
        self, result_cap: int = RESULT_CAP, artifact_cap: int = ARTIFACT_CAP, spool_dir: Path | None = None
    ) -> None:
        self.result_cap = result_cap
        self.artifact_cap = artifact_cap
        self._head = bytearray()
        self._spool = tempfile.SpooledTemporaryFile(max_size=1024 * 1024, dir=str(spool_dir) if spool_dir else None)
        self._kept = 0
        self.total = 0
        self.dropped = 0

    @property
    def truncated(self) -> bool:
        return self.total > self.result_cap

    def feed(self, chunk: bytes) -> None:
        self.total += len(chunk)
        room = self.result_cap - len(self._head)
        if room > 0:
            self._head += chunk[:room]
        keep = min(len(chunk), self.artifact_cap - self._kept)
        if keep > 0:
            self._spool.write(chunk[:keep])
            self._kept += keep
        self.dropped += len(chunk) - max(keep, 0)

    def text(self) -> str:
        """The head as text; an incomplete multi-byte character at the cut is left out."""
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        return decoder.decode(bytes(self._head), final=not self.truncated)

    def artifact_bytes(self) -> bytes:
        self._spool.seek(0)
        data = self._spool.read()
        if self.dropped:
            data += f"\n[aether: {self.dropped} bytes dropped]\n".encode()
        return data

    def close(self) -> None:
        self._spool.close()
