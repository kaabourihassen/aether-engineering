# Lockfile updates by agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents can update lockfiles in a new `lock` exec phase (fixed commands, egress allowlist), and a profile may list up to 5 install commands.

**Architecture:** The contract gains the `lock` phase and an install list; the executor's command policy allows four exact lock argv; the sandbox routes `lock` through the existing install path (own network, egress proxy, caches); the fresh tree before a suite runs every install command in order.

**Tech Stack:** JSON Schema contracts with codegen (TS + Pydantic), Python executor (pytest), Python agent runtime.

**Spec:** `docs/superpowers/specs/2026-12-27-lockfile-updates-design.md`

## Global Constraints

- Lock argv allowed, exactly: `pnpm install --lockfile-only --ignore-scripts`; `npm install --package-lock-only --ignore-scripts`; `yarn install --mode update-lockfile`; `uv lock`.
- Lock phase: never a shell; timeout 600 s; same network and egress allowlist as install.
- `install`: one `{argv}` object or an array of 1-5 of them; each must stay lockfile-respecting.
- Test and build phases keep no network.

## Review Focus

- A lock argv with one extra argument (`pnpm install --lockfile-only --ignore-scripts left-pad`) must be refused.
- `sh -c "uv lock"` in the lock phase must be refused even with `allowShell: true`.
- An install array with one non-frozen entry must make the install phase refuse every entry (the profile is invalid as a whole), not only that entry.
- The fresh tree stops at the first failing install command and names it.
- `uv lock` gets the egress allowlist (a lock run without the proxy configured is an Upstream error, as install).

---

### Task 1: Contract — lock phase and install list

**Files:**
- Modify: `packages/contracts/schemas/execution.schema.json` (`$defs.InstallCommand`; `ExecutionProfile.install` oneOf; `ExecPhase` + `lock`; `ExecResult.egress` description "Install and lock phases only")
- Modify: `packages/contracts/fixtures/contract-fixtures.json` (valid: polyglot profile with 2 install commands; invalid: 6 commands; invalid: empty array)
- Regenerate: `pnpm --filter @aether/contracts codegen` (TS bundle, Python models and bundle)

**Interfaces:**
- Produces: Python `ExecutionProfile.install: InstallCommand | list[InstallCommand] | None` (codegen names may differ; Task 2 reads it only through `install_commands`).

- [ ] Step 1: add the fixtures; run `pnpm --filter @aether/contracts test` → FAIL (array profile rejected).
- [ ] Step 2: change the schema, run codegen → contracts tests PASS; `codegen:check` clean.
- [ ] Step 3: commit `feat(contracts): lock exec phase and several install commands`.

### Task 2: Executor — command policy

**Files:**
- Modify: `services/executor/src/aether_executor/command_policy.py`
- Test: `services/executor/tests/test_command_policy.py`

**Interfaces:**
- Produces: `install_commands(profile: ExecutionProfile) -> list[list[str]]` ([] when none); `LOCK_COMMANDS: tuple[tuple[str, ...], ...]`; `PHASE_TIMEOUTS["lock"] == 600`.

- [ ] Step 1: tests:
  - `test_lock_allows_exactly_the_lock_commands` (parametrised over the four argv → `check(...)` returns a Decision with timeout 600)
  - `test_lock_refuses_anything_else` (`[..., "left-pad"]`, `["pnpm","install"]`, `["npm","ci"]`, `["uv","lock","--upgrade"]`, `["rm","-rf","."]` → PolicyDenied)
  - `test_lock_refuses_a_shell_even_with_allow_shell`
  - `test_install_accepts_each_listed_command` (profile with `[pnpm frozen, uv sync --frozen]`: both accepted, `["npm","ci"]` refused)
  - `test_install_list_with_a_non_frozen_entry_refuses_all`
  - `test_install_commands_single_and_list`
- [ ] Step 2: run `uv run pytest services/executor/tests/test_command_policy.py -q` → FAIL.
- [ ] Step 3: implement; `_check_install` checks every listed command is lockfile-respecting, then that argv equals one of them; shell refused in `install` and `lock`.
- [ ] Step 4: tests PASS; commit `feat(executor): lock phase command policy and install lists`.

### Task 3: Executor — sandbox routing and fresh tree

**Files:**
- Modify: `services/executor/src/aether_executor/sandbox.py` (`phase in ("install", "lock")` takes `_install`)
- Modify: `services/executor/src/aether_executor/evidence.py` (`_fresh_tree` runs `install_commands(profile)` in order; failure message names the argv)
- Test: `services/executor/tests/test_sandbox.py`, `services/executor/tests/test_api.py`

**Interfaces:**
- Consumes: `install_commands` (Task 2).

- [ ] Step 1: tests:
  - `test_lock_uses_the_install_network_session` (run `["uv","lock"]` phase `lock` → `create_network` + egress opened with the allowlist, cleaned up after)
  - `test_lock_without_proxy_is_upstream_error`
  - `test_fresh_suite_runs_every_install_command_in_order` (profile with 2 commands → phases `test rm`, `install` A, `install` B, `test` suite)
  - `test_fresh_suite_stops_at_the_first_failing_install` (first install exits 1 → error names it; second never runs)
- [ ] Step 2: run → FAIL. Step 3: implement. Step 4: `uv run pytest services/executor -q` PASS.
- [ ] Step 5: commit `feat(executor): lock phase runs through the egress proxy; fresh tree installs every command`.

### Task 4: Agent tool text and docs

**Files:**
- Modify: `services/agent-runtime/src/aether_runtime/tools/workspace.py` (`ws_exec` description)
- Test: `services/agent-runtime/tests/test_workspace_tools.py` (`test_ws_exec_describes_the_lock_phase`: description names `lock`, `uv lock` and `--lockfile-only`)
- Modify: `docs/blueprint/11-execution-environment.md` (§6 table row for `lock`, §7 command policy), `docs/blueprint/13-security-model.md` (TH11 controls), `docs/blueprint/IMPLEMENTATION-NOTES.md` (IN-126)

- [ ] Step 1: test → FAIL; Step 2: description: "Phase `install` runs the profile's install commands; phase `lock` updates lockfiles after you edit a manifest (exactly one of: `pnpm install --lockfile-only --ignore-scripts`, `npm install --package-lock-only --ignore-scripts`, `yarn install --mode update-lockfile`, `uv lock`); both have registry network access through the allowlist. `build` and `test` have none." → PASS.
- [ ] Step 3: docs; commit `docs: lock phase (IN-126)`.

### Final

- Root `pnpm lint`, `pnpm typecheck`, `pnpm test`, `uv run pytest services packages/contracts/python -q` green.
- Final review, PR, CI green, merge.
