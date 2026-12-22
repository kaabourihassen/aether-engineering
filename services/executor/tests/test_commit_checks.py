"""Pre-commit checks on staged entries (doc 11 §5)."""

from __future__ import annotations

import pytest
from aether_executor.commit_checks import StagedEntry, check_staged
from aether_executor.errors import PolicyDenied

LIMIT = 10 * 1024 * 1024


def entry(
    path: str, *, mode: str = "100644", size: int = 10, link: str | None = None, deleted: bool = False
) -> StagedEntry:
    return StagedEntry(path=path, mode=mode, size=size, link_target=link, deleted=deleted)


@pytest.mark.parametrize(
    ("bad", "reason"),
    [
        (entry(".git/config"), "GIT_PATH"),
        (entry("sub/.git/hooks/x"), "GIT_PATH"),
        (entry("lib/link", mode="120000", link="../../etc/passwd"), "SYMLINK_OUTSIDE"),
        (entry("link", mode="120000", link="/etc/passwd"), "SYMLINK_OUTSIDE"),
        (entry("big.bin", size=LIMIT + 1), "FILE_TOO_LARGE"),
        (entry(".env"), "SECRET_PATH"),
        (entry("config/.env.production"), "SECRET_PATH"),
        (entry("id_rsa"), "SECRET_PATH"),
        (entry("deploy/key.pem"), "SECRET_PATH"),
        (entry("certs/store.p12"), "SECRET_PATH"),
        (entry(".netrc"), "SECRET_PATH"),
        (entry("vendor/lib", mode="160000"), "GITLINK"),
    ],
    ids=lambda v: v.path if isinstance(v, StagedEntry) else v,
)
def test_refused(bad: StagedEntry, reason: str) -> None:
    with pytest.raises(PolicyDenied) as exc:
        check_staged([entry("src/ok.ts"), bad], max_file_bytes=LIMIT)
    assert exc.value.reason == reason


@pytest.mark.parametrize(
    "good",
    [
        entry("src/.env.example"),
        entry(".env.sample"),
        entry("docs/id_rsa.pub"),
        entry("lib/current", mode="120000", link="../lib-v2"),
        entry(".env", deleted=True),
        entry("exact.bin", size=LIMIT),
        entry("src/environment.ts"),
    ],
    ids=lambda e: e.path,
)
def test_allowed(good: StagedEntry) -> None:
    check_staged([good], max_file_bytes=LIMIT)
