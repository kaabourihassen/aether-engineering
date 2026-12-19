"""output_schema(): self-contained JSON Schemas for agent outputs (no $ref), shipped inside the Python package."""

from __future__ import annotations

import json
from pathlib import Path

import jsonschema
import pytest
from aether_contracts import output_schema

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures" / "outputs"


def _has_ref(node: object) -> bool:
    if isinstance(node, dict):
        return "$ref" in node or any(_has_ref(v) for v in node.values())
    if isinstance(node, list):
        return any(_has_ref(v) for v in node)
    return False


@pytest.mark.parametrize("fixture", sorted(FIXTURES.glob("*.json")), ids=lambda p: p.stem)
def test_each_output_schema_is_self_contained_and_accepts_its_fixture(fixture: Path) -> None:
    # `<Type>.json`, or a scenario fixture `<Type>.<scenario>.json` (used by integration tests).
    schema = output_schema(f"outputs/{fixture.stem.split('.')[0]}@1")
    assert not _has_ref(schema)
    assert "$defs" not in schema
    jsonschema.Draft202012Validator(schema).validate(json.loads(fixture.read_text(encoding="utf-8")))


def test_nested_refs_are_inlined() -> None:
    finding = output_schema("outputs/ReviewReport@1")["properties"]["findings"]["items"]
    assert finding["properties"]["severity"]["enum"][0] == "CRITICAL"


def test_unknown_or_malformed_ids_are_refused() -> None:
    with pytest.raises(KeyError):
        output_schema("outputs/Nope@1")
    with pytest.raises(KeyError):
        output_schema("RunSpec")
