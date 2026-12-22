"""Pre-commit checks on the staged entries (doc 11 §5): nothing under .git, no symlink leaving the worktree, no file
over the size limit, no path that names a secret. The whole commit is refused on the first violation."""

from __future__ import annotations

import fnmatch
import posixpath
from dataclasses import dataclass

from .errors import PolicyDenied

SYMLINK_MODE = "120000"
GITLINK_MODE = "160000"
SECRET_PATHS = (
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "id_rsa*",
    "id_dsa*",
    "id_ecdsa*",
    "id_ed25519*",
    ".netrc",
    "credentials.json",
    "*.keystore",
    "*.jks",
)
SECRET_PATH_EXCEPTIONS = (".env.example", ".env.sample", ".env.template", "*.pub")


@dataclass(frozen=True)
class StagedEntry:
    path: str  # repository-relative, POSIX
    mode: str  # git mode: 100644, 100755, 120000, 160000
    size: int  # blob size in bytes (0 when deleted)
    link_target: str | None  # the symlink's target, for mode 120000
    deleted: bool


def _secret_path(path: str) -> bool:
    name = posixpath.basename(path)
    if any(fnmatch.fnmatchcase(name, p) for p in SECRET_PATH_EXCEPTIONS):
        return False
    return any(fnmatch.fnmatchcase(name, p) for p in SECRET_PATHS)


def _link_leaves_worktree(path: str, target: str) -> bool:
    if target.startswith("/") or target.startswith("\\") or (len(target) > 1 and target[1] == ":"):
        return True
    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(path), target))
    return resolved == ".." or resolved.startswith("../")


def check_staged(entries: list[StagedEntry], *, max_file_bytes: int) -> None:
    for e in entries:
        if e.deleted:
            continue
        if e.mode == GITLINK_MODE:
            raise PolicyDenied(f"{e.path}: nested repositories (gitlinks) are not committed", reason="GITLINK")
        if ".git" in e.path.split("/"):
            raise PolicyDenied(f"{e.path}: changes under .git are not committed", reason="GIT_PATH")
        if e.mode == SYMLINK_MODE and _link_leaves_worktree(e.path, e.link_target or ""):
            raise PolicyDenied(f"{e.path}: a symbolic link pointing outside the worktree", reason="SYMLINK_OUTSIDE")
        if e.size > max_file_bytes:
            raise PolicyDenied(
                f"{e.path}: {e.size} bytes, over the {max_file_bytes}-byte limit", reason="FILE_TOO_LARGE"
            )
        if _secret_path(e.path):
            raise PolicyDenied(f"{e.path}: the file name is one that holds secrets", reason="SECRET_PATH")
