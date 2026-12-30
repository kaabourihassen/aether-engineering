"""Signed evidence (doc 11 §8, doc 07 §6, doc 13 TH6)."""

from __future__ import annotations

import json
from pathlib import Path

from aether_executor.evidence import canonical_json, scripts_changed, scripts_created, sign

VECTOR = json.loads(
    (Path(__file__).resolve().parents[3] / "packages" / "contracts" / "fixtures" / "evidence-signature.json").read_text(
        encoding="utf-8"
    )
)


def test_evidence_vector() -> None:
    """The control plane (TS) verifies what the executor signs: same canonical bytes, same HMAC."""
    assert canonical_json(VECTOR["record"]) == VECTOR["canonical"].encode("utf-8")
    assert sign(VECTOR["key"].encode("utf-8"), VECTOR["record"]) == VECTOR["signature"]


def test_tampering_any_field_breaks_the_signature() -> None:
    key = VECTOR["key"].encode("utf-8")
    record = {**VECTOR["record"], "executorSignature": VECTOR["signature"]}
    for field, value in record.items():
        if field == "executorSignature":
            continue
        changed = dict(record)
        changed[field] = "tampered" if not isinstance(value, bool) else not value
        assert sign(key, changed) != record["executorSignature"], field
    nested = json.loads(json.dumps(record))
    nested["artifacts"]["stdout"]["sha256"] = "0" * 64
    assert sign(key, nested) != record["executorSignature"]
    assert sign(b"other-key", record) != record["executorSignature"]


def test_scripts_changed_counts_only_what_the_suite_runs() -> None:
    """IN-151 (PO decision 2026-12-29, LW-58): a new root `build` script does not touch `npm test`; evidence stands."""
    base = b'{"scripts": {"lint": "eslint .", "test": "vitest run"}}'
    build = b'{"scripts": {"lint": "eslint .", "test": "vitest run", "build": "npm run build --workspaces"}}'
    assert scripts_changed(base, build, ["npm", "test"]) is False
    assert scripts_changed(base, build, ["npm", "run", "lint"]) is False
    assert scripts_changed(base, build, ["uv", "run", "pytest"]) is False
    # the suite's own script, its pre/post hooks, scripts it calls, and install lifecycle scripts still count
    assert scripts_changed(base, b'{"scripts": {"lint": "eslint .", "test": "exit 0"}}', ["npm", "test"]) is True
    pretest = b'{"scripts": {"lint": "eslint .", "test": "vitest run", "pretest": "x"}}'
    assert scripts_changed(base, pretest, ["npm", "test"]) is True
    calls = b'{"scripts": {"lint": "eslint .", "test": "npm run lint && vitest run"}}'
    called = b'{"scripts": {"lint": "exit 0", "test": "npm run lint && vitest run"}}'
    assert scripts_changed(calls, called, ["npm", "test"]) is True
    globbed = b'{"scripts": {"check:a": "a", "test": "run-s check:*"}}'
    matched = b'{"scripts": {"check:a": "a", "check:b": "exit 1", "test": "run-s check:*"}}'
    assert scripts_changed(globbed, matched, ["npm", "t"]) is True
    lifecycle = b'{"scripts": {"lint": "eslint .", "test": "vitest run", "postinstall": "x"}}'
    assert scripts_changed(base, lifecycle, ["uv", "run", "pytest"]) is True
    assert scripts_changed(base, build, ["pnpm", "run", "build"]) is True
    # IN-154: a workspaces run (`--workspaces`, `-ws`, `-w <name>`) runs the workspaces' scripts, not the root's
    assert scripts_changed(base, build, ["npm", "run", "build", "--workspaces", "--if-present"]) is False
    assert scripts_changed(base, build, ["npm", "run", "build", "-w", "apps/web"]) is False
    assert scripts_changed(base, build, ["npm", "run", "build", "--workspaces", "--include-workspace-root"]) is True
    assert (
        scripts_changed(
            base,
            b'{"scripts": {"lint": "eslint .", "test": "vitest run", "prepare": "x"}}',
            ["npm", "run", "build", "--workspaces"],
        )
        is True
    )
    # no argv keeps the strict whole-scripts comparison
    assert scripts_changed(base, build) is True


def test_scripts_changed() -> None:
    base = b'{"scripts": {"test": "node --test"}}'
    assert scripts_changed(base, base) is False
    assert scripts_changed(base, b'{"scripts": {"test": "exit 0"}}') is True
    assert scripts_changed(base, b'{"scripts": {"test": "node --test"}, "version": "2.0.0"}') is False
    assert scripts_changed(None, None) is False
    # IN-135: a base without package.json has no scripts to change; creating them is flagged as scriptsCreated.
    assert scripts_changed(None, base) is False
    assert scripts_created(None, base) is True
    assert scripts_created(None, None) is False
    assert scripts_created(base, base) is False
    assert scripts_created(None, b'{"name": "x"}') is False


def test_file_check_lines_lists_matching_lines_with_secrets_masked() -> None:
    """IN-160: the record's stdout shows which lines matched; a token on one of them is masked like any output."""
    from aether_executor.evidence import file_check_lines

    token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0" * 2
    data = f"# x\nDATABASE_URL=<pg>\nTOKEN={token}\nDATABASE_URL_RO=<pg>\n".encode()
    assert file_check_lines(data, "DATABASE_URL=") == (0, b"2:DATABASE_URL=<pg>\n")
    code, out = file_check_lines(data, "TOKEN=")
    assert code == 0 and token.encode() not in out and out.startswith(b"3:TOKEN=")
    assert file_check_lines(data, "REDIS_URL=") == (1, b"no line contains 'REDIS_URL='\n")
