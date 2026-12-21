"""Executor file tools (doc 07 §6): path confinement, symlinks, size and binary limits (Review Focus 1 and 5)."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest
from aether_contracts import WorkspaceProvisionRequest
from aether_executor.errors import Conflict, InvalidInput, NotFound, PolicyDenied
from aether_executor.files import WorkspaceFiles
from aether_executor.git import Git
from aether_executor.storage import Storage
from aether_executor.workspaces import Workspaces
from executor_fixtures import new_id

REPO = "0193f2c1-7b2a-7cc0-8f00-0000000000a2"


def symlink(target: Path, link: Path) -> None:
    try:
        os.symlink(target, link, target_is_directory=target.is_dir())
    except OSError as exc:  # Windows without the symlink privilege
        pytest.skip(f"symlinks unavailable here: {exc}")


async def provision(storage: Storage, url: str) -> tuple[str, Path]:
    wid = new_id()
    await Workspaces(storage, Git(storage)).provision(
        WorkspaceProvisionRequest.model_validate(
            {
                "workspaceId": wid,
                "repositoryId": REPO,
                "projectId": REPO,
                "cloneUrl": url,
                "baseRef": "main",
                "branch": f"aether/f-{wid[:8]}",
                "mode": "write",
            }
        )
    )
    return wid, storage.workspace(wid)


@pytest.fixture
async def ws(storage: Storage, source_url: str) -> tuple[WorkspaceFiles, str, Path]:
    wid, path = await provision(storage, source_url)
    return WorkspaceFiles(storage, Git(storage)), wid, path


async def test_read_write_round_trip(ws: tuple[WorkspaceFiles, str, Path]) -> None:
    files, wid, path = ws
    written = await files.write(wid, "src/new/thing.ts", "export const a = 1;\nexport const b = 2;\n")
    assert written == hashlib.sha256(b"export const a = 1;\nexport const b = 2;\n").hexdigest()
    read = await files.read(wid, "src/new/thing.ts")
    assert (read.content, read.sha256, read.total_lines) == ("export const a = 1;\nexport const b = 2;\n", written, 2)
    part = await files.read(wid, "src/new/thing.ts", start_line=2, end_line=2)
    assert part.content == "export const b = 2;\n"
    assert part.total_lines == 2
    # Optimistic concurrency: a stale expectedSha256 is a conflict and leaves the file alone.
    with pytest.raises(Conflict):
        await files.write(wid, "src/new/thing.ts", "x", expected_sha256="0" * 64)
    assert (path / "src/new/thing.ts").read_text(encoding="utf-8").startswith("export const a")
    await files.write(wid, "src/new/thing.ts", "y\n", expected_sha256=written)
    with pytest.raises(Conflict):  # expecting a file that does not exist
        await files.write(wid, "src/absent.ts", "z", expected_sha256=written)


@pytest.mark.parametrize(
    "bad", ["../x", "/etc/passwd", ".git/config", "src/../../x", "a/.git/hooks/pre-commit", "C:/Windows/x", "a\\b", ""]
)
async def test_paths_outside_or_into_git_are_denied(ws: tuple[WorkspaceFiles, str, Path], bad: str) -> None:
    files, wid, _ = ws
    with pytest.raises(PolicyDenied):
        await files.read(wid, bad)
    with pytest.raises(PolicyDenied):
        await files.write(wid, bad, "x")


async def test_symlink_out_of_the_worktree_is_denied(ws: tuple[WorkspaceFiles, str, Path], tmp_path: Path) -> None:
    files, wid, path = ws
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret").write_text("s3cret", encoding="utf-8")
    symlink(outside, path / "link")
    symlink(outside / "secret", path / "file-link")
    with pytest.raises(PolicyDenied):
        await files.read(wid, "link/secret")
    with pytest.raises(PolicyDenied):
        await files.read(wid, "file-link")
    with pytest.raises(PolicyDenied):
        await files.write(wid, "link/planted", "x")
    with pytest.raises(PolicyDenied):
        await files.write(wid, "file-link", "x")
    assert not (outside / "planted").exists()
    assert (outside / "secret").read_text(encoding="utf-8") == "s3cret"


async def test_symlink_to_a_sibling_workspace_is_denied(storage: Storage, source_url: str) -> None:
    files = WorkspaceFiles(storage, Git(storage))
    a, pa = await provision(storage, source_url)
    _, pb = await provision(storage, source_url)
    symlink(pb, pa / "sibling")
    with pytest.raises(PolicyDenied):
        await files.read(a, "sibling/README.md")
    listing = await files.list(a, recursive=True)
    assert {e.path: e.type for e in listing.entries}["sibling"] == "symlink"
    assert not any(e.path.startswith("sibling/") for e in listing.entries)


async def test_large_and_binary_files_are_refused(ws: tuple[WorkspaceFiles, str, Path]) -> None:
    files, wid, path = ws
    (path / "big.txt").write_bytes(b"a" * (2 * 1024 * 1024))
    (path / "blob.bin").write_bytes(b"\x89PNG\x00\x01")
    with pytest.raises(InvalidInput, match="1 MiB"):
        await files.read(wid, "big.txt")
    with pytest.raises(InvalidInput, match="binary"):
        await files.read(wid, "blob.bin")
    with pytest.raises(NotFound):
        await files.read(wid, "nope.txt")


async def test_list_hides_git_and_caps(ws: tuple[WorkspaceFiles, str, Path]) -> None:
    files, wid, path = ws
    top = await files.list(wid)
    names = {e.path for e in top.entries}
    assert {"README.md", "src"} <= names
    assert ".git" not in names
    assert not top.truncated
    nested = await files.list(wid, "src", recursive=True)
    assert [e.path for e in nested.entries] == ["src/index.js"]
    many = path / "many"
    many.mkdir()
    for i in range(5_010):
        (many / f"f{i}").touch()
    capped = await files.list(wid, recursive=True)
    assert capped.truncated
    assert len(capped.entries) == 5_000


async def test_search_stops_at_max_results(ws: tuple[WorkspaceFiles, str, Path]) -> None:
    files, wid, path = ws
    (path / "src" / "todo.ts").write_text("".join(f"// TODO {i}\n" for i in range(30)), encoding="utf-8")
    found = await files.search(wid, "TODO [0-9]+", glob="src/*.ts", max_results=10)
    assert len(found.matches) == 10
    assert found.truncated
    assert found.matches[0].path == "src/todo.ts"
    assert found.matches[0].line == 1
    assert found.matches[0].text == "// TODO 0"
    none = await files.search(wid, "nothing-matches-this", max_results=10)
    assert (none.matches, none.truncated) == ([], False)
    with pytest.raises(InvalidInput):
        await files.search(wid, "(unclosed", max_results=10)


async def test_patch_applies_and_refuses_escapes(ws: tuple[WorkspaceFiles, str, Path]) -> None:
    files, wid, path = ws
    good = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n # hello\n+more\n"
    assert (await files.patch(wid, good)).files_changed == ["README.md"]
    assert (path / "README.md").read_text(encoding="utf-8") == "# hello\nmore\n"
    escape = (
        "diff --git a/../outside b/../outside\nnew file mode 100644\n--- /dev/null\n+++ b/../outside\n"
        "@@ -0,0 +1 @@\n+x\n"
    )
    with pytest.raises(PolicyDenied):
        await files.patch(wid, escape)
    assert not (path.parent / "outside").exists()
    into_git = "diff --git a/.git/x b/.git/x\nnew file mode 100644\n--- /dev/null\n+++ b/.git/x\n@@ -0,0 +1 @@\n+x\n"
    with pytest.raises(PolicyDenied):
        await files.patch(wid, into_git)
    link = (
        "diff --git a/l b/l\nnew file mode 120000\n--- /dev/null\n+++ b/l\n"
        "@@ -0,0 +1 @@\n+/etc/passwd\n\\ No newline at end of file\n"
    )
    with pytest.raises(PolicyDenied):
        await files.patch(wid, link)
    with pytest.raises(InvalidInput):
        await files.patch(wid, "not a diff")


async def test_unknown_workspace_is_not_found(storage: Storage) -> None:
    with pytest.raises(NotFound):
        await WorkspaceFiles(storage, Git(storage)).read(new_id(), "README.md")
