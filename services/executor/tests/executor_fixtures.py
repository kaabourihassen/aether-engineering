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
        (work / path).write_bytes(content.encode("utf-8"))  # LF on every OS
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


# ───────────── capability tokens (doc 07 §4): a throwaway control-plane key and its JWKS ─────────────
import time  # noqa: E402

import jwt  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402
from jwt.algorithms import OKPAlgorithm  # noqa: E402

SIGNING_KEY = Ed25519PrivateKey.generate()
KID = "test-kid"
JWKS = {
    "keys": [{**OKPAlgorithm.to_jwk(SIGNING_KEY.public_key(), as_dict=True), "kid": KID, "alg": "EdDSA", "use": "sig"}]
}
SERVICE_TOKEN = "executor-service-token-for-tests"


def capability(
    run_id: str,
    *,
    wsp: str | None,
    tools: list[str] | None = None,
    aud: str | list[str] = ("aether-control-plane", "aether-executor"),  # type: ignore[assignment]
    exp_in: int = 900,
    iat: int | None = None,
    kid: str = KID,
    key: Ed25519PrivateKey = SIGNING_KEY,
    tsk: str | None = None,
) -> str:
    now = int(time.time()) if iat is None else iat
    claims = {
        "iss": "aether-control-plane",
        "aud": list(aud) if not isinstance(aud, str) else aud,
        "sub": f"run:{run_id}",
        "jti": new_id(),
        "iat": now,
        "exp": now + exp_in,
        "agt": "backend-developer@1.0.0",
        "tools": tools if tools is not None else ["ws.read", "ws.write"],
        "net": "none",
        **({"wsp": wsp} if wsp else {}),
        **({"tsk": tsk} if tsk else {}),
    }
    return jwt.encode(claims, key, algorithm="EdDSA", headers={"kid": kid})


# The execution profile every test workspace is provisioned with (snapshotted by the executor at provisioning).
PROFILE: dict[str, object] = {
    "sandboxImage": "node",
    "install": {"argv": ["npm", "ci"]},
    "suites": {"unit": {"argv": ["npm", "test"], "timeoutSec": 120}},
}
