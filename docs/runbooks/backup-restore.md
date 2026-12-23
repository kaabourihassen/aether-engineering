# Runbook: backup and restore

Restores the platform after a lost machine or volume. The target times:
- **RTO ≤ 1 hour:** from starting the restore to an operational platform.
- **RPO ≤ 15 minutes:** at most 15 minutes of data lost.

The restore is drilled on every pull request: CI backs up a stack on one runner and restores it on a second, fresh one (`restore-drill-backup` and `restore-drill-restore`). The measured restore time is in that job's summary. (M7 AC 2, IN-121.)

## What is backed up

The `backup` compose service (`infra/backup/backup.sh`) writes `${AETHER_BACKUP_DIR:-./backups}/<UTC time>/` every `BACKUP_INTERVAL_SECONDS`. The default is 900, which gives the 15-minute RPO. The script refuses a longer interval unless `BACKUP_ALLOW_RPO_ABOVE_15M=1` is set. It keeps the newest `BACKUP_KEEP` backups (default 96, one day).

| File | Contents |
|---|---|
| `db.dump` | `pg_dump -Fc` of the `aether` database: tasks, runs and their events, workspace metadata, approvals, artifacts metadata, the audit log and its hash chain |
| `fingerprint.json` | Row counts and digests (projects, tasks, workspaces, artifacts, the audit chain head), from the same snapshot as the dump |
| `artifacts.tar` | The artifact store of the `aether-data` volume (`artifacts/`, doc 11 §2) |
| `SHA256SUMS` | Checksums of the three files |

Backup files are private to their owner (umask 077), owned by `BACKUP_OWNER` (`uid:gid`) when set. The dump holds password hashes and encrypted credentials, so protect the backup directory like the secrets. The `backup` service is `unhealthy` in `docker compose ps` when its newest backup is older than two intervals. A failed backup is never published, and it never prunes a good one.

**Not backed up, by design:**
- **Mirrors and worktrees.** Mirrors are fetched again from GitHub. Workspaces are provisioned again from their branch the next time a task needs one. Their metadata is in the database.
- **Package caches.**
- **Redis.** Jobs carry only ids and are re-derived from the database (outbox, reaper).
- **Secrets.** See the next section.

To keep backups off the machine, point `AETHER_BACKUP_DIR` at a mounted external disk or a synced folder.

## Secrets: a separate backup

`infra/compose/secrets/` is never part of a backup. Copy it, encrypted (for example `tar c infra/compose/secrets | age -p > secrets.tar.age`), to a place other than the backups. Do it once, and again after every rotation. Keep the copy from before a rotation until no backup taken before it is left: those backups restore only with those secrets (docs/runbooks/secret-rotation.md).

A restore without these secrets, or with secrets other than the ones the backup was made with, is refused (`restore.sh` exits 2, before any database is touched). The control plane records a check value per secret (`platform_secret_checks`: a sha256 of the labelled secret, never the secret), and every backup carries them. Without them:
- the KEK can't decrypt stored credentials;
- the signing keys can't verify issued tokens or evidence.

## Restore onto a fresh machine

1. Install Docker and clone the repository at the version that wrote the backup. Compare `schema` in `fingerprint.json` with the latest file in `apps/control-plane/migrations/`.
2. Restore the secrets backup into `infra/compose/secrets/`, then run `pnpm secrets:init`. It keeps every existing file and only recreates empty optional ones.
3. Copy the backup directory to the machine and run:
   ```bash
   docker compose -f infra/compose/docker-compose.yml build control-plane
   infra/backup/restore.sh <backup-dir>
   docker compose -f infra/compose/docker-compose.yml up -d
   ```
   `restore.sh` does the following, in this order:
   1. checks the secrets are present, and that they match the backup's check values;
   2. checks the backup's checksums;
   3. refuses a database that isn't empty (exit 3);
   4. runs `pg_restore`;
   5. compares the restored data with `fingerprint.json` before anything can write (exit 4 on a difference);
   6. unpacks the artifacts into the data volume;
   7. runs the migrations, which set the app role's password.
4. Verify:
   - `docker compose -f infra/compose/docker-compose.yml exec control-plane node dist/cli.js audit-verify` prints `"ok":true`;
   - log in to the dashboard and check that the projects and tasks are there.
5. Agents' in-flight runs come back as leased runs whose leases have expired; the reaper re-queues them (doc 06).

## Retention (U-16)

The control plane's retention job runs a minute after start and then daily (`RETENTION_INTERVAL_MS`). Every run is audited as `retention.applied`. The minimum for each retention setting is 7 days.

| Data | Retention | How |
|---|---|---|
| Run events, including the tool payloads they carry | `RETENTION_RUN_EVENTS_DAYS`, default 90 | Monthly partitions of `run_events` are dropped whole; the rest is deleted row by row |
| Artifacts | `RETENTION_ARTIFACTS_DAYS`, default 90, or an artifact's own `retention_until` | The row is kept and marked `purged_at`; its content answers 410. The executor deletes the bytes once no live row shares them, and keeps any bytes stored again within a day |
| Audit log | Indefinite | — |
| LLM traces | 30 days | Set in Langfuse (optional, `docker-compose.observability.yml`). The platform's own `llm_calls` hold no prompt or completion text |
