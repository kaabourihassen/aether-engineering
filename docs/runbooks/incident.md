# Incident response

How to respond when something goes wrong with a running Aether deployment: an agent doing something it shouldn't, a suspected leaked secret, a broken audit chain, data loss, or the platform being down. Run the commands from the repository root; they assume the compose project `aether`:

```sh
C="docker compose -p aether -f infra/compose/docker-compose.yml"
```

## Severity

| Level | Examples | Respond |
|---|---|---|
| **SEV1** | A secret leaked or suspected leaked; the audit chain fails to verify; an agent reached something outside its sandbox; code merged to a protected branch without your approval | Now. Contain first (below), then investigate. |
| **SEV2** | The platform is down or every run fails; backups stopped; data lost or corrupted | Within the hour. |
| **SEV3** | One project, task or agent misbehaves; costs climb faster than expected; one integration (GitHub, the LLM provider) is down | The same day. |

## The first 15 minutes (SEV1 and SEV2)

1. **Stop new work.**
   - Pause every affected project in the dashboard (project page → Pause), or with `POST /api/v1/projects/{id}/pause`. Running agents stop at their next heartbeat, and nothing new starts.
   - For one run, use `POST /api/v1/runs/{id}/cancel`.
   - If you don't know what is affected, stop the workers instead. This keeps the data and the API: `$C stop agent-runtime executor`.
2. **Keep the evidence.** Don't delete containers, volumes or the database. Save the logs before any restart:

   ```sh
   d="incident-$(date -u +%Y%m%dT%H%M%SZ)" && mkdir -p "$d"
   for s in control-plane agent-runtime executor egress-proxy postgres redis backup; do $C logs --no-color --timestamps "$s" > "$d/$s.log" 2>&1; done
   ```

   The traces are in Jaeger (http://127.0.0.1:16686), but kept in memory only: export what you need before restarting it.
3. **Check the audit chain:** `$C exec -T control-plane node dist/cli.js audit-verify`. A broken link is itself a SEV1: note the first bad sequence number it prints.
4. **Check health:** `GET /api/v1/health`, `$C ps`, and the dashboard's overview and Dead letters pages.
5. **Write down the timeline as you go:** what you saw, when, and what you did. The postmortem needs it.

## By kind of incident

### A secret leaked, or may have

1. Rotate it now with `infra/rotate/rotate.sh <secret>`, following [secret-rotation.md](secret-rotation.md). For a two-phase secret (KEK, token key, evidence key, webhook secret), skip the waiting period: run `finish` as soon as `begin` is done. Tokens and signatures made with the leaked value then stop working.
2. For provider-issued values (the GitHub App key, the Anthropic key, the Claude Code token), also revoke the old value on the provider's side. Then check the provider's own logs for use you don't recognise.
3. Look in the audit log for actions you didn't make: logins, approvals, `secret.*`, `repository.*`, merges (`GET /api/v1/audit-events`).
4. Take a new encrypted copy of the secrets. Keep the pre-rotation copy, as backup-restore.md explains.

### An agent did something it shouldn't

1. Cancel its run, and pause the project.
2. On the run's page in the dashboard, read its tool calls and their redacted output. Read its workspace's git log through the executor (`$C exec executor git -C /var/lib/aether/workspaces/<id> log --stat`).
3. Check the egress proxy's log for the run's install commands. Every request is in the run's artifacts.
4. If it opened a pull request, close it on GitHub. Agents can't merge: a merge to a protected branch needs your TOTP approval and your click on GitHub. If you find one you didn't make, treat it as SEV1 and check the repository's ruleset and the App's permissions (docs/github-app.md).
5. Disable the agent in the dashboard (Agents) until its prompt or policy is fixed.

### The audit chain fails to verify

Don't restart or restore yet: the broken rows are the evidence.

1. Note the first bad sequence number from `audit-verify`.
2. Compare it with the latest backup: each backup's `fingerprint.json` records the audit chain head of its snapshot (docs/runbooks/backup-restore.md).
3. If the database was changed outside the platform, treat it as a compromised host. Rotate every secret, and restore onto a clean machine from the last backup whose chain verifies.

### The platform is down or data is lost

- **A service is unhealthy:** read its log (above). `$C up -d --wait <service>` restarts it. Runs left behind are picked up by the outbox and the reconciler (docs/testing/resilience.yaml lists the failures the platform recovers from on its own).
- **The database or the data volume is lost or corrupted:** restore from the latest backup with `infra/backup/restore.sh` ([backup-restore.md](backup-restore.md)). The RPO target is 15 minutes and the RTO target 1 hour. The restore refuses secrets that don't match the backup.
- **Disk is full:** the executor reports `degraded` at 85 % of the data volume and stops provisioning. Free space, or raise `DISK_WATERMARK_PCT` only for as long as you need.

### Costs climb

1. Pause the project. Budgets stop work on their own at the task and project limits (docs/runbooks/budgets.md), but a pause stops it at once.
2. On the dashboard's Costs page, find the agent, model or task responsible. Then lower its limits or fix the runaway task.

## After the incident

1. Resume paused projects one at a time, and watch the first runs.
2. Run `audit-verify` again, and check that a fresh backup succeeds.
3. Within a week, write a postmortem (template below) in `docs/incidents/<YYYY-MM-DD>-<slug>.md`. Keep it blameless: what happened, not who.

```markdown
# <title> (SEV<n>, <YYYY-MM-DD>)

## Summary
Two or three sentences: what broke, who or what was affected, for how long.

## Timeline (UTC)
- hh:mm — first sign
- hh:mm — detected, by whom or what
- hh:mm — contained
- hh:mm — resolved

## Cause
What happened and why. Link the audit events, runs and log lines.

## What went well / what didn't

## Actions
| Action | Owner | Due |
|---|---|---|
```
