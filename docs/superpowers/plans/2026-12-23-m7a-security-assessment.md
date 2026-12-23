# M7a Security Assessment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every doc 13 §2 threat-model control is linked to a test that runs in CI, or to a documented accepted risk awaiting the PO's sign-off (M7 AC 1). The cheap control gaps are closed, and an automated internal pentest of the gateway, executor exposure and dashboard runs on every PR.

**Architecture:**
- `docs/security/threat-controls.yaml` is the matrix. Each threat (TH1–TH13) lists its controls, and each control is one of:
  - `tested`: tests given as file, name substring and CI job;
  - `accepted-risk`: a rationale, plus a sign-off that stays `pending` until the PO signs;
  - `planned`: the M7 sub-plan that delivers it.
- A control-plane unit test keeps the matrix honest:
  - every threat in doc 13 §2 is present;
  - every linked file exists and contains the named test;
  - each linked file belongs to the CI job named.
- New tests close the gaps: nightly audit-chain verification, platform image digests, localhost-only published ports and the sandbox validator's `unconfined` refusals.
- A Playwright `pentest.spec.ts` probes the running CI stack. `docs/security/pentest-2026-12.md` reports the probes.

**Tech Stack:** NestJS, Vitest, pytest, Playwright, YAML (`yaml` package, already a dependency of contracts tests).

**Spec:** `docs/blueprint/15-milestones.md` M7 (scope + AC 1); `docs/blueprint/13-security-model.md` §2; `docs/blueprint/14-testing-strategy.md` §2 (hostile suite), §5 (CI).

## Global Constraints

- "Never fabricate execution or testing evidence." A control is `tested` only if the linked test exists and runs in a CI job. Docker-marked executor tests run in `executor-docker`; e2e specs in `e2e-smoke`.
- The PO signs accepted risks; the agent never signs for them. AC 1 is ticked only after the PO's sign-off and once the `planned` controls (M7d: SBOM + vuln scan) exist.
- No migrations.
- Never touch the running `aether` dev stack. Local integration is ECONNRESET-blocked; CI is the gate (memory ruling).
- LF line endings; commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A linked test renamed later.** The matrix test must fail, naming the control, rather than keep a stale link. Pinned by `it('fails when a linked test does not exist')` against an in-memory matrix.
2. **A test linked to the wrong CI job.** An example is a `-m docker` executor test cited as `python`, which skips it. The checker maps each file to its job with path rules and a docker-marker check.
3. **The nightly verifier finding a broken chain.** It must leave an audit row and an error log, and keep running. It must not crash the app.
4. **A published port bound to `0.0.0.0` in an override compose file.** The port test reads every `infra/compose/*.yml`.
5. **A pentest probe that passes because the stack answered 5xx.** Each probe asserts the exact refusal status (401/403/404), never just "not 2xx".

---

### Task 1: The threat-control matrix and its checker

**Files:**
- Create: `docs/security/threat-controls.yaml`, `apps/control-plane/test/unit/threat-controls.test.ts`.

**Interfaces:**
- **YAML shape:**
  ```yaml
  threats:
    - id: TH1
      title: Prompt injection → malicious action
      controls:
        - control: Capability tokens scope every tool call
          status: tested   # tested | accepted-risk | planned
          tests:
            - { file: services/executor/tests/test_auth.py, name: test_tool_and_workspace_must_match, job: python }
        - control: …
          status: accepted-risk
          risk: { rationale: "…", signoff: pending }   # signoff becomes "<name>, <YYYY-MM-DD>"
        - control: …
          status: planned
          plan: M7d
  ```
- **Checker** (in the test file): `checkMatrix(m: Matrix, repoRoot: string, threatIdsInDoc: string[]): string[]`. It returns problems as strings and checks:
  - every doc id is present, and there are no unknown ids;
  - every control has a valid status with its required field;
  - `tested` has ≥ 1 test;
  - each test's file exists and its text contains `name`;
  - each `job` matches the file. Rules:
    - `apps/*/test/unit/**`, `apps/dashboard/test/**` and `packages/contracts/test/**` → `node`;
    - `apps/control-plane/test/integration/**` → `integration`;
    - `apps/dashboard/e2e/**` → `e2e-smoke`;
    - `services/**/tests/**` → `python`, except a test whose file has `pytestmark = pytest.mark.docker` or whose function is decorated `@pytest.mark.docker` → `executor-docker`.

- [ ] **Step 1: Write the failing tests**:
  - `it('every doc 13 §2 threat is in the matrix and every link holds')`: `checkMatrix(load(), root, idsFromDoc13())` toEqual `[]`. `idsFromDoc13` parses `| TH<n> |` rows of §2.
  - `it('fails when a linked test does not exist')`: an in-memory matrix with name `test_nope` gives a problem matching `/TH1 .* test_nope not found/`.
  - `it('fails when a docker test is linked to the python job')`.
  - `it('lists the accepted risks awaiting the PO')` prints them (test.annotations / console) and asserts each has a rationale.
- [ ] **Step 2: Run** `pnpm --filter @aether/control-plane exec vitest run --project unit test/unit/threat-controls.test.ts`. Expected: FAIL (no matrix).
- [ ] **Step 3: Write the matrix**, one control per doc 13 §2 "Primary controls" clause, from the existing test inventory. Gaps that Task 2 closes are linked to Task 2's test names. Controls with no test and no Task 2 work become `accepted-risk` or `planned`. Known:
  - `planned: M7d`: SBOM and vulnerability scan in CI, plus Renovate.
  - `accepted-risk`:
    - the gVisor runtime (U-05 option, not enabled);
    - the optional external export of the chain head;
    - Docker's default seccomp profile instead of a custom one.
  - TH1 "security agent flags injection attempts" links the security agent and reviewer eval tests, if one covers injection. Otherwise it is `accepted-risk` with the eval as follow-up.
- [ ] **Step 4: Run** the test. Expected: PASS once Task 2's tests exist. Until then, link only existing tests and add Task 2's links in Task 2.
- [ ] **Step 5: Commit** `feat(m7a): threat-control matrix linked to tests (M7 AC 1)`.

### Task 2: Close the cheap control gaps

**Files:**
- Create:
  - `apps/control-plane/src/audit/chain-verifier.ts`, registered in `audit.module.ts`;
  - `apps/control-plane/test/integration/audit-verifier.test.ts`;
  - `apps/control-plane/test/unit/compose-ports.test.ts`;
  - `apps/control-plane/test/unit/image-pins.test.ts`.
- Modify:
  - `apps/control-plane/src/config/config.ts`: `AUDIT_VERIFY_INTERVAL_MS`, default `86_400_000`, min `60_000`;
  - the platform Dockerfiles (`apps/control-plane/Dockerfile`, `apps/dashboard/Dockerfile`, `services/Dockerfile`): pin each `FROM` to `tag@sha256:<digest>`, resolved with `docker buildx imagetools inspect <image:tag>`;
  - `services/executor/tests/test_sandbox_spec.py`: add rejection cases for `seccomp=unconfined` and `apparmor=unconfined` (and the validator if it lacks them).

**Interfaces:**
- `AuditChainVerifier` follows the `ProtectionReverifier` pattern: an interval only with `BACKGROUND_JOBS`. Its `tick(): Promise<AuditVerification>` calls `AuditService.verify()`.
  - Each run appends an audit event `audit.chain_verified` with data `{ ok, checked, firstBadSeq? }` (system actor `{ type: 'system', component: 'audit-verifier' }`).
  - On `ok: false` it logs at error level `audit.chain_broken`.
  - Errors from verify are caught and logged (`audit.verify_failed`), never thrown out of the interval.
  - Read `AuditVerification` in `audit.service.ts` for the exact field names.
- [ ] **Step 1: Write the failing tests:**
  - `audit-verifier.test.ts`:
    - `it('a run verifies the chain and records audit.chain_verified')`;
    - `it('a tampered row is reported as broken, logged, and the verifier keeps running')`: tamper via the owner pool, disabling the append-only trigger inside a transaction, the way `database.test.ts` does if it has such a helper. Otherwise UPDATE as owner after `ALTER TABLE … DISABLE TRIGGER`. Expect `ok: false` and the `audit.chain_broken` log, and a second tick still resolves.
  - `compose-ports.test.ts`, `it('every published port binds 127.0.0.1')`: parse every `infra/compose/*.yml`. Every `ports` entry, short or long syntax, must have host IP `127.0.0.1`; an entry with no IP fails.
  - `image-pins.test.ts`, `it('every platform and sandbox image is pinned by digest')`: every `FROM` in every `Dockerfile` outside `node_modules` (stage references like `FROM build` excluded) matches `@sha256:[0-9a-f]{64}`. Compose `image:` values of third-party services are left out (ruling: compose pulls are covered by M7d's scan).
  - `test_sandbox_spec.py`: parametrize the existing rejects with `security_opt` containing `seccomp=unconfined` / `apparmor=unconfined`.
- [ ] **Step 2: Run each.** Expected:
  - the verifier test FAILs (module missing), in CI;
  - the image-pins test FAILs, listing the 5 unpinned `FROM`s;
  - compose-ports PASSes or FAILs per the files;
  - the sandbox cases FAIL if the validator lacks them.
- [ ] **Step 3: Implement** the verifier, the config value, the pins and any validator change.
- [ ] **Step 4: Run.** Expected: PASS. Run `uv run pytest -q services/executor/tests/test_sandbox_spec.py`, `ruff check services`, `mypy` for executor, and the control-plane unit project. The integration test runs in CI.
- [ ] **Step 5: Link** these tests in the matrix and rerun `threat-controls.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(m7a): nightly audit-chain verification, image digests, port binding and sandbox checks`.

### Task 3: Internal pentest, automated

**Files:**
- Create: `apps/dashboard/e2e/pentest.spec.ts`, `docs/security/pentest-2026-12.md`.

**Interfaces:**
- Consumes: `e2e/support.ts` (`guard`, `login`, `controlPlane`, `secretFile`).

- [ ] **Step 1: Write** `test('internal pentest: gateway, executor exposure and dashboard (M7)')` with probes. Each asserts its exact status:
  - **Dashboard origin (nginx):**
    - `/internal/v1/runs/x/claim` gives 404;
    - `/webhooks/github` gives 404, or the proxied 401 if nginx forwards it. Read nginx.conf, then pin the real one and record which;
    - `/api/v1/openapi.json` reachable is fine, but no `/internal` paths appear in it;
    - TRACE `/` gives 405;
    - `/.env`, `/../../etc/passwd` and `/assets/../index.html` serve no file outside the SPA;
    - response headers carry CSP, nosniff, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`.
  - **Session:**
    - the session cookie has `HttpOnly`, `SameSite=Strict` and `Path=/`;
    - a mutation without the CSRF header gives 403;
    - a mutation with a wrong CSRF gives 403;
    - after logout, the old cookie gives 401.
  - **Gateway, control plane direct:**
    - an internal claim with no token gives 401; with the executor token, 403; with a session cookie, 401;
    - a public API call with the runtime service token as bearer gives 401;
    - the webhook with a bad signature gives 401;
    - a capability token for one run used on another run's events gives 403. Claim the queued PM run as in `live-run.spec.ts`, and use a second project's run.
  - **Executor exposure:** no host port of the CI stack answers the executor. `CONTROL_PLANE_URL` host on port 8000 (the executor's container port) must refuse the connection: catch the error, expect `ECONNREFUSED`. Ruling: the executor and egress proxy are not started in CI's e2e stack, so this probe proves the compose port policy holds for the started services. The compose-ports unit test covers the rest.
  - `guard().assertClean()`.
- [ ] **Step 2: Typecheck** and `playwright test --list`. Expected: 5 tests.
- [ ] **Step 3: Push**; CI e2e-smoke is RED/GREEN. A real finding is fixed at its cause.
- [ ] **Step 4: Write** `docs/security/pentest-2026-12.md`: scope, method (automated probes plus the hostile suites already in CI), each probe and its CI result, findings and fixes, and what stayed out of scope (a live GitHub App, gVisor, a multi-host setup).
- [ ] **Step 5: Commit** `test(m7a): automated internal pentest of gateway, executor exposure and dashboard`.

### Task 4: Docs

**Files:** Modify `docs/blueprint/15-milestones.md`, `docs/blueprint/IMPLEMENTATION-NOTES.md`, `README.md`.

- [ ] **Step 1:** Add an IN-120 row:
  - the M7 split: M7a security assessment (AC 1); M7b backup/restore + retention + `run_events` partitioning (AC 2); M7c resilience suite nightly + observability dashboards (AC 3, AC 4); M7d secret rotation drills, release v1.0.0 with SBOM and vuln scan, performance baseline (AC 5, AC 6);
  - the matrix and its checker;
  - the verifier;
  - the pins;
  - the pentest.
- [ ] **Step 2:** Annotate M7 AC 1 (not ticked): what is linked, which risks await the PO's sign-off, and what is planned for M7d.
- [ ] **Step 3:** Add an M7a paragraph to the README.
- [ ] **Step 4: Run** `pnpm lint && pnpm typecheck && pnpm codegen:check && pnpm test`. Expected: exit 0.
- [ ] **Step 5: Commit** `docs(m7a): M7 split, threat-control matrix, pentest (IN-120)`.
