"""Self-contained JSON Schemas for agent outputs (doc 07 §7), from the bundle codegen ships in this package."""

from __future__ import annotations

import copy
import json
import re
from functools import cache
from importlib.resources import files
from typing import Any

_OUTPUT_ID = re.compile(r"^outputs/([A-Za-z]+)@1$")
_LOCAL_REF = "#/$defs/"


@cache
def _defs() -> dict[str, Any]:
    bundle = json.loads(files("aether_contracts").joinpath("bundle.json").read_text(encoding="utf-8"))
    return dict(bundle["$defs"])


def _inline(node: Any, defs: dict[str, Any], seen: tuple[str, ...]) -> Any:
    if isinstance(node, dict):
        ref = node.get("$ref")
        if isinstance(ref, str) and ref.startswith(_LOCAL_REF):
            name = ref[len(_LOCAL_REF) :]
            if name in seen:
                raise ValueError(f"recursive schema reference {name}")
            return _inline(defs[name], defs, (*seen, name))
        return {k: _inline(v, defs, seen) for k, v in node.items()}
    if isinstance(node, list):
        return [_inline(v, defs, seen) for v in node]
    return node


def output_schema(schema_id: str) -> dict[str, Any]:
    """The JSON Schema for ``outputs/<Type>@1`` with every reference inlined (structured-output ready)."""
    m = _OUTPUT_ID.match(schema_id)
    defs = _defs()
    if not m or m.group(1) not in defs:
        raise KeyError(f"unknown output schema {schema_id}")
    return copy.deepcopy(_inline(defs[m.group(1)], defs, (m.group(1),)))


def request_schema(name: str) -> dict[str, Any]:
    """A request contract (e.g. ``ExecRequest``) with every reference inlined, usable as a tool input_schema."""
    defs = _defs()
    if name not in defs:
        raise KeyError(f"unknown contract {name}")
    return copy.deepcopy(_inline(defs[name], defs, (name,)))
