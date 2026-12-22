"""Signed evidence (doc 11 §8, doc 07 §6, doc 13 TH6)."""

from __future__ import annotations

import json
from pathlib import Path

from aether_executor.evidence import canonical_json, sign

VECTOR = json.loads(
    (Path(__file__).resolve().parents[3] / "packages" / "contracts" / "fixtures" / "evidence-signature.json").read_text(
        encoding="utf-8"
    )
)


def test_evidence_vector() -> None:
    """The control plane (TS) verifies what the executor signs: same canonical bytes, same HMAC."""
    assert canonical_json(VECTOR["record"]) == VECTOR["canonical"].encode("utf-8")
    assert sign(VECTOR["key"].encode("utf-8"), VECTOR["record"]) == VECTOR["signature"]
