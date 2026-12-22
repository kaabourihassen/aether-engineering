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

import httpx

from .errors import Upstream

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


def scripts_changed(base_json: bytes | None, head_json: bytes | None) -> bool:
    """Whether the root package.json scripts differ between the workspace's base and HEAD (a suite such as `npm
    test` runs a script the branch can rewrite: reviewers must see that)."""
    from .command_policy import scripts_of

    def scripts(data: bytes | None) -> dict[str, str] | None:
        return None if data is None else scripts_of(data)

    return scripts(base_json) != scripts(head_json)


class EvidenceClient:
    """Registers signed evidence with the control plane (doc 09 internal /evidence/test-runs)."""

    def __init__(self, http: httpx.AsyncClient, service_token: str) -> None:
        self.http = http
        self.service_token = service_token

    async def post_test_run(self, record: dict[str, Any]) -> None:
        try:
            resp = await self.http.post(
                "/internal/v1/evidence/test-runs",
                json=record,
                headers={"Authorization": f"Bearer {self.service_token}"},
            )
        except httpx.HTTPError as exc:
            raise Upstream(f"the control plane did not take the test run: {exc}") from exc
        if resp.status_code not in (200, 201):
            raise Upstream(f"the control plane refused the test run ({resp.status_code}): {resp.text[:300]}")
