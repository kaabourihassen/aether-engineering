"""Strict prompt templating (doc 06): ``{{a.b}}`` variables, ``{{#a}}…{{/a}}`` sections; missing variable = error."""

from __future__ import annotations

import re
from typing import Any

_SECTION = re.compile(r"\{\{#([a-z_][\w.]*)\}\}(.*?)\{\{/\1\}\}", re.DOTALL)
_VARIABLE = re.compile(r"\{\{([a-z_][\w.]*)\}\}")
_MISSING = object()


class TemplateError(Exception):
    pass


def _lookup(values: dict[str, Any], path: str) -> Any:
    node: Any = values
    for part in path.split("."):
        if not isinstance(node, dict) or part not in node:
            return _MISSING
        node = node[part]
    return node


def _variable(values: dict[str, Any], path: str) -> str:
    value = _lookup(values, path)
    if value is _MISSING or value is None:
        raise TemplateError(f"missing template variable {path}")
    if isinstance(value, dict | list):
        raise TemplateError(f"template variable {path} is not a scalar")
    return str(value)


def render(template: str, values: dict[str, Any]) -> str:
    def section(m: re.Match[str]) -> str:
        value = _lookup(values, m.group(1))
        return m.group(2) if value is not _MISSING and value else ""

    expanded = _SECTION.sub(section, template)
    # Check the template's own tags before inserting values: a value may legitimately contain "{{".
    leftover = _VARIABLE.sub("", expanded)
    if "{{" in leftover:
        raise TemplateError(f"unbalanced template tag near {leftover[leftover.index('{{') :][:40]!r}")
    # One pass over the template only: inserted values are never re-scanned for tags.
    return _VARIABLE.sub(lambda m: _variable(values, m.group(1)), expanded)
