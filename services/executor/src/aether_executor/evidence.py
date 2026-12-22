"""Signed evidence (doc 11 §8, doc 07 §6, doc 13 TH6).

A TestRunRecord is signed with HMAC-SHA256 over its canonical JSON (keys sorted, no whitespace, UTF-8, members whose
value is None dropped), without the executorSignature member. The control plane computes the same bytes with
`canonicalJson` from @aether/contracts; the shared vector in packages/contracts/fixtures/evidence-signature.json
keeps the two in step.
"""

from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any

SIGNATURE_FIELD = "executorSignature"


def _drop_none(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _drop_none(v) for k, v in value.items() if v is not None}
    if isinstance(value, list):
        return [_drop_none(v) for v in value]
    return value


def canonical_json(value: Any) -> bytes:
    return json.dumps(_drop_none(value), sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sign(key: bytes, record: dict[str, Any]) -> str:
    unsigned = {k: v for k, v in record.items() if k != SIGNATURE_FIELD}
    return hmac.new(key, canonical_json(unsigned), hashlib.sha256).hexdigest()
