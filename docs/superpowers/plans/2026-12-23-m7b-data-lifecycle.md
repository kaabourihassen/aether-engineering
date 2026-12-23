# M7b Data Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver M7 AC 2 (the restore drill to a fresh machine, within an RTO of 1 hour and an RPO of 15 minutes), the U-16 retention jobs, and monthly partitioning of `run_events`.

**Architecture:**
- **Partitioning.** `run_events` becomes a table partitioned by month on `occurred_at`, with a default partition. A `SECURITY DEFINER` function, owned by the DB owner, creates partitions ahead of time and drops the ones past retention, so the least-privilege app role never runs DDL.
- **Retention.** A `RetentionJob` in the control plane, on the `AuditChainVerifier` pattern, applies the U-16 defaults and audits each run.
- **Artifacts.** Their content is purged through a new executor admin route. Their metadata rows stay, because evidence rows reference them.
- **Backup and restore.** These are bash scripts run in a `backup` compose service built on the Postgres image:
  - every 15 minutes it writes `pg_dump -Fc`, the artifacts directory and a manifest;
  - the restore script loads a backup into a fresh stack.
- **The drill.** It runs in CI as two jobs on two runners: one backs up, the other restores on a fresh VM and checks the result.

**Tech Stack:** Postgres 16 declarative partitioning and plpgsql; NestJS; FastAPI (executor); bash; docker compose; GitHub Actions.

**Spec:**
- `docs/blueprint/15-milestones.md` M7 (scope and AC 2);
- `docs/blueprint/13-security-model.md` §7 (retention);
- `docs/blueprint/16-decisions.md` U-16;
- `docs/blueprint/08-database-schema.md` (`run_events`: "partition by month in M7"; `artifacts.retention_until`);
- `docs/blueprint/11-execution-environment.md` §2 (the `aether-data` layout).

## Global Constraints

- **Retention defaults (U-16):** run events and tool payloads 90 days; artifacts 90 days; audit indefinite; LLM traces 30 days. Each is configurable.
- **Restore targets:** RTO ≤ 1 h and RPO ≤ 15 min, both documented in the runbook.
- **Backup contents:** the database (pg_dump) plus the `aether-data` volume's artifacts. Secrets are never included; they are backed up separately (doc 13 §6).
- **Least privilege:** no DDL by `aether_app`, and audit stays INSERT-only.
- **Migrations:** forward-only SQL, numbered `0019_…`. Drizzle `schema.ts` mirrors them.
- **Config intervals:** at most 2_147_483_647 ms (the Node timer limit, from the M7a review).
- **Working rules:** LF line endings; commits end with the Co-Authored-By line; CI is the integration gate (local ECONNRESET, IN-119).

## Review Focus

1. **A run event whose `at` is far in the past or future.** It must land in the default partition, and must not be lost or rejected. Creating a monthly partition later must move such rows into it, because Postgres refuses to attach a partition while the default holds rows in its range.
2. **The same event posted twice after partitioning.** It is still deduplicated (accepted 0), because the conflict key includes `occurred_at`, which the runtime fixes once per event.
3. **An artifact whose sha256 is shared by an older and a younger row.** Purging the older row must not delete bytes the younger one still serves. As a second guard, the executor refuses to delete a file touched within 24 hours.
4. **Retention misconfigured to 0 or 1 day.** Config refuses anything below 7 days. A typo must not wipe the event history.
5. **Restore onto a machine without the original secrets.** The restore stops with a clear message before touching the database, and does not bring up a stack that can't decrypt.

---

### Task 1: Partition `run_events` by month

**Files:**
- Create: `apps/control-plane/migrations/0019_run_events_partitioned.sql`
- Modify: `apps/control-plane/src/database/schema.ts` (`runEvents`: primary key `(runId, id, occurredAt)`)
- Test: `apps/control-plane/test/integration/run-events-partitions.test.ts`

**Interfaces:**
- Produces:
  - SQL `aether_run_events_ensure_partitions(months_ahead int) RETURNS int`: returns the number of partitions created.
  - SQL `aether_run_events_drop_before(cutoff timestamptz) RETURNS int`: drops the monthly partitions whose upper bound is ≤ the cutoff, and returns how many.
  - Both are `SECURITY DEFINER`, owned by the owner, `SET search_path = public`, with `EXECUTE` granted to `aether_app`.
  - Partition names: `run_events_yYYYYmMM`; the default partition is `run_events_default`.

The migration:
1. Renames the old table to `run_events_unpartitioned` and detaches the `seq` sequence (`ALTER SEQUENCE run_events_seq_seq OWNED BY NONE`).
2. Creates `run_events (…same columns…, seq bigint NOT NULL DEFAULT nextval('run_events_seq_seq')) PARTITION BY RANGE (occurred_at)` with `PRIMARY KEY (run_id, id, occurred_at)`.
3. Creates the indexes `(run_id, occurred_at)` and `(run_id, seq)`. The `(run_id, seq)` index is no longer unique, because `seq` stays globally unique by its sequence.
4. Creates the default partition and calls `ensure_partitions` to cover every month from the oldest existing row through 3 months ahead.
5. Runs `INSERT … SELECT` from the old table, then drops it. Makes the sequence `OWNED BY` the new column. Grants to `aether_app` again.

`ensure_partitions` moves rows: for a missing month, it creates the table standalone, moves any matching rows out of the default (`DELETE … RETURNING` into the new table), then `ATTACH`es it.

- [ ] **Step 1: Write the failing tests**
  - **"existing events survive the migration with their seq"**:
    - migrate a fresh database with only migrations `0001`–`0018`, copied to a temporary directory;
    - insert 3 events across 2 months;
    - migrate the full directory;
    - the same rows and `seq` values come back, and each is in its month's partition (`tableoid::regclass`).
  - **"a new event lands in its month and the same event twice is accepted once"**: ingest through `RunsService.ingestEvents`, twice → `accepted` 1 then 0.
  - **"an event years ahead lands in the default and moves into its partition when that month is created"**: an event at now + 2 years goes to `run_events_default`; `ensure_partitions(30)` moves it into its partition; the default count becomes 0.
  - **"the app role can maintain partitions but cannot run DDL"**: as `aether_app`, `SELECT aether_run_events_ensure_partitions(3)` succeeds, while `CREATE TABLE x()` and `DROP TABLE run_events_default` are rejected.
  - **"drop_before removes whole months only"**: partitions older than the cutoff month are gone, and the month that contains the cutoff remains.
- [ ] **Step 2: Run and see them fail.** Run `pnpm --filter @aether/control-plane exec vitest run --project integration test/integration/run-events-partitions.test.ts`. Expected: FAIL (no function / not partitioned). If local runs keep failing with ECONNRESET, the draft PR's CI is where to see this.
- [ ] **Step 3: Write the migration and update `schema.ts`.**
- [ ] **Step 4: Run the tests, plus `runs.test.ts`, `run-stream` and `e2e-quality-flow`.** Expected: PASS (in CI).
- [ ] **Step 5: Commit** `feat(m7b): partition run_events by month`.

### Task 2: Retention job (U-16)

**Files:**
- Create: `apps/control-plane/src/retention/retention.job.ts` and `retention.module.ts` (registered in `app.module.ts`)
- Create: `apps/control-plane/migrations/0020_artifact_purge.sql` (`artifacts.purged_at timestamptz`)
- Modify:
  - `src/config/config.ts`;
  - `src/workspaces/executor.client.ts` (`deleteArtifact(sha): Promise<'deleted'|'absent'|'recent'>`);
  - `src/artifacts/artifacts.controller.ts` (a purged artifact's content → 410 `ARTIFACT_EXPIRED`);
  - `src/common/problem.ts` (the new code);
  - `services/executor/src/aether_executor/api.py` (`DELETE /v1/admin/artifacts/{sha}`: 204, 404 when absent, 409 when the file was modified within 24 h);
  - `services/executor/src/aether_executor/artifacts.py` (`put` touches an existing file's mtime; `delete(sha, min_age_s)`).
- Test:
  - `apps/control-plane/test/integration/retention.test.ts`;
  - `apps/control-plane/test/unit/retention-config.test.ts`;
  - `services/executor/tests/test_artifacts.py` (new cases).

**Interfaces:**
- Consumes the Task 1 functions.
- Config:
  - `RETENTION_RUN_EVENTS_DAYS`, `RETENTION_TOOL_PAYLOADS_DAYS`, `RETENTION_ARTIFACTS_DAYS`: int, min 7, default 90;
  - `RETENTION_INTERVAL_MS`: default 86_400_000, min 60_000, max 2_147_483_647.
- Produces `RetentionJob.tick(now = new Date()): Promise<RetentionResult | undefined>`, where `RetentionResult = { partitionsCreated, partitionsDropped, runEventsDeleted, toolPayloadsPurged, artifactsPurged, artifactFilesDeleted }`.

Each tick does the following, in order:
1. `ensure_partitions(3)`.
2. `drop_before(now − runEventsDays)`.
3. `DELETE FROM run_events WHERE occurred_at < cutoff`, which catches the default partition and the boundary month.
4. `UPDATE tool_calls SET input='{}'::jsonb, output=NULL WHERE occurred_at < cutoff AND (input <> '{}'::jsonb OR output IS NOT NULL)`.
5. Marks artifacts purged where `purged_at IS NULL AND coalesce(retention_until, created_at + days) < now`.
6. For each sha now referenced only by purged rows, calls `deleteArtifact`.
7. Audits `retention.applied` with the result, actor `{type:'system', component:'retention'}`.

It runs once 60 s after start, then at the interval, only with `BACKGROUND_JOBS`. It catches and logs `retention.failed` and keeps running. An executor that is unavailable leaves the files for the next tick; the rows stay purged.

- [ ] **Step 1: Write the failing tests**
  - Integration, named exactly as below:
    - **"deletes run events and tool payloads past retention and keeps the rest"**: seed rows at now − 100 d and now − 10 d; after `tick()` the old event is gone, the young one remains, the old tool call has `input = {}` and `output` null, and an audit row `retention.applied` exists.
    - **"purges an expired artifact's content, keeps its row and answers 410"**.
    - **"a sha still used by a younger artifact keeps its bytes"** (Review Focus 3).
    - **"an executor that refuses (recent file or unavailable) leaves the row purged and logs no error loop"**.
  - Unit:
    - **"refuses retention below 7 days and intervals Node cannot hold"**.
  - Executor:
    - `test_delete_removes_an_old_file_and_is_idempotent`;
    - `test_delete_refuses_a_recently_touched_file`;
    - `test_put_of_existing_bytes_refreshes_the_mtime`;
    - `test_delete_route_needs_the_service_token`.
- [ ] **Step 2: Run and see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement the job, the migration, the executor route, the 410, and the config.**
- [ ] **Step 4: Run the tests.** Run the unit tests and the executor tests (`uv run pytest -q services/executor/tests/test_artifacts.py services/executor/tests/test_api.py`); integration runs in CI. Then run `pnpm codegen` (for the 410 in OpenAPI). Expected: PASS.
- [ ] **Step 5: Commit** `feat(m7b): retention job (U-16)`.

### Task 3: Backup, restore and the drill

**Files:**
- Create:
  - `infra/backup/backup.sh`: a loop, or `--once`;
  - `infra/backup/restore.sh`;
  - `infra/backup/fingerprint.sql`;
  - `infra/backup/drill-seed.sql`;
  - `docs/runbooks/backup-restore.md`.
- Modify:
  - `infra/compose/docker-compose.yml`: a `backup` service on the pgvector image, always on, with no profile; it mounts the scripts read-only, `aether-data` read-only at `/var/lib/aether`, and `${AETHER_BACKUP_DIR:-../../backups}` at `/backups`, using the `db_owner_password` secret.
  - `.github/workflows/ci.yml`: the jobs `restore-drill-backup` and `restore-drill-restore` (`needs:` the first).
  - `.gitignore`: `backups/`.
- Test:
  - `apps/control-plane/test/unit/backup-config.test.ts`: static checks on compose and the scripts;
  - the CI drill itself.

**Interfaces:**
- `backup.sh` writes `/backups/<UTC yyyymmddTHHMMSSZ>/` containing:
  - `db.dump` (`pg_dump -Fc`);
  - `artifacts.tar` (the artifacts directory only);
  - `manifest.json`: `{createdAt, schemaVersion (latest schema_migrations.version), sha256: {db.dump, artifacts.tar}, fingerprint}`, where `fingerprint` is the output of `fingerprint.sql`.
- `backup.sh` then deletes all but the newest `BACKUP_KEEP` (default 96) backups.
- The interval is `BACKUP_INTERVAL_SECONDS`, default 900, and the script refuses a value above 900 unless `BACKUP_ALLOW_RPO_ABOVE_15M=1` is set.
- `fingerprint.sql` returns JSON:
  - `tasks`, `workspaces` and `projects`: each a count plus the md5 of rows ordered by id;
  - `audit`: count and the head `seq` and `hash`;
  - `artifacts`: count.
- `restore.sh <backup-dir>`:
  1. Checks the secrets the database depends on exist (`kek`, the token signing keys, `db_owner_password`, `db_app_password`); otherwise exits 2 with `restore: missing secret <name> (restore the secrets backup first)` (Review Focus 5).
  2. Checks the manifest's sha256 values.
  3. Requires an empty database (`schema_migrations` absent); otherwise exits 3.
  4. Creates role `aether_app NOLOGIN` if it is missing, runs `pg_restore --exit-on-error`, and untars the artifacts.
  5. Leaves it to the caller to run `migrate` (which sets the app role's password) and start the stack.
  6. Compares `fingerprint.sql` with the manifest; any difference exits 4.

**The drill (CI):**
- **`restore-drill-backup`:** brings up postgres, redis, migrate and control-plane; creates the owner; seeds through the API (project and requirements) and through `drill-seed.sql` (tasks, a workspace, an artifact row plus its file in the volume); runs `backup.sh --once`; uploads the backup and the throwaway secrets as two artifacts (retention 1 day).
- **`restore-drill-restore`:** runs on a new runner and records the start time. It then:
  1. downloads both artifacts and starts postgres only;
  2. runs `restore.sh`, then `migrate`, then starts the control-plane;
  3. runs `cli.js audit-verify` (ok, same `checked` count) and an owner login plus `GET /api/v1/projects` (the seeded project is present);
  4. reads the artifact through `GET /api/v1/artifacts/{id}/content` (same bytes);
  5. records the elapsed time, writes it to the job summary, and fails above 3600 s.

- [ ] **Step 1: Write the failing static test.** The test is **"the backup service runs every 15 minutes, reads the data volume read-only and never mounts secrets beyond the DB owner password"**. It also checks that `restore.sh` checks secrets before calling `pg_restore` (the line order in the script). Expected: FAIL (no service).
- [ ] **Step 2: Write the scripts, the compose service, the runbook and the CI jobs.** The runbook gives RTO and RPO with the drill's measured time, the steps for a fresh machine, the separate secrets backup, and LLM traces (Langfuse's own retention setting, doc 13 §7; the platform's `llm_calls` hold no text).
- [ ] **Step 3: Run the static test** (PASS). Run `bash -n` and `shellcheck` if available. Push and watch both drill jobs. Expected: GREEN, with the RTO in the summary.
- [ ] **Step 4: Commit** `feat(m7b): backup, restore and the fresh-machine drill (M7 AC 2)`.

### Task 4: Docs and the matrix

**Files:**
- `docs/blueprint/IMPLEMENTATION-NOTES.md`: the IN-121 row.
- `docs/blueprint/15-milestones.md`: tick AC 2 with the drill's evidence (run id, measured RTO).
- `docs/blueprint/08-database-schema.md`: a note on `run_events` (partitioned, IN-121).
- `README.md`: a paragraph on M7b.
- `docs/security/threat-controls.yaml`: if a doc 13 control now has a test (retention under doc 13 §7 is not a §2 threat, so it is likely none), no change.

- [ ] **Step 1: Write the docs.** Run `pnpm lint && pnpm typecheck && pnpm codegen:check && pnpm test`. Expected: exit 0.
- [ ] **Step 2: Commit** `docs(m7b): data lifecycle (IN-121)`.
