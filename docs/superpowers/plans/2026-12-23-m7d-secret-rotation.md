# M7d Secret Rotation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every platform secret has a rotation runbook, and each runbook has been executed once in a drill (M7 AC 5).

**Architecture:** Secrets whose old value stays in use while a rotation is under way get a `<NAME>_PREVIOUS` secret that the control plane also accepts (KEK: stored TOTP seeds are re-sealed at start; token signing key: tokens already issued; evidence key: records signed before the executor restarts; GitHub webhook secret: deliveries signed before GitHub's setting changes). Every other secret rotates in one phase with a coordinated restart. `infra/rotate/rotate.sh` performs each rotation; `infra/rotate/drill.sh` rotates every secret on a live CI stack and checks that the new value is in use and the old one refused; CI job `rotation-drill` runs it.

**Tech Stack:** NestJS control plane (TypeScript, vitest), bash, docker compose, GitHub Actions.

**Spec:** `docs/blueprint/15-milestones.md` M7 AC 5; `docs/blueprint/13-security-model.md` §6 ("Rotation runbooks are delivered in M7 for each secret"); split recorded in IN-120 (M7d = AC 5; M7e = AC 6 supply chain and release).

## Global Constraints

- A rotation never prints a secret value; the drill uses throwaway secrets in its own directory (`AETHER_SECRETS_DIR`), never `infra/compose/secrets` of a developer machine.
- `<NAME>_PREVIOUS` files are empty when no rotation is under way; empty means "none". A non-empty previous value must parse like the current one (32-byte base64 KEK, Ed25519 PEM, ≥ 20-character webhook secret).
- New audit actions: `kek.rotated` (data `{ resealed }`).
- Compose secret files resolve under `${AETHER_SECRETS_DIR:-./secrets}`.
- Scope of "each secret": every file `scripts/init-secrets.mjs` generates or creates except the Langfuse overlay's (`langfuse_*`), which belong to the optional third-party observability stack (IN-41) and follow Langfuse's own procedures; the runbook says so.

## Review Focus

- A previous value that is the same as the current one: accepted (no-op), never an error.
- KEK re-seal interrupted (process killed mid-way): rows already re-sealed open with the new KEK, the rest still with the previous; the next start finishes.
- A TOTP row that opens with neither KEK: start does not fail; it is counted (`unreadable`) and logged, and that user's TOTP login fails as before.
- `finish` run before the services restarted with the new value: the old value is still the only one loaded → rotate.sh checks the secret check value before removing the previous file.
- A drill step that fails leaves the stack's logs in the CI output.

---

### Task 1: Previous values in the control plane

**Files:**
- Modify: `apps/control-plane/src/config/config.ts` (optional secrets `KEK_PREVIOUS`, `TOKEN_SIGNING_KEY_PREVIOUS`, `EVIDENCE_SIGNING_KEY_PREVIOUS`, `GITHUB_WEBHOOK_SECRET_PREVIOUS`)
- Create: `apps/control-plane/src/auth/kek-rotation.service.ts`
- Modify: `auth.service.ts` (open with current, then previous), `capability-tokens.service.ts` (verify by kid against current and previous; JWKS lists both), `evidence/evidence.service.ts`, `github/webhooks.controller.ts`
- Modify: `infra/compose/docker-compose.yml` (secret files under `${AETHER_SECRETS_DIR:-./secrets}`, the four previous secrets mounted into control-plane), `scripts/init-secrets.mjs` (creates the four previous files empty, never overwrites them)
- Test: `test/unit/config.test.ts`, `test/integration/secret-rotation.test.ts`

**Interfaces:**
- Produces: `AppConfig.kekPrevious?: Buffer`, `tokenSigningKeyPreviousPem?: string`, `evidenceSigningKeyPrevious?: string`, `github.webhookSecretPrevious?: string`; `KekRotationService.reseal(): Promise<{ resealed: number; unreadable: number }>` (runs at start when `kekPrevious` is set).

- [ ] Step 1: Write failing tests:
  - config: empty previous → undefined; a 16-byte `KEK_PREVIOUS` → throws `KEK_PREVIOUS must be 32 bytes`; a non-Ed25519 previous signing key → throws.
  - integration "a KEK rotation re-seals every TOTP seed and audits kek.rotated": seed a user's TOTP sealed with K1; start with KEK=K2, KEK_PREVIOUS=K1 → TOTP login works, every row opens with K2, audit `kek.rotated {resealed: 1}`; start again with K2 only → TOTP login works.
  - "a token signed with the previous key is accepted until the previous key is removed": token from key A; app with key B + previous A verifies it, JWKS has 2 keys with distinct kids; app with B only → 401.
  - "evidence signed with the previous key is accepted": record signed with E1, app with E2 + previous E1 → 201; with E2 only → 401 EVIDENCE_SIGNATURE_INVALID.
  - "a webhook signed with the previous secret is accepted": delivery signed with W1, app with W2 + previous W1 → 2xx; W2 only → 401.
- [ ] Step 2: Run them: FAIL (unknown config keys, 401s).
- [ ] Step 3: Implement. Expected: PASS; related files (auth, evidence, webhooks, capability tokens, secret-checks) green.
- [ ] Step 4: Commit `feat(m7d): previous values for the KEK, the token key, the evidence key and the webhook secret`.

### Task 2: rotate.sh, the runbook and the coverage check

**Files:**
- Create: `infra/rotate/rotate.sh`, `docs/runbooks/secret-rotation.md`, `docs/security/rotation.yaml`
- Create: `apps/control-plane/test/unit/rotation-coverage.test.ts`

**Interfaces:**
- `rotate.sh <secret> [begin|finish] [--from <file>]`. Two-phase secrets (kek, token_signing_key, evidence_signing_key, github_webhook_secret): `begin` moves the current value to `<name>_previous`, writes the new one (generated, or `--from`), restarts the consumers; `finish` checks the new value is loaded (`platform_secret_checks`, or a restart that succeeded for the webhook secret), empties the previous file, restarts the control plane. One-phase secrets (db_owner_password, db_app_password, redis_password, runtime_service_token, executor_service_token, egress_admin_token, anthropic_api_key, claude_code_oauth_token, github_app_private_key): one command; the provider-issued ones need `--from`.
- `docs/security/rotation.yaml`: per secret `{ phases, consumers, runbook anchor, drill: <drill step name> | provider-side note }`.

- [ ] Step 1: Write the failing coverage test "every secret init-secrets creates has a runbook section and a drill step": every name in init-secrets' generators and placeholders (minus `langfuse_*`) is in rotation.yaml, has a `## <name>` heading in the runbook, and its drill step name appears in `infra/rotate/drill.sh`; every compose secret is a known name.
- [ ] Step 2: Run: FAIL (files missing).
- [ ] Step 3: Write rotate.sh, the runbook (per secret: when, the commands, what to check, provider-side steps) and rotation.yaml. Expected: the test passes once drill.sh (Task 3) exists; until then it fails only on the drill step names.
- [ ] Step 4: Commit with Task 3.

### Task 3: The drill and its CI job

**Files:**
- Create: `infra/rotate/drill.sh`, `infra/rotate/totp.mjs` (prints the current TOTP code for a base32 secret)
- Modify: `.github/workflows/ci.yml` (job `rotation-drill`, needs node and python; secrets from `init-secrets.mjs` into `$RUNNER_TEMP/secrets`; logs on failure)

- [ ] Step 1: drill.sh brings up postgres, redis, migrate, control-plane, egress-proxy, docker-socket-proxy, executor and agent-runtime (`--no-deps`), creates the owner, enrols TOTP, creates a project and a QUEUED run, then for each secret runs `rotate.sh` and checks: db passwords (old refused by psql, new accepted; backup `--once` succeeds; control plane ready); redis (old refused, AOF kept the queued job, control plane ready); kek (TOTP login works after begin and after finish; `kek.rotated` audited); token key (a token issued before begin still verifies at the executor-facing JWKS and the control plane; after finish it is refused; a new claim works); service tokens (old → 401, new → 2xx, the worker heartbeat after the restart); egress token (old → 401 at the egress admin API from the executor's network, new → 200); evidence key (`platform_secret_checks` updated); webhook (signed with old: accepted during, refused after; new: accepted); provider-issued secrets (the consumer restarted with the new file and is healthy; the provider-side steps are the runbook's). Each step prints one summary line; the job writes them to `$GITHUB_STEP_SUMMARY`.
- [ ] Step 2: Run the coverage test: PASS. Push; the `rotation-drill` job: PASS. Expected: one summary line per secret, all `ok`.
- [ ] Step 3: Commit `feat(m7d): rotate.sh, the rotation runbook and the CI drill (M7 AC 5)`.

### Task 4: Docs

- [ ] IN-123 row (previous values, rotate.sh, drill, the Langfuse exclusion); IN-120 note on the M7d/M7e split; M7 AC 5 ticked with the drill's CI run id; threat-controls entries for rotation where doc 13 lists "until rotated"; secrets README lists the previous files; README pointer to the runbook.
- [ ] Commit `docs(m7d): secret rotation (IN-123)`.
