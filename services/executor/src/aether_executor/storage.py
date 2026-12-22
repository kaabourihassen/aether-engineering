"""The aether-data layout (doc 11 §2): mirrors, workspaces, caches, artifacts, tmp, sources."""

from __future__ import annotations

import uuid
from pathlib import Path

from .errors import InvalidInput

LAYOUT = ("mirrors", "workspaces", "caches", "artifacts", "tmp", "sources")


def checked_id(value: str, what: str) -> str:
    """Ids become path components: only canonical UUIDs are accepted."""
    try:
        canonical = str(uuid.UUID(value))
    except (ValueError, AttributeError, TypeError) as exc:
        raise InvalidInput(f"{what} must be a UUID") from exc
    if canonical != value.lower():
        raise InvalidInput(f"{what} must be a UUID")
    return canonical


class Storage:
    def __init__(self, root: Path) -> None:
        self.root = root

    @property
    def mirrors(self) -> Path:
        return self.root / "mirrors"

    @property
    def workspaces(self) -> Path:
        return self.root / "workspaces"

    @property
    def sources(self) -> Path:
        return self.root / "sources"

    @property
    def artifacts(self) -> Path:
        return self.root / "artifacts"

    @property
    def caches(self) -> Path:
        return self.root / "caches"

    @property
    def tmp(self) -> Path:
        return self.root / "tmp"

    def mirror(self, repository_id: str) -> Path:
        return self.mirrors / f"{checked_id(repository_id, 'repositoryId')}.git"

    def workspace(self, workspace_id: str) -> Path:
        return self.workspaces / checked_id(workspace_id, "workspaceId")

    def ensure_layout(self) -> None:
        for name in LAYOUT:
            (self.root / name).mkdir(parents=True, exist_ok=True)
