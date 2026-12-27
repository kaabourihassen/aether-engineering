# Lockfile updates by agents: design

Approved by the PO on 2026-12-27 (option 1 of three).

## Why

Agents cannot add or change a dependency. The install phase runs only the profile's lockfile-respecting command
(`pnpm install --frozen-lockfile`, `uv sync --frozen`, ...), the test and build phases have no network, and no
phase may create or update a lockfile. A greenfield repository (Ledgerwatch, starting from a README) can therefore
never get its first dependencies. A profile also has a single install command, so a Node + Python repository
cannot install both halves.

## Goals

- Agents add or change dependencies by editing the manifest (`package.json`, `pyproject.toml`) with the file
  tools and then running a lock command, which writes the lockfile through the egress allowlist.
- A profile may list several install commands, run in order.
- Existing profiles (one `install` object) keep working unchanged.

## Non-goals

- Judging a lockfile's contents: the security review (dependency manifests and lockfiles already mark a PR
  security-sensitive, IN-103) and the PO's merge approval stay the gate.
- A per-repository switch for the lock phase (every repository may use it).

## Anti-goals

- Any path where an install silently rewrites a lockfile, or where test or build phases get network.
- Arbitrary lock arguments (package names, registries, scripts) reaching the command line.

## Approaches considered

1. **A separate `lock` phase with a fixed command list (picked).** Clear boundary: install stays frozen
   everywhere; lockfile changes only happen in the lock phase and show in the diff.
2. Let the install phase run mutating installs. Rejected: lockfiles change silently and install scripts run while
   the lockfile is being rewritten; the frozen-install guarantee disappears.
3. The PO runs locks from the dashboard. Rejected: blocks the task on a human for every dependency change.

## Design

- **Contract:** `ExecPhase` gains `lock`. `ExecutionProfile.install` is either one `InstallCommand` (`{argv}`)
  or an array of 1-5 of them. `ExecResult.egress` applies to install and lock.
- **Command policy (executor):** phase `lock` allows exactly one of these argv, nothing added or removed:
  - `pnpm install --lockfile-only --ignore-scripts`
  - `npm install --package-lock-only --ignore-scripts`
  - `yarn install --mode update-lockfile`
  - `uv lock`

  A shell is never allowed in the lock phase (as in install). Timeout: 600 s. The install phase accepts any of
  the profile's install commands (each still lockfile-respecting).
- **Sandbox:** the lock phase takes the install path: its own network, the egress proxy session with the
  allowlist (defaults plus the profile's), the package caches, and the egress log artifact.
- **Fresh tree before a suite:** runs every install command of the profile, in order; the first failure stops it
  with `InstallFailed` naming that command.
- **Agent tool:** `ws_exec`'s description says how: edit the manifest, run the lock phase command for that tool,
  then the install phase.
- **Docs:** doc 11 (§6 network, §7 command policy), doc 13 (the lock phase under TH-supply-chain controls),
  IMPLEMENTATION-NOTES row IN-126.

## Left to the builder

- Names of helpers; where the install-command list helper lives (executor).
- Fixtures for the contract tests (one valid array profile, one invalid: 6 commands, one invalid: empty array).
