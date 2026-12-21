"""Shared helpers: a data root laid out like /var/lib/aether and a seeded bare source repository."""

from __future__ import annotations

import subprocess
import uuid
from pathlib import Path

import pytest
from aether_executor.storage import Storage

GIT_ID = ["-c", "user.name=Fixture", "-c", "user.email=fixture@aether.test", "-c", "init.defaultBranch=main"]


def git(*args: str, cwd: Path | None = None) -> str:
    out = subprocess.run(["git", *GIT_ID, *args], cwd=cwd, check=True, capture_output=True, text=True)  # noqa: S603, S607
    return out.stdout.strip()


@pytest.fixture
def storage(tmp_path: Path) -> Storage:
    s = Storage(tmp_path / "aether")
    s.ensure_layout()
    return s


def seed_source(storage: Storage, name: str = "hello", files: dict[str, str] | None = None) -> str:
    """Creates sources/<name>.git with one commit on main and returns its file:// clone URL."""
    work = storage.root / "seed" / name
    work.mkdir(parents=True)
    git("init", cwd=work)
    for path, content in (files or {"README.md": "# hello\n", "src/index.js": "module.exports = 1;\n"}).items():
        (work / path).parent.mkdir(parents=True, exist_ok=True)
        (work / path).write_text(content, encoding="utf-8")
    git("add", ".", cwd=work)
    git("commit", "-m", "init", cwd=work)
    bare = storage.sources / f"{name}.git"
    git("clone", "--bare", str(work), str(bare))
    return bare.resolve().as_uri()


@pytest.fixture
def source_url(storage: Storage) -> str:
    return seed_source(storage)


def new_id() -> str:
    return str(uuid.uuid4())
